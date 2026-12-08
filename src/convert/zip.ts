/*
 * Copyright 2026, Salesforce, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import * as zlib from 'node:zlib';
import { promisify } from 'node:util';
import type { Readable } from 'node:stream';

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const END_SIZE = 22;
// Versions, flags and attributes are the ones JSZip writes, so the zip does not change
const VERSION_NEEDED = 10;
const VERSION_MADE_BY = 20;
const STORE = 0;
const DEFLATE = 8;
const UTF8_NAME_FLAG = 0x0800;
const UNICODE_PATH_FIELD = 0x7075;
const DOS_DIRECTORY_ATTRIBUTE = 0x10;
// One deflateRaw per file at once held ~4 GB on 42k files; 8 keep libuv's threadpool busy
const DEFLATE_JOBS = 8;

type Crc32 = (data: Uint8Array) => number;
type Compressed = { method: number; crc: number; size: number; data: Buffer };
type Item = { date: Date; compressed?: () => Promise<Compressed> };

let crcTable: Uint32Array | undefined;

/** CRC-32 for runtimes without zlib.crc32 (Node before 22.2, browser zlib polyfills). */
export const crc32Fallback: Crc32 = (data) => {
  crcTable ??= Uint32Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  let crc = 0xffffffff;
  let i = 0;
  while (i < data.length) crc = crcTable[(crc ^ data[i++]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

// zlib.crc32 is missing before Node 22.2 and in browser zlib polyfills; @types/node here predates it
const crc32 = (zlib as { crc32?: Crc32 }).crc32 ?? crc32Fallback;

const deflateRaw = promisify(zlib.deflateRaw);

const EMPTY = Buffer.alloc(0);
const FOLDER: Compressed = { method: STORE, crc: 0, size: 0, data: EMPTY };

// JSZip stores empty Buffer and string content, but deflates a stream even when it is empty
const compress = async (content: Buffer, storeEmpty: boolean): Promise<Compressed> =>
  storeEmpty && content.length === 0
    ? FOLDER
    : {
        method: DEFLATE,
        crc: crc32(content),
        size: content.length,
        // The result is a view of its output chunk, so a default 64 KB chunk would stay alive behind each small file
        // Level 6 over JSZip's 3: a 6% smaller zip at the same convert time, as compression runs beside the main thread
        data: await deflateRaw(content, { level: 6, chunkSize: Math.min(content.length + 64, 64 * 1024) }),
      };

const limiter = (max: number) => {
  const queue: Array<(() => Promise<void>) | undefined> = [];
  let head = 0;
  let active = 0;
  const startNext = (): void => {
    while (active < max && head < queue.length) {
      const job = queue[head];
      // A started job no longer needs its slot, which holds the file content it compresses
      queue[head++] = undefined;
      active++;
      void job?.();
    }
    if (head === queue.length) {
      queue.length = 0;
      head = 0;
    }
  };
  return <T>(job: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      queue.push(() =>
        job()
          .then(resolve, reject)
          .finally(() => {
            active--;
            startNext();
          })
      );
      startNext();
    });
};

// Rejects with the stream's own error, as JSZip does
const readStream = (stream: Readable): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });

const unicodePathField = (name: Buffer): Buffer => {
  const field = Buffer.alloc(9 + name.length);
  field.writeUInt16LE(UNICODE_PATH_FIELD, 0);
  field.writeUInt16LE(5 + name.length, 2);
  field.writeUInt8(1, 4);
  field.writeUInt32LE(crc32(name), 5);
  name.copy(field, 9);
  return field;
};

const dosTime = (date: Date): number =>
  (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
const dosDate = (date: Date): number =>
  ((date.getUTCFullYear() - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();

/**
 * Builds a zip in memory with the same entries, order, names, times and attributes as JSZip with
 * createFolders, compressed at DEFLATE level 6. Buffer content starts compressing when it is added.
 */
export class ZipBuilder {
  private readonly items = new Map<string, Item>();
  private readonly limit = limiter(DEFLATE_JOBS);
  private folders = 0;

  /** Folder entries added for the parents of the files so far. */
  public get folderCount(): number {
    return this.folders;
  }

  /**
   * Adds a file and its missing parent folders. A path added again keeps its place and takes the new content.
   *
   * @param path posix path in the zip
   * @param content the file content; a stream is read during build()
   */
  public add(path: string, content: Buffer | Readable): void {
    const date = new Date();
    this.addParentFolder(path, date);
    if (Buffer.isBuffer(content)) {
      const job = this.limit(() => compress(content, true));
      // build() reports a failure; this stops it being an unhandled rejection before then
      void job.catch(() => undefined);
      this.items.set(path, { date, compressed: () => job });
    } else {
      // Listen now, as JSZip did: a stream can fail before build() reads it
      const failed = new Promise<never>((resolve, reject) => content.once('error', reject));
      void failed.catch(() => undefined);
      this.items.set(path, {
        date,
        compressed: () => this.limit(async () => compress(await Promise.race([readStream(content), failed]), false)),
      });
    }
  }

  public async build(): Promise<Buffer> {
    const items = Array.from(this.items);
    const compressed = await Promise.all(items.map(async ([, item]) => (item.compressed ? item.compressed() : FOLDER)));
    const entries = items.map(([path, item], i) => {
      const name = Buffer.from(path);
      const extra = name.length === path.length ? EMPTY : unicodePathField(name);
      return { name, extra, item, ...compressed[i] };
    });
    const localSize = entries.reduce(
      (sum, e) => sum + LOCAL_HEADER_SIZE + e.name.length + e.extra.length + e.data.length,
      0
    );
    const centralSize = entries.reduce((sum, e) => sum + CENTRAL_HEADER_SIZE + e.name.length + e.extra.length, 0);
    const zip = Buffer.alloc(localSize + centralSize + END_SIZE);

    let local = 0;
    let central = localSize;
    for (const { name, extra, item, method, crc, size, data } of entries) {
      zip.writeUInt32LE(LOCAL_HEADER, local);
      zip.writeUInt16LE(VERSION_NEEDED, local + 4);
      zip.writeUInt16LE(extra.length ? UTF8_NAME_FLAG : 0, local + 6);
      zip.writeUInt16LE(method, local + 8);
      zip.writeUInt16LE(dosTime(item.date), local + 10);
      zip.writeUInt16LE(dosDate(item.date), local + 12);
      zip.writeUInt32LE(crc, local + 14);
      zip.writeUInt32LE(data.length, local + 18);
      zip.writeUInt32LE(size, local + 22);
      zip.writeUInt16LE(name.length, local + 26);
      zip.writeUInt16LE(extra.length, local + 28);
      name.copy(zip, local + LOCAL_HEADER_SIZE);
      extra.copy(zip, local + LOCAL_HEADER_SIZE + name.length);
      data.copy(zip, local + LOCAL_HEADER_SIZE + name.length + extra.length);

      zip.writeUInt32LE(CENTRAL_HEADER, central);
      zip.writeUInt16LE(VERSION_MADE_BY, central + 4);
      // The central record repeats the local header's bytes 4-30 at 6-32
      zip.copy(zip, central + 6, local + 4, local + LOCAL_HEADER_SIZE);
      zip.writeUInt32LE(item.compressed ? 0 : DOS_DIRECTORY_ATTRIBUTE, central + 38);
      zip.writeUInt32LE(local >>> 0, central + 42);
      name.copy(zip, central + CENTRAL_HEADER_SIZE);
      extra.copy(zip, central + CENTRAL_HEADER_SIZE + name.length);

      local += LOCAL_HEADER_SIZE + name.length + extra.length + data.length;
      central += CENTRAL_HEADER_SIZE + name.length + extra.length;
    }

    // JSZip keeps only the low bits when a count or size overflows its field
    zip.writeUInt32LE(END_OF_CENTRAL_DIRECTORY, central);
    zip.writeUInt16LE(entries.length & 0xffff, central + 8);
    zip.writeUInt16LE(entries.length & 0xffff, central + 10);
    zip.writeUInt32LE(centralSize >>> 0, central + 12);
    zip.writeUInt32LE(localSize >>> 0, central + 16);
    return zip;
  }

  // Mirrors JSZip's parentFolder: no entry for a leading slash, and each folder after its own parent
  private addParentFolder(path: string, date: Date): void {
    const trimmed = path.endsWith('/') ? path.slice(0, -1) : path;
    const slash = trimmed.lastIndexOf('/');
    if (slash <= 0) return;
    const parent = trimmed.slice(0, slash);
    const folder = parent.endsWith('/') ? parent : `${parent}/`;
    if (this.items.has(folder)) return;
    this.addParentFolder(folder, date);
    this.items.set(folder, { date });
    this.folders++;
  }
}
