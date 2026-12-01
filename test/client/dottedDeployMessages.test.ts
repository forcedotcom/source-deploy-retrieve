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
import { getDeployMessages, toKey } from '../../src/client/deployMessages';
import { RegistryAccess } from '../../src';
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
    const key = toKey({
      type: new RegistryAccess().getTypeByName('CustomObject.PilotAIGeneratedDescriptionEnrichment'),
      fullName: 'Customer_Profile__c.Email__c',
    });
    expect(getDeployMessages(status()).has(key)).to.equal(true);
  });
});
