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
import { expect } from 'chai';
import { createSandbox } from 'sinon';
import { ComponentSet, MetadataResolver, RegistryAccess, VirtualTreeContainer } from '../../src';
import { ForceIgnore } from '../../src/resolve/forceIgnore';

const PKG = join('force-app', 'main', 'default');
const OBJECT_TYPE = 'CustomObject.PilotAIGeneratedDescriptionEnrichment';

const sourcePath = (file: string, obj = 'Foo__c', dir = 'aiGeneratedDescriptions'): string =>
  join(PKG, 'objects', obj, 'enrichments', dir, file);
const flatPath = (file: string, targetDir = 'objects', dir = 'aiGeneratedDescriptions'): string =>
  join(PKG, targetDir, 'enrichments', dir, file);

const resolveFile = (registry: RegistryAccess, path: string): string[] =>
  new MetadataResolver(registry, VirtualTreeContainer.fromFilePaths([path]))
    .getComponentsFromPath(path)
    .map((c) => `${c.type.name}#${c.fullName}`);

describe('MetadataResolver enrichment files', () => {
  const shipped = new RegistryAccess();

  describe('a single file with the shipped registry', () => {
    it('resolves an object enrichment in the source layout', () => {
      expect(resolveFile(shipped, sourcePath('Foo__c.aigenerateddescription'))).to.deep.equal([
        `${OBJECT_TYPE}#Foo__c`,
      ]);
    });

    it('resolves an object enrichment in the flat layout', () => {
      expect(resolveFile(shipped, flatPath('Foo__c.aigenerateddescription'))).to.deep.equal([`${OBJECT_TYPE}#Foo__c`]);
    });

    it('keeps both segments of a field enrichment name', () => {
      expect(resolveFile(shipped, flatPath('Foo__c.Bar__c.aigenerateddescription'))).to.deep.equal([
        `${OBJECT_TYPE}#Foo__c.Bar__c`,
      ]);
    });

    it('points the component at the file itself', () => {
      const path = flatPath('Foo__c.aigenerateddescription');
      const [component] = new MetadataResolver(
        shipped,
        VirtualTreeContainer.fromFilePaths([path])
      ).getComponentsFromPath(path);
      expect(component.xml).to.equal(path);
    });

    it('still throws for the suffix outside an enrichment folder', () => {
      expect(() => resolveFile(shipped, join(PKG, 'classes', 'Foo__c.aigenerateddescription'))).to.throw(
        'Could not infer a metadata type'
      );
    });
  });

  describe('forceignore', () => {
    const sandbox = createSandbox();
    afterEach(() => sandbox.restore());

    it('does not resolve a forceignored enrichment file', () => {
      const path = flatPath('Foo__c.aigenerateddescription');
      sandbox.stub(ForceIgnore.prototype, 'denies').returns(true);
      const resolver = new MetadataResolver(shipped, VirtualTreeContainer.fromFilePaths([path]));
      expect(resolver.getComponentsFromPath(path)).to.deep.equal([]);
      expect(resolver.forceIgnoredPaths.has(path)).to.equal(true);
    });
  });

  describe('walking directories', () => {
    const OBJECT_FILES = [
      join(PKG, 'objects', 'Foo__c', 'Foo__c.object-meta.xml'),
      join(PKG, 'objects', 'Foo__c', 'fields', 'Bar__c.field-meta.xml'),
    ];
    const SOURCE_ENRICHMENT = sourcePath('Foo__c.aigenerateddescription');
    const names = (paths: string[], from: string, registry = shipped): string[] =>
      new MetadataResolver(registry, VirtualTreeContainer.fromFilePaths(paths))
        .getComponentsFromPath(from)
        .map((c) => `${c.type.name}#${c.fullName}`)
        .sort();

    it('returns the object and its enrichment once each for a project', () => {
      expect(names([...OBJECT_FILES, SOURCE_ENRICHMENT], 'force-app')).to.deep.equal([
        'CustomObject#Foo__c',
        `${OBJECT_TYPE}#Foo__c`,
      ]);
    });

    it('returns only the enrichment for the enrichments folders', () => {
      const all = [...OBJECT_FILES, SOURCE_ENRICHMENT];
      const folder = join(PKG, 'objects', 'Foo__c', 'enrichments');
      expect(names(all, folder)).to.deep.equal([`${OBJECT_TYPE}#Foo__c`]);
      expect(names(all, join(folder, 'aiGeneratedDescriptions'))).to.deep.equal([`${OBJECT_TYPE}#Foo__c`]);
    });

    it('resolves an object without an enrichments folder exactly as before', () => {
      expect(names(OBJECT_FILES, 'force-app')).to.deep.equal(['CustomObject#Foo__c']);
    });

    it('resolves source and flat layouts in one project once each', () => {
      expect(
        names([...OBJECT_FILES, SOURCE_ENRICHMENT, flatPath('Baz__c.aigenerateddescription')], 'force-app')
      ).to.deep.equal(['CustomObject#Foo__c', `${OBJECT_TYPE}#Baz__c`, `${OBJECT_TYPE}#Foo__c`]);
    });

    it('does not find an enrichment file in an enrichments folder outside an object or target folder', () => {
      expect(names([join(PKG, 'classes', 'enrichments', 'Foo__c.aigenerateddescription')], 'force-app')).to.deep.equal(
        []
      );
    });

    it('does not walk an enrichments folder under a strict type that has no enrichment types', () => {
      const bot = join(PKG, 'bots', 'MyBot', 'MyBot.bot-meta.xml');
      const stray = join(PKG, 'bots', 'MyBot', 'enrichments', 'Stray.object-meta.xml');
      expect(names([bot, stray], 'force-app')).to.deep.equal(['Bot#MyBot']);
    });

    it('filters enrichments with an include set', () => {
      const include = new ComponentSet([{ type: OBJECT_TYPE, fullName: 'Foo__c' }], shipped);
      const set = ComponentSet.fromSource({
        fsPaths: ['force-app'],
        include,
        registry: shipped,
        tree: VirtualTreeContainer.fromFilePaths([...OBJECT_FILES, SOURCE_ENRICHMENT]),
      });
      expect(
        set
          .getSourceComponents()
          .toArray()
          .map((c) => `${c.type.name}#${c.fullName}`)
      ).to.deep.equal([`${OBJECT_TYPE}#Foo__c`]);
    });
  });
});
