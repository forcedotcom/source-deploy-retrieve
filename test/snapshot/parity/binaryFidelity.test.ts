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
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { expect } from 'chai';
import { ComponentSetBuilder } from '../../../src/collections/componentSetBuilder';
import { MetadataConverter } from '../../../src/convert/metadataConverter';
import { RegistryAccess } from '../../../src/registry/registryAccess';
import { readZipEntries } from '../helper/conversions';

/**
 * Text snapshots go through a utf8 round trip, and the zip manifest only records that a `.resource` entry exists.
 * Neither would notice a conversion (or a zip library swap) corrupting binary content, so assert bytes here.
 */
const original = path.join('test', 'snapshot', 'sampleProjects', 'staticResource');
const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
const zipByName = (zip: Buffer): Map<string, Buffer> => new Map(readZipEntries(zip).map((e) => [e.name, e.data]));

describe('binary content survives conversion byte-for-byte', () => {
  let tmp: string;
  let registry: RegistryAccess;
  const mdapiResource = (name: string): string => path.join(tmp, 'originalMdapi', 'staticresources', name);

  before(async () => {
    tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sdr-binary-'));
    await fs.promises.cp(original, tmp, {
      recursive: true,
      filter: (src) => !src.includes('__snapshots__'),
    });
    registry = new RegistryAccess(undefined, tmp);
    const cs = await ComponentSetBuilder.build({ sourcepath: [path.join(tmp, 'originalMdapi')], projectDir: tmp });
    await new MetadataConverter(registry).convert(cs, 'source', {
      type: 'directory',
      outputDirectory: path.join(tmp, 'force-app'),
      genUniqueDir: false,
    });
  });

  after(async () => {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  });

  const toZip = async (): Promise<Map<string, Buffer>> => {
    const cs = await ComponentSetBuilder.build({ sourcepath: [path.join(tmp, 'force-app')], projectDir: tmp });
    const { zipBuffer } = await new MetadataConverter(registry).convert(cs, 'metadata', { type: 'zip' });
    return zipByName(zipBuffer!);
  };

  it('keeps a packed (zip) static resource identical when it is unpacked and re-zipped', async () => {
    const resource = (await toZip()).get('staticresources/leafletjs.resource');
    expect(resource, 'leafletjs.resource in zip').to.not.equal(undefined);
    const originalInner = zipByName(await fs.promises.readFile(mdapiResource('leafletjs.resource')));
    const roundTripInner = zipByName(resource!);

    // compare what the archive contains, not the archive bytes (timestamps and compression level vary)
    expect([...roundTripInner.keys()].sort(), 'nested archive entry names').to.deep.equal(
      [...originalInner.keys()].sort()
    );
    for (const [name, data] of originalInner) {
      expect(sha(roundTripInner.get(name)!), `nested entry ${name}`).to.equal(sha(data));
    }
    // the unpacked source holds real PNG bytes, not utf8-mangled text
    const png = await fs.promises.readFile(
      path.join(tmp, 'force-app', 'main', 'default', 'staticresources', 'leafletjs', 'images', 'marker-icon.png')
    );
    expect(sha(png)).to.equal(sha(originalInner.get('images/marker-icon.png')!));
    expect([...png.subarray(0, 8)], 'PNG signature').to.deep.equal([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });

  for (const name of ['sample_data_brokers', 'sample_data_contacts', 'sample_data_properties']) {
    it(`keeps the single-file resource ${name} identical`, async () => {
      const resource = (await toZip()).get(`staticresources/${name}.resource`);
      expect(resource, `${name}.resource in zip`).to.not.equal(undefined);
      expect(sha(resource!)).to.equal(sha(await fs.promises.readFile(mdapiResource(`${name}.resource`))));
    });
  }
});
