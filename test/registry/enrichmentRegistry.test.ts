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
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'chai';
import { ComponentSet, RegistryAccess, registry } from '../../src';
import { generateEnrichmentTypes, withEnrichmentTypes } from '../../src/registry/enrichments';
import { getEffectiveRegistry } from '../../src/registry/variants';

const FIRST_TYPE = 'CustomObject.PilotAIGeneratedDescriptionEnrichment';

describe('enrichment registry entries', () => {
  const registryAccess = new RegistryAccess();

  describe('shipped registry', () => {
    it('registers the first enrichment type exactly as describeMetadata reports it', () => {
      expect(registryAccess.getTypeByName(FIRST_TYPE)).to.deep.equal({
        id: 'customobject.pilotaigenerateddescriptionenrichment',
        name: FIRST_TYPE,
        suffix: 'aigenerateddescription',
        directoryName: 'objects/enrichments/aiGeneratedDescriptions',
        inFolder: false,
        enrichment: { targetType: 'CustomObject', targetDirectory: 'objects', directory: 'aiGeneratedDescriptions' },
      });
    });

    it('is also present in the effective registry used by RegistryAccess', () => {
      expect(getEffectiveRegistry({ registryCustomizations: undefined, presets: [] }).types).to.have.property(
        'customobject.pilotaigenerateddescriptionenrichment'
      );
    });

    it('does not map the shared suffix to a type', () => {
      expect(registryAccess.getTypeBySuffix('aigenerateddescription')).to.equal(undefined);
    });

    it('does not change CustomObject', () => {
      expect(registryAccess.getTypeByName('CustomObject')).to.not.have.property('enrichment');
      expect(registryAccess.getTypeByName('CustomObject').directoryName).to.equal('objects');
      expect(registryAccess.getTypeBySuffix('object')?.name).to.equal('CustomObject');
    });

    it('marks every entry that has the enrichment property consistently', () => {
      const enrichmentTypes = Object.values(registry.types).filter((t) => t.enrichment);
      expect(enrichmentTypes).to.not.be.empty;
      enrichmentTypes.forEach((t) => {
        const { targetType, targetDirectory, directory } = t.enrichment!;
        expect(t.name, t.name).to.match(new RegExp(`^${targetType}\\..+`));
        expect(registry.types[targetType.toLowerCase()], `${targetType} is registered`).to.exist;
        expect(t.directoryName).to.equal(`${targetDirectory}/enrichments/${directory}`);
      });
    });
  });

  describe('RegistryAccess.getEnrichmentTypes', () => {
    it('lists the types that have the enrichment property', () => {
      expect(registryAccess.getEnrichmentTypes().map((t) => t.name)).to.deep.equal([FIRST_TYPE]);
    });
  });

  describe('generateEnrichmentTypes', () => {
    const types = [
      { name: 'First', suffix: 'one', dir: 'firsts' },
      { name: 'Second', suffix: 'two', dir: 'seconds', targets: ['Flow'] },
    ];
    const targets = [
      { type: 'CustomObject', dir: 'objects' },
      { type: 'Flow', dir: 'flows' },
    ];

    it('creates one entry per enrichment type and target pair, for types without a targets list', () => {
      const generated = generateEnrichmentTypes(types.slice(0, 1), targets);
      expect(generated.map((t) => t.name)).to.deep.equal(['CustomObject.First', 'Flow.First']);
      expect(generated[1]).to.deep.equal({
        id: 'flow.first',
        name: 'Flow.First',
        suffix: 'one',
        directoryName: 'flows/enrichments/firsts',
        inFolder: false,
        enrichment: { targetType: 'Flow', targetDirectory: 'flows', directory: 'firsts' },
      });
    });

    it('adds the generated types to a registry without mapping their suffixes', () => {
      const base = { types: {}, suffixes: {}, childTypes: {}, strictDirectoryNames: {} };
      const result = withEnrichmentTypes(base, types.slice(0, 1), targets);
      expect(Object.keys(result.types)).to.deep.equal(['customobject.first', 'flow.first']);
      expect(result.suffixes).to.deep.equal({});
    });

    it('limits a type with a targets list to the targets in the list', () => {
      expect(generateEnrichmentTypes(types, targets).map((t) => t.name)).to.deep.equal([
        'CustomObject.First',
        'Flow.First',
        'Flow.Second',
      ]);
    });
  });

  describe('manifest round trip', () => {
    it('loads the dotted type from a package.xml and writes the same name back', async () => {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Package xmlns="http://soap.sforce.com/2006/04/metadata">
    <types><members>Enrichment_Test__c</members><name>CustomObject</name></types>
    <types><members>Enrichment_Test__c</members><name>${FIRST_TYPE}</name></types>
    <version>68.0</version>
</Package>`;
      const dir = mkdtempSync(join(tmpdir(), 'sdr-enrichment-'));
      try {
        const manifest = join(dir, 'package.xml');
        writeFileSync(manifest, xml);
        const set = await ComponentSet.fromManifest({ manifestPath: manifest, registry: registryAccess });
        expect(set.toArray().map((c) => `${c.type.name}#${c.fullName}`)).to.have.members([
          'CustomObject#Enrichment_Test__c',
          `${FIRST_TYPE}#Enrichment_Test__c`,
        ]);
        const written = await set.getPackageXml();
        expect(written).to.include(`<name>${FIRST_TYPE}</name>`);
        expect(written).to.include('<name>CustomObject</name>');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
