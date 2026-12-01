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
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { expect } from 'chai';
import { META_XML_SUFFIX } from '../../src/common';
import { ComponentSet, MetadataConverter, MetadataResolver } from '../../src';
import { dottedRegistry, fixturePaths, writeFixturesToDisk } from '../mock/dottedTypeRegistry';

describe('MetadataConverter with dotted type and member names', () => {
  let root: string;
  let out: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sdr-dotted-'));
    out = join(root, 'out');
    mkdirSync(out);
    writeFixturesToDisk(join(root, 'src'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const components = () => new MetadataResolver(dottedRegistry).getComponentsFromPath(join(root, 'src'));

  it('writes the dotted root element whole and does not cut or prefix names in the package.xml', async () => {
    const converter = new MetadataConverter(dottedRegistry);
    const { packagePath } = await converter.convert(new ComponentSet(components(), dottedRegistry), 'metadata', {
      type: 'directory',
      outputDirectory: out,
    });

    const objectFile = readFileSync(
      join(packagePath as string, 'enrichments', 'Enrichment_Test__c.aigenerateddescription'),
      'utf8'
    );
    expect(objectFile).to.include('<CustomObject.PilotAIGeneratedDescriptionEnrichment');

    const packageXml = readFileSync(join(packagePath as string, 'package.xml'), 'utf8');
    expect(packageXml).to.include('<name>CustomObject.PilotAIGeneratedDescriptionEnrichment</name>');
    expect(packageXml).to.include('<members>Enrichment_Test__c</members>');
    expect(packageXml).to.include('<members>Customer_Profile__c.Email__c</members>');
    expect(packageXml).to.not.include('Customer_Profile__c.Customer_Profile__c');
    expect(packageXml).to.not.include('<members>Customer_Profile__c</members>');
  });

  it('converts back to source format at the fixture paths with the dotted root element intact', async () => {
    const converter = new MetadataConverter(dottedRegistry);
    const { packagePath } = await converter.convert(new ComponentSet(components(), dottedRegistry), 'metadata', {
      type: 'directory',
      outputDirectory: out,
    });
    const back = join(root, 'back');
    mkdirSync(back);
    const metadataComponents = new MetadataResolver(dottedRegistry).getComponentsFromPath(packagePath as string);
    expect(metadataComponents.map((c) => c.fullName).sort()).to.deep.equal([
      'Customer_Profile__c.Email__c',
      'Enrichment_Test__c',
    ]);

    await converter.convert(new ComponentSet(metadataComponents, dottedRegistry), 'source', {
      type: 'directory',
      outputDirectory: back,
      packageName: 'pkg',
    });

    // the default transformer adds -meta.xml in source format; the plain-name source layout belongs to a later work item
    for (const path of [fixturePaths.object, fixturePaths.field]) {
      const found = readFileSync(join(back, 'pkg', path.replace(`force-app${sep}`, '') + META_XML_SUFFIX), 'utf8');
      expect(found).to.include('<CustomObject.PilotAIGeneratedDescriptionEnrichment');
    }
  });
});
