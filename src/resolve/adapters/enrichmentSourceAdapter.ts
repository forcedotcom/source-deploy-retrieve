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
import { basename } from 'node:path';
import { SourcePath } from '../../common/types';
import { MetadataXml } from '../types';
import { extName } from '../../utils/path';
import { DefaultSourceAdapter } from './defaultSourceAdapter';

/**
 * Source adapter for enrichment types. Handles plain files named `<Target>.<suffix>` with no `-meta.xml`.
 * The resolver picks the type from the file's folders, so the file name is the full name.
 *
 * __Example Structure__:
 * ```text
 * objects/
 * ├── Foo__c/
 * │   └── enrichments/
 * │       └── aiGeneratedDescriptions/
 * │           ├── Foo__c.aigenerateddescription
 * │           └── Foo__c.Bar__c.aigenerateddescription
 * ```
 */
export class EnrichmentSourceAdapter extends DefaultSourceAdapter {
  protected parseAsRootMetadataXml(path: SourcePath): MetadataXml | undefined {
    const suffix = extName(path);
    if (suffix !== this.type.suffix) {
      return undefined;
    }
    return { fullName: basename(path, `.${suffix}`), suffix, path };
  }
}
