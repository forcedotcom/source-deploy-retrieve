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
import { expect } from 'chai';
import { ComponentSet, DestructiveChangesType, RegistryAccess, VirtualTreeContainer } from '../../src';
import { entryToTypeAndName } from '../../src/collections/componentSetBuilder';

const dottedRegistry = new RegistryAccess();

const DOTTED_TYPE = 'CustomObject.PilotAIGeneratedDescriptionEnrichment';

const manifest = (types: Array<{ members: string[]; name: string }>): string =>
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<Package xmlns="http://soap.sforce.com/2006/04/metadata">\n' +
  types
    .map(
      (t) =>
        '    <types>' + t.members.map((m) => `<members>${m}</members>`).join('') + `<name>${t.name}</name></types>\n`
    )
    .join('') +
  '    <version>68.0</version>\n' +
  '</Package>\n';

const fromManifestXml = async (xml: string, file = 'package.xml'): Promise<ComponentSet> =>
  ComponentSet.fromManifest({
    manifestPath: file,
    registry: dottedRegistry,
    tree: new VirtualTreeContainer([{ dirPath: '.', children: [{ name: file, data: Buffer.from(xml) }] }]),
  });

describe('ComponentSet with dotted type names', () => {
  it('keeps CustomObject and the dotted type separate and writes the same names back', async () => {
    const set = await fromManifestXml(
      manifest([
        { members: ['Enrichment_Test__c'], name: 'CustomObject' },
        { members: ['Enrichment_Test__c'], name: DOTTED_TYPE },
      ])
    );

    expect(
      set
        .toArray()
        .map((c) => `${c.type.name}#${c.fullName}`)
        .sort()
    ).to.deep.equal(['CustomObject#Enrichment_Test__c', `${DOTTED_TYPE}#Enrichment_Test__c`]);

    const packageXml = await set.getPackageXml();
    expect(packageXml).to.include(`<name>${DOTTED_TYPE}</name>`);
    expect(packageXml).to.include('<name>CustomObject</name>');
    expect(packageXml.match(/<members>Enrichment_Test__c<\/members>/g)).to.have.length(2);
  });

  it('writes the registry casing back when the manifest uses a different casing', async () => {
    const set = await fromManifestXml(manifest([{ members: ['Enrichment_Test__c'], name: DOTTED_TYPE.toLowerCase() }]));
    expect(await set.getPackageXml()).to.include(`<name>${DOTTED_TYPE}</name>`);
  });

  it('round trips a wildcard member', async () => {
    const set = await fromManifestXml(manifest([{ members: ['*'], name: DOTTED_TYPE }]));
    const packageXml = await set.getPackageXml();
    expect(packageXml).to.include('<members>*</members>');
    expect(packageXml).to.include(`<name>${DOTTED_TYPE}</name>`);
  });

  it('round trips a two-segment member name', async () => {
    const set = await fromManifestXml(manifest([{ members: ['Customer_Profile__c.Email__c'], name: DOTTED_TYPE }]));
    expect(await set.getPackageXml()).to.include('<members>Customer_Profile__c.Email__c</members>');
  });

  it('round trips a destructive manifest with the dotted type', async () => {
    const set = await ComponentSet.fromManifest({
      manifestPath: 'package.xml',
      registry: dottedRegistry,
      destructivePre: 'destructiveChangesPre.xml',
      tree: new VirtualTreeContainer([
        {
          dirPath: '.',
          children: [
            { name: 'package.xml', data: Buffer.from(manifest([{ members: ['*'], name: 'CustomObject' }])) },
            {
              name: 'destructiveChangesPre.xml',
              data: Buffer.from(manifest([{ members: ['Enrichment_Test__c'], name: DOTTED_TYPE }])),
            },
          ],
        },
      ]),
    });
    expect(await set.getPackageXml(4, DestructiveChangesType.PRE)).to.include(`<name>${DOTTED_TYPE}</name>`);
  });
});

describe('ComponentSetBuilder --metadata entries with dotted type names', () => {
  const parse = entryToTypeAndName(dottedRegistry);

  it('parses a dotted type with a member name', () => {
    const { type, metadataName } = parse(`${DOTTED_TYPE}:Enrichment_Test__c`);
    expect(type.name).to.equal(DOTTED_TYPE);
    expect(metadataName).to.equal('Enrichment_Test__c');
  });

  it('treats a dotted type with no name as a wildcard', () => {
    expect(parse(DOTTED_TYPE).metadataName).to.equal('*');
  });

  it('is case insensitive on the dotted type name', () => {
    expect(parse(DOTTED_TYPE.toLowerCase()).type.name).to.equal(DOTTED_TYPE);
  });
});
