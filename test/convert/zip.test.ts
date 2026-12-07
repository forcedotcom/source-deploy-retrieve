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
import { randomBytes, randomInt } from 'node:crypto';
import { Readable } from 'node:stream';
import * as zlib from 'node:zlib';
import { expect } from 'chai';
import JSZip from 'jszip';
import { createSandbox } from 'sinon';
import { ZipBuilder, crc32Fallback } from '../../src/convert/zip';

const build = (files: Array<[string, Buffer | Readable]>): Promise<Buffer> => {
  const zip = new ZipBuilder();
  files.forEach(([path, content]) => zip.add(path, content));
  return zip.build();
};

// Every header field except compressed sizes and offsets, which depend on the deflate implementation
const headers = (zip: Buffer): Array<Record<string, string | number>> => {
  const end = zip.length - 22;
  let at = zip.readUInt32LE(end + 16);
  return Array.from({ length: zip.readUInt16LE(end + 10) }, () => {
    const nameEnd = at + 46 + zip.readUInt16LE(at + 28);
    const extraEnd = nameEnd + zip.readUInt16LE(at + 30);
    const local = zip.readUInt32LE(at + 42);
    const localExtra = local + 30 + zip.readUInt16LE(local + 26);
    const record = {
      madeBy: zip.readUInt16LE(at + 4),
      neededFlagsMethodTimeDateCrc: zip.subarray(at + 6, at + 20).toString('hex'),
      size: zip.readUInt32LE(at + 24),
      external: zip.readUInt32LE(at + 38),
      name: zip.subarray(at + 46, nameEnd).toString('hex'),
      extra: zip.subarray(nameEnd, extraEnd).toString('hex'),
      localFields: zip.subarray(local + 4, local + 18).toString('hex'),
      localExtra: zip.subarray(localExtra, localExtra + zip.readUInt16LE(local + 28)).toString('hex'),
    };
    at = extraEnd + zip.readUInt16LE(at + 32);
    return record;
  });
};

const contents = async (zip: Buffer): Promise<Array<[string, string]>> => {
  const loaded = await JSZip.loadAsync(zip, { checkCRC32: true });
  return Promise.all(
    Object.values(loaded.files).map(
      async (entry): Promise<[string, string]> => [entry.name, (await entry.async('nodebuffer')).toString('hex')]
    )
  );
};

describe('ZipBuilder', () => {
  const env = createSandbox();
  const timeZone = process.env.TZ;

  beforeEach(() => {
    // Far from UTC, so a local-time stamp differs from JSZip's UTC stamp in hour and day
    process.env.TZ = 'Pacific/Kiritimati';
    env.useFakeTimers({ now: Date.UTC(2026, 2, 4, 23, 30, 10), toFake: ['Date'] });
  });

  afterEach(() => {
    env.restore();
    if (timeZone === undefined) delete process.env.TZ;
    else process.env.TZ = timeZone;
  });

  it('writes the same headers and contents as JSZip', async () => {
    const files = (): Array<[string, Buffer | Readable]> => [
      ['pkg/classes/Foo.cls', Buffer.from('public class Foo {}')],
      ['pkg/lwc/bar/bar.js', Buffer.from('export default class Bar {}')],
      ['pkg/staticresources/Ünïcødé.resource', Buffer.from('ü')],
      ['pkg/empty.txt', Buffer.alloc(0)],
      ['pkg/reports/Folder/Report.report', Readable.from([Buffer.from('<Report/>')])],
      ['pkg/reports/Empty.report', Readable.from([])],
      ['pkg/classes/Foo.cls', Buffer.from('public class Foo { void bar() {} }')],
      ['/leading/slash.txt', Buffer.from('a')],
      ['double//slash.txt', Buffer.from('b')],
      ['package.xml', Buffer.from('<Package/>')],
    ];
    const jsZip = JSZip();
    files().forEach(([path, content]) => jsZip.file(path, content));
    const expected = await jsZip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 3 },
    });

    const actual = await build(files());

    expect({ headers: headers(actual), contents: await contents(actual) }).to.deep.equal({
      headers: headers(expected),
      contents: await contents(expected),
    });
  });

  it('counts the folder entries it adds', () => {
    const zip = new ZipBuilder();
    zip.add('pkg/classes/Foo.cls', Buffer.from('a'));
    zip.add('pkg/classes/Bar.cls', Buffer.from('b'));
    zip.add('pkg/lwc/bar/bar.js', Buffer.from('c'));

    // pkg/, pkg/classes/, pkg/lwc/, pkg/lwc/bar/
    expect(zip.folderCount).to.equal(4);
  });

  it('keeps incompressible content that spans several output chunks', async () => {
    const small = randomBytes(10);
    const large = randomBytes(200_000);

    const loaded = await JSZip.loadAsync(
      await build([
        ['small.bin', small],
        ['large.bin', large],
      ]),
      { checkCRC32: true }
    );

    expect([
      await loaded.files['small.bin'].async('nodebuffer'),
      await loaded.files['large.bin'].async('nodebuffer'),
    ]).to.deep.equal([small, large]);
  });

  it('keeps the low 16 bits of an entry count over 65,535, as JSZip does', async () => {
    const zip = await build(Array.from({ length: 65_537 }, (_, i): [string, Buffer] => [`f${i}`, Buffer.alloc(0)]));

    expect([zip.readUInt16LE(zip.length - 14), zip.readUInt16LE(zip.length - 12)]).to.deep.equal([1, 1]);
  });

  it('rejects with the error of a stream it cannot read', async () => {
    const whoops = new Error('whoops!');
    const broken = new Readable({
      read() {
        this.destroy(whoops);
      },
    });

    const result = await build([['broken.txt', broken]]).catch((e: unknown) => e);

    expect(result).to.equal(whoops);
  });
});

describe('ZipBuilder streams', () => {
  it('rejects with the error of a stream that fails before build', async () => {
    const whoops = new Error('whoops!');
    const stream = new Readable({ read() {} });
    const zip = new ZipBuilder();
    zip.add('early.txt', stream);
    stream.destroy(whoops);
    await new Promise((resolve) => setImmediate(resolve));

    expect(await zip.build().catch((e: unknown) => e)).to.equal(whoops);
  });

  it('reads a stream of text chunks as UTF-8', async () => {
    const loaded = await JSZip.loadAsync(await build([['text.txt', Readable.from(['h', 'éllo'])]]), {
      checkCRC32: true,
    });

    expect(await loaded.files['text.txt'].async('string')).to.equal('héllo');
  });
});

describe('crc32Fallback', () => {
  it('gives the standard CRC-32 check value', () => {
    expect(crc32Fallback(Buffer.from('123456789'))).to.equal(0xcbf43926);
  });

  it('matches zlib.crc32 for any input', function () {
    const nativeCrc32 = (zlib as { crc32?: (data: Uint8Array) => number }).crc32;
    if (!nativeCrc32) this.skip();
    for (let i = 0; i < 200; i++) {
      const data = randomBytes(randomInt(0, 5000));
      expect(crc32Fallback(data)).to.equal(nativeCrc32?.(data));
    }
  });
});
