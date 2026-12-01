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
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'chai';
import JSZip from 'jszip';
import { Logger } from '@salesforce/core/logger';
import { extract } from '../../src/client/retrieveExtract';
import { getDeployMessages, toKey } from '../../src/client/deployMessages';
import { dottedRegistry, OBJECT_ENRICHMENT_TYPE, objectXml, fieldXml } from '../mock/dottedTypeRegistry';
import { MetadataApiDeployStatus } from '../../src/client/types';

describe('deploy messages with dotted type and member names', () => {
  const status = (): MetadataApiDeployStatus =>
    ({
      details: {
        componentSuccesses: [
          {
            componentType: 'CustomObject.PilotAIGeneratedDescriptionEnrichment',
            fullName: 'Customer_Profile__c.Email__c',
            fileName: 'enrichments/Customer_Profile__c.Email__c.aigenerateddescription',
            created: 'true',
            success: 'true',
          },
        ],
        componentFailures: [],
      },
    } as unknown as MetadataApiDeployStatus);

  it('keys a message by the dotted type and the full member name', () => {
    const key = toKey({ type: OBJECT_ENRICHMENT_TYPE, fullName: 'Customer_Profile__c.Email__c' });
    expect(getDeployMessages(status()).has(key)).to.equal(true);
  });
});

describe('retrieve extraction with dotted type and member names', () => {
  let out: string;
  beforeEach(() => {
    out = mkdtempSync(join(tmpdir(), 'sdr-dotted-extract-'));
  });
  afterEach(() => {
    rmSync(out, { recursive: true, force: true });
  });

  it('extracts a retrieved zip into source format without cutting or prefixing names', async () => {
    const zip = new JSZip();
    zip.file(
      'unpackaged/package.xml',
      '<?xml version="1.0" encoding="UTF-8"?><Package xmlns="http://soap.sforce.com/2006/04/metadata"><types><members>*</members><name>CustomObject.PilotAIGeneratedDescriptionEnrichment</name></types><version>68.0</version></Package>'
    );
    zip.file('unpackaged/enrichments/Enrichment_Test__c.aigenerateddescription', objectXml());
    zip.file('unpackaged/enrichments/Customer_Profile__c.Email__c.aigenerateddescription', fieldXml());

    const { componentSet } = await extract({
      zip: await zip.generateAsync({ type: 'nodebuffer' }),
      options: { output: out, registry: dottedRegistry, usernameOrConnection: 'test@example.com' },
      logger: Logger.childFromRoot('dotted-extract-test'),
    });

    expect(
      componentSet
        .getSourceComponents()
        .toArray()
        .map((c) => `${c.type.name}#${c.fullName}`)
        .sort()
    ).to.deep.equal([
      'CustomObject.PilotAIGeneratedDescriptionEnrichment#Customer_Profile__c.Email__c',
      'CustomObject.PilotAIGeneratedDescriptionEnrichment#Enrichment_Test__c',
    ]);
    const [packageDir] = readdirSync(out);
    expect(readdirSync(join(out, packageDir, 'main', 'default', 'enrichments')).sort()).to.deep.equal([
      'Customer_Profile__c.Email__c.aigenerateddescription-meta.xml',
      'Enrichment_Test__c.aigenerateddescription-meta.xml',
    ]);
  });
});
