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
import { ComponentSet, MetadataResolver, VirtualTreeContainer } from '../../src';
import { OBJECT_ENRICHMENT_TYPE, fixturePaths, fixtureTree } from '../mock/dottedTypeRegistry';
import { dottedRegistry } from '../mock/dottedTypeRegistry';

describe('MetadataResolver with dotted type and member names', () => {
  const resolve = (): Array<{ type: string; fullName: string; xml?: string }> =>
    new MetadataResolver(dottedRegistry, fixtureTree())
      .getComponentsFromPath('force-app')
      .map((c) => ({ type: c.type.name, fullName: c.fullName, xml: c.xml }))
      .sort((a, b) => a.fullName.localeCompare(b.fullName));

  it('resolves a one-segment member under a dotted type', () => {
    expect(resolve()).to.deep.include({
      type: 'CustomObject.PilotAIGeneratedDescriptionEnrichment',
      fullName: 'Enrichment_Test__c',
      xml: fixturePaths.object,
    });
  });

  it('resolves a two-segment member without cutting or prefixing it', () => {
    expect(resolve()).to.deep.include({
      type: 'CustomObject.PilotAIGeneratedDescriptionEnrichment',
      fullName: 'Customer_Profile__c.Email__c',
      xml: fixturePaths.field,
    });
  });
});

describe('probes: other ways dotted names reach the resolver', () => {
  const DOTTED = 'CustomObject.PilotAIGeneratedDescriptionEnrichment';

  it('resolves a one-segment file passed as a direct path', () => {
    const [component] = new MetadataResolver(dottedRegistry, fixtureTree()).getComponentsFromPath(fixturePaths.object);
    expect(component.type.name).to.equal(DOTTED);
    expect(component.fullName).to.equal('Enrichment_Test__c');
  });

  it('resolves a two-segment file passed as a direct path without cutting the name', () => {
    const [component] = new MetadataResolver(dottedRegistry, fixtureTree()).getComponentsFromPath(fixturePaths.field);
    expect(component.type.name).to.equal(DOTTED);
    expect(component.fullName).to.equal('Customer_Profile__c.Email__c');
  });

  it('resolves metadata-format (retrieved) files with a package.xml beside them', () => {
    const tree = new VirtualTreeContainer([
      { dirPath: 'unpackaged', children: ['package.xml', 'enrichments'] },
      {
        dirPath: join('unpackaged', 'enrichments'),
        children: [
          { name: 'Enrichment_Test__c.aigenerateddescription', data: Buffer.from('<x/>') },
          { name: 'Customer_Profile__c.Email__c.aigenerateddescription', data: Buffer.from('<x/>') },
        ],
      },
    ]);
    const names = new MetadataResolver(dottedRegistry, tree)
      .getComponentsFromPath('unpackaged')
      .map((c) => `${c.type.name}#${c.fullName}`)
      .sort();
    expect(names).to.deep.equal([`${DOTTED}#Customer_Profile__c.Email__c`, `${DOTTED}#Enrichment_Test__c`]);
  });

  it('filters source by a manifest-style include set using the dotted names', () => {
    const include = new ComponentSet(
      [{ type: OBJECT_ENRICHMENT_TYPE, fullName: 'Customer_Profile__c.Email__c' }],
      dottedRegistry
    );
    const set = ComponentSet.fromSource({
      fsPaths: ['force-app'],
      include,
      registry: dottedRegistry,
      tree: fixtureTree(),
    });
    expect(
      set
        .getSourceComponents()
        .toArray()
        .map((c) => c.fullName)
    ).to.deep.equal(['Customer_Profile__c.Email__c']);
  });
});
