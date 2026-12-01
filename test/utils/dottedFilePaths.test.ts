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
import { META_XML_SUFFIX } from '../../src/common';
import { filePathsFromMetadataComponent } from '../../src/utils/filePathGenerator';
import { fixturePaths, OBJECT_ENRICHMENT_TYPE } from '../mock/dottedTypeRegistry';

// the default generator appends -meta.xml; dropping it for enrichment files (plain-name source layout) is a later work item.
// These tests pin that the dotted names themselves are not cut or prefixed.
describe('filePathsFromMetadataComponent with dotted type and member names', () => {
  it('regenerates the object enrichment fixture path', () => {
    expect(
      filePathsFromMetadataComponent(
        { fullName: 'Enrichment_Test__c', type: OBJECT_ENRICHMENT_TYPE },
        fixturePaths.packageDir
      )
    ).to.deep.equal([fixturePaths.object + META_XML_SUFFIX]);
  });

  it('regenerates the field enrichment fixture path from a two-segment name', () => {
    expect(
      filePathsFromMetadataComponent(
        { fullName: 'Customer_Profile__c.Email__c', type: OBJECT_ENRICHMENT_TYPE },
        fixturePaths.packageDir
      )
    ).to.deep.equal([fixturePaths.field + META_XML_SUFFIX]);
  });

  it('does not throw for a name with an empty trailing segment', () => {
    expect(() =>
      filePathsFromMetadataComponent({ fullName: 'Customer_Profile__c.', type: OBJECT_ENRICHMENT_TYPE })
    ).to.not.throw();
  });
});
