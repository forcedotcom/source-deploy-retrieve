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
import * as path from 'node:path';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import snap from 'mocha-snap';
import { expect, config, use } from 'chai';
import deepEqualInAnyOrder from 'deep-equal-in-any-order';

import { parser } from '../../../src/utils/metadata';
import { RegistryAccess } from '../../../src/registry/registryAccess';
import { MetadataConverter } from '../../../src/convert/metadataConverter';
import { ComponentSetBuilder } from '../../../src/collections/componentSetBuilder';

export const MDAPI_OUT = 'mdapiOutput';
export const FORCE_APP = 'force-app';

use(deepEqualInAnyOrder);
config.truncateThreshold = 0;

/**
 * Common function to standardize snapshot behavior
 *
 * @param file the file to snapshot (full path)
 * @param testDir the directory where the snapshot will be stored
 * @param projectDir the root of the project.  This is usually the testDir by default, but they may not match if you have to copy the testDir to a new location during your test setup (to avoid mutating the original files)
 *
 */
export const fileSnap = async (file: string, testDir: string, projectDir?: string) =>
  shouldIgnore(file)
    ? Promise.resolve()
    : snap(await fs.promises.readFile(file, 'utf8'), {
        dir: testDir,
        file: simplifyFilePath(getRelative(projectDir ?? testDir)(file)),
      });

/**
 * converts a project's `originalMdapi` directory to source format
 * returns a list of all the files in the converted project
 */
export const mdapiToSource = async (testDir: string): Promise<string[]> => {
  const cs = await ComponentSetBuilder.build({
    sourcepath: [path.join(testDir, 'originalMdapi')],
    projectDir: testDir,
  });
  const registry = new RegistryAccess(undefined, testDir);
  const converter = new MetadataConverter(registry);

  // loads custom registry if there is one
  await converter.convert(
    cs,
    'source', // loads custom registry if there is one
    {
      type: 'directory',
      outputDirectory: path.resolve(path.join(testDir, FORCE_APP)),
      genUniqueDir: false,
    }
  );
  const dirEnts = await fs.promises.readdir(path.join(testDir, FORCE_APP), {
    recursive: true,
    withFileTypes: true,
  });

  return dirEntsToPaths(dirEnts);
};

export const sourceToMdapi = async (testDir: string): Promise<string[]> => {
  // cs from the entire project
  const cs = await ComponentSetBuilder.build({
    sourcepath: [path.join(testDir, FORCE_APP)],
    projectDir: testDir,
  });

  // loads custom registry if there is one
  const registry = new RegistryAccess(undefined, testDir);
  const converter = new MetadataConverter(registry);

  await converter.convert(cs, 'metadata', {
    type: 'directory',
    outputDirectory: path.join(testDir, MDAPI_OUT),
    genUniqueDir: false,
  });
  const dirEnts = await fs.promises.readdir(path.join(testDir, MDAPI_OUT), {
    recursive: true,
    withFileTypes: true,
  });

  return dirEntsToPaths(dirEnts);
};

export type ZipEntryInfo = { name: string; size: number; sha256?: string };
export type ZipManifest = { entryCount: number; entries: ZipEntryInfo[] };

/**
 * Minimal, dependency-free zip reader (central directory + DEFLATE/STORE only).
 * Deliberately NOT jszip (or whatever replaces it) so that zip-library swaps are checked by an independent reader.
 */
export const readZipEntries = (buf: Buffer): Array<{ name: string; data: Buffer }> => {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('not a zip: no end-of-central-directory record');
  const total = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);
  const out: Array<{ name: string; data: Buffer }> = [];
  for (let i = 0; i < total; i++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) throw new Error(`bad central directory entry ${i}`);
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    const dataStart = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const raw = buf.subarray(dataStart, dataStart + compSize);
    if (method !== 0 && method !== 8) throw new Error(`unsupported compression method ${method} for ${name}`);
    out.push({ name, data: method === 8 ? inflateRawSync(raw) : raw });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return out;
};

/**
 * Converts the project's source (`force-app`) to an in-memory mdapi zip and describes it by its *logical* contents
 * (sorted entry names/sizes/hashes), not its bytes -- zip bytes are not stable (timestamps, compression level, library).
 * Also asserts the sanity checks that a zip-library swap is most likely to break.
 */
export const sourceToZipManifest = async (testDir: string): Promise<ZipManifest> => {
  const cs = await ComponentSetBuilder.build({
    sourcepath: [path.join(testDir, FORCE_APP)],
    projectDir: testDir,
  });
  const converter = new MetadataConverter(new RegistryAccess(undefined, testDir));
  const { zipBuffer, zipFileCount } = await converter.convert(cs, 'metadata', { type: 'zip' });
  expect(zipBuffer, 'zip buffer').to.be.instanceOf(Buffer);
  const entries = readZipEntries(zipBuffer!);

  // the number SDR reports (and the server limit-checks) must match what's really in the zip, including directory entries
  expect(zipFileCount, 'zipFileCount reported by convert()').to.equal(entries.length);
  // server expects posix paths
  expect(
    entries.filter((e) => e.name.includes('\\')).map((e) => e.name),
    'non-posix entry names'
  ).to.deep.equal([]);
  // no duplicate entries
  expect(new Set(entries.map((e) => e.name)).size, 'duplicate entry names').to.equal(entries.length);
  // compression should not bloat: allow ~150 bytes of header/directory overhead per entry
  const raw = entries.reduce((sum, e) => sum + e.data.length, 0);
  expect(zipBuffer!.length, 'zip is bloated vs raw content').to.be.lessThan(raw + entries.length * 150);
  // on larger content, compression must actually be happening (fixtures here compress to ~15-85% of raw)
  if (raw > 10_000) {
    expect(zipBuffer!.length, 'zip is not meaningfully compressed').to.be.lessThan(raw * 0.9);
  }

  return {
    entryCount: entries.length,
    entries: entries
      .map((e) =>
        e.name.endsWith('/')
          ? { name: e.name, size: 0 }
          : // nested zips (static resources) aren't byte-stable, so only their presence is recorded
          e.name.endsWith('.resource')
          ? { name: e.name, size: -1 }
          : { name: e.name, size: e.data.length, sha256: createHash('sha256').update(e.data).digest('hex') }
      )
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
};

/** sha256 of every (matching) file under a directory, keyed by relative posix path */
const hashTree = async (dir: string, only: (file: string) => boolean = () => true): Promise<Record<string, string>> => {
  const dirEnts = await fs.promises.readdir(dir, { recursive: true, withFileTypes: true });
  const entries = await Promise.all(
    dirEntsToPaths(dirEnts)
      .filter(only)
      .map(
        async (file) =>
          [
            path.relative(dir, file).split(path.sep).join('/'),
            createHash('sha256')
              .update(await fs.promises.readFile(file))
              .digest('hex'),
          ] as const
      )
  );
  return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
};

// Only XML is compared: expected snapshots are stored via a utf8 round trip (fileSnap), so binary files are lossy and CRLF is normalized in them.
// XML is what a parser/builder swap can change, and what source-tracking would flag.
const isXml = (file: string): boolean => file.endsWith('.xml') && !shouldIgnore(file);

/**
 * Simulates "retrieve metadata that hasn't changed in the org" and returns the files whose bytes changed.
 *
 * The existing source is the COMMITTED expected source snapshot (what the baseline SDR wrote, i.e. what is already on users' disks),
 * and the "retrieve" is the project's original mdapi.  Merging the latter over the former should be a no-op on disk.
 * Any byte change is something source-tracking would report as a local modification after a plain retrieve.
 *
 * (Starting from freshly generated source instead would only prove the code agrees with itself, so formatting changes would go unnoticed.)
 */
export const mergeOverExistingSource = async (
  testDir: string
): Promise<{ changed: string[]; added: string[]; removed: string[] }> => {
  const baseline = path.resolve(path.join(testDir, '__snapshots__', 'verify-source-files.expected', FORCE_APP));
  const retrieved = path.resolve(path.join(testDir, 'originalMdapi'));
  expect(fs.existsSync(baseline), `${baseline} must exist (run the 'verify source files' test first)`).to.be.true;
  expect(fs.existsSync(retrieved), `${retrieved} must exist`).to.be.true;

  const forceApp = path.resolve(path.join(testDir, FORCE_APP));
  await fs.promises.rm(forceApp, { recursive: true, force: true });
  await fs.promises.cp(baseline, forceApp, { recursive: true });
  const before = await hashTree(forceApp, isXml);

  const registry = new RegistryAccess(undefined, testDir);
  const mdapiCs = await ComponentSetBuilder.build({ sourcepath: [retrieved], projectDir: testDir });
  const mergeWith = (
    await ComponentSetBuilder.build({ sourcepath: [forceApp], projectDir: testDir })
  ).getSourceComponents();
  await new MetadataConverter(registry).convert(mdapiCs, 'source', {
    type: 'merge',
    mergeWith,
    defaultDirectory: forceApp,
  });

  const after = await hashTree(forceApp, isXml);
  return {
    changed: Object.keys(before).filter((f) => f in after && before[f] !== after[f]),
    added: Object.keys(after).filter((f) => !(f in before)),
    removed: Object.keys(before).filter((f) => !(f in after)),
  };
};

/**
 * Asserts that merging an unchanged retrieve over existing source changes no bytes, except for `knownChanged`:
 * files where that is ALREADY not true today (typically element reordering when the source isn't in the server's order).
 * The known list is asserted exactly, so a refactor can neither add new byte changes nor silently fix old ones without
 * someone updating the list on purpose.
 */
export const expectMergeIsNoop = async (testDir: string, knownChanged: string[] = []): Promise<void> => {
  const diff = await mergeOverExistingSource(testDir);
  expect(diff, 'files changed by retrieving unchanged metadata over existing source').to.deep.equal({
    changed: knownChanged,
    added: [],
    removed: [],
  });
};

/** snapshot the zip's logical contents. Call inside an `it()`, after `before` has produced `force-app` */
export const zipSnap = async (testDir: string): Promise<void> => {
  await snap(JSON.stringify(await sourceToZipManifest(testDir), null, 2) + '\n', {
    dir: testDir,
    file: 'zip-manifest.json',
  });
};

/** checks that the two xml bodies have the same equivalent json (handles out-of-order things, etc) */
export const compareTwoXml = (file1: string, file2: string): Chai.Assertion => {
  const f1doc = parser.parse(file1);
  const f2doc = parser.parse(file2);
  return expect(f1doc).to.deep.equalInAnyOrder(f2doc);
};

/**
 * catches missing files by asserting that two directories have the exact same children
 * will throw if either directory doesn't exist
 */
export const dirsAreIdentical = async (dir1: string, dir2: string): Promise<Chai.Assertion> => {
  const dirs = [dir1, dir2].map(exists);

  const [files1, files2] = (await Promise.all(dirs.map(getAllDirents))).map(dirEntsToPaths).map(resolveRelative(dirs));

  return expect(files1).to.deep.equalInAnyOrder(files2);
};

const exists = (dir: string) => {
  expect(fs.existsSync(dir), `${dir} does not exist`).to.be.true;
  return dir;
};

const getAllDirents = (dir: string): fs.Dirent[] => fs.readdirSync(dir, { recursive: true, withFileTypes: true });

const resolveRelative = (parentDirs: string[]) => (subArray: string[], index: number) =>
  subArray.map(getRelative(parentDirs[index]));

const getRelative = (parent: string) => (child: string) => path.relative(parent, child);

const isFile = (file: fs.Dirent) => file.isFile();
const getFullPath = (file: fs.Dirent) => path.join(file.parentPath, file.name);

/** dirEnts are sometimes folder, we don't want those.  And we need the full paths */
export const dirEntsToPaths = (dirEnts: fs.Dirent[]): string[] => dirEnts.filter(isFile).map(getFullPath);

const shouldIgnore = (file: string): boolean => {
  // binary zip/unzip isn't exactly the same, so we "skip" that one
  if (file.includes('leafletjs.resource')) return true;
  return false;
};

/**
 * rather than the full path, gets the "project relative" parts based on format
 * will leave paths alone if they contain neither FORCE_APP/MDAPI_OUT
 */
const simplifyFilePath = (filePath: string): string =>
  filePath.includes(FORCE_APP) ? getPartsFromForceAppOnwards(filePath) : pathPartsAfter(filePath, MDAPI_OUT);

// handle MPD scenarios where force-app is 1 among several
const getPartsFromForceAppOnwards = (file: string): string => {
  const parts = file.split(path.sep);
  return parts.slice(parts.indexOf(FORCE_APP)).join(path.sep);
};

const pathPartsAfter = (file: string, after: string): string => {
  const parts = file.split(path.sep);
  return parts.slice(parts.indexOf(after) + 1).join(path.sep);
};

/** Wrap a function with it or pass it to map, and it will log the contents */
// @ts-ignore - keep this around for use when debugging.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const logArgs = <T>(args: T): T => {
  // eslint-disable-next-line no-console
  typeof args === 'string' ? console.log(args) : JSON.stringify(args, null, 2);
  return args;
};
