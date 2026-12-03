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
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { expect } from 'chai';
import { MetadataResolver, RegistryAccess, SourceComponent } from '../../../src';
import { EnrichmentMetadataTransformer } from '../../../src/convert/transformers/enrichmentMetadataTransformer';

const DIR = 'aiGeneratedDescriptions';
const CONTENT =
  '<CustomObject.PilotAIGeneratedDescriptionEnrichment>\n  <description>hi</description>\n</CustomObject.PilotAIGeneratedDescriptionEnrichment>\n';

const readAll = async (stream: Readable): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString();
};

describe('EnrichmentMetadataTransformer', () => {
  let root: string;
  const transformer = new EnrichmentMetadataTransformer();

  const resolve = (relativeDir: string[], file: string): SourceComponent => {
    const dir = join(root, ...relativeDir);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, file);
    writeFileSync(path, CONTENT);
    return new MetadataResolver(new RegistryAccess()).getComponentsFromPath(path)[0];
  };
  const sourceComponent = (file: string): SourceComponent =>
    resolve(['main', 'default', 'objects', file.split('.')[0], 'enrichments', DIR], file);
  const flatComponent = (file: string): SourceComponent =>
    resolve(['main', 'default', 'objects', 'enrichments', DIR], file);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'enrichment-transformer-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe('toMetadataFormat', () => {
    it('writes the flat path', async () => {
      const [info] = await transformer.toMetadataFormat(sourceComponent('Foo__c.aigenerateddescription'));
      expect(info.output).to.equal(join('objects', 'enrichments', DIR, 'Foo__c.aigenerateddescription'));
    });

    it('keeps both segments of a two-segment name', async () => {
      const [info] = await transformer.toMetadataFormat(sourceComponent('Foo__c.Bar__c.aigenerateddescription'));
      expect(info.output).to.equal(join('objects', 'enrichments', DIR, 'Foo__c.Bar__c.aigenerateddescription'));
    });

    it('passes the file content through unchanged', async () => {
      const [info] = await transformer.toMetadataFormat(sourceComponent('Foo__c.aigenerateddescription'));
      expect(await readAll(info.source as Readable)).to.equal(CONTENT);
    });

    it('throws when the component has no file', async () => {
      const type = new RegistryAccess().getTypeByName('CustomObject.PilotAIGeneratedDescriptionEnrichment');
      try {
        await transformer.toMetadataFormat(new SourceComponent({ name: 'Foo__c', type }));
        expect.fail('should have thrown');
      } catch (e) {
        expect((e as Error).name).to.equal('Error_parsing_xmlError');
      }
    });
  });

  describe('toSourceFormat', () => {
    it('reports the missing enrichment definition before a missing file', async () => {
      const type = {
        ...new RegistryAccess().getTypeByName('CustomObject.PilotAIGeneratedDescriptionEnrichment'),
        enrichment: undefined,
      };
      try {
        await transformer.toSourceFormat({ component: new SourceComponent({ name: 'Foo__c', type }) });
        expect.fail('should have thrown');
      } catch (e) {
        expect((e as Error).message).to.include('has no enrichment definition');
      }
    });

    it('throws when the type has no enrichment definition', async () => {
      const type = {
        ...new RegistryAccess().getTypeByName('CustomObject.PilotAIGeneratedDescriptionEnrichment'),
        enrichment: undefined,
      };
      const component = flatComponent('Foo__c.aigenerateddescription');
      try {
        await transformer.toSourceFormat({
          component: new SourceComponent({ name: 'Foo__c', type, xml: component.xml }),
        });
        expect.fail('should have thrown');
      } catch (e) {
        expect((e as Error).message).to.include('has no enrichment definition');
      }
    });

    it('writes the object folder path with no -meta.xml', async () => {
      const [info] = await transformer.toSourceFormat({ component: flatComponent('Foo__c.aigenerateddescription') });
      expect(info.output).to.equal(
        join('main', 'default', 'objects', 'Foo__c', 'enrichments', DIR, 'Foo__c.aigenerateddescription')
      );
    });

    it('uses the part before the first dot as the object folder', async () => {
      const [info] = await transformer.toSourceFormat({
        component: flatComponent('Foo__c.Bar__c.aigenerateddescription'),
      });
      expect(info.output).to.equal(
        join('main', 'default', 'objects', 'Foo__c', 'enrichments', DIR, 'Foo__c.Bar__c.aigenerateddescription')
      );
    });

    it('writes to mergeWith when present', async () => {
      const mergeWith = sourceComponent('Foo__c.aigenerateddescription');
      const [info] = await transformer.toSourceFormat({
        component: flatComponent('Foo__c.aigenerateddescription'),
        mergeWith,
      });
      expect(info.output).to.equal(mergeWith.xml);
    });

    it('passes the file content through unchanged', async () => {
      const [info] = await transformer.toSourceFormat({ component: flatComponent('Foo__c.aigenerateddescription') });
      expect(await readAll(info.source as Readable)).to.equal(CONTENT);
    });
  });
});
