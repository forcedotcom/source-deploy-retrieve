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
import { basename, join } from 'node:path';
import { Messages } from '@salesforce/core/messages';
import { DEFAULT_PACKAGE_ROOT_SFDX } from '../../common/constants';
import { WriteInfo } from '../types';
import { SourceComponent } from '../../resolve/sourceComponent';
import { getReplacementStreamForReadable } from '../replacements';
import { BaseMetadataTransformer } from './baseMetadataTransformer';

Messages.importMessagesDirectory(__dirname);
const messages = Messages.loadMessages('@salesforce/source-deploy-retrieve', 'sdr');

/**
 * Transformer for enrichment components, which are plain files with no -meta.xml.
 *
 * - to metadata: `objects/<Obj>/enrichments/<dir>/<file>` => `objects/enrichments/<dir>/<file>`
 * - to source: `objects/enrichments/<dir>/<file>` => `main/default/objects/<Obj>/enrichments/<dir>/<file>`
 */
export class EnrichmentMetadataTransformer extends BaseMetadataTransformer {
  // does not read `type.enrichment` (the output comes from `directoryName`), so it needs no validation of it
  // eslint-disable-next-line @typescript-eslint/require-await, class-methods-use-this
  public async toMetadataFormat(component: SourceComponent): Promise<WriteInfo[]> {
    const file = getFile(component);
    return [
      {
        source: getReplacementStreamForReadable(component, file),
        output: join(component.type.directoryName, basename(file)),
      },
    ];
  }

  // eslint-disable-next-line @typescript-eslint/require-await, class-methods-use-this
  public async toSourceFormat({
    component,
    mergeWith,
  }: {
    component: SourceComponent;
    mergeWith?: SourceComponent;
  }): Promise<WriteInfo[]> {
    if (!component.type.enrichment) {
      throw messages.createError('error_missing_enrichment_definition', [component.type.name]);
    }
    const { targetDirectory, directory } = component.type.enrichment;
    const file = getFile(component);
    return [
      {
        source: getReplacementStreamForReadable(component, file),
        output:
          mergeWith?.xml ??
          join(
            DEFAULT_PACKAGE_ROOT_SFDX,
            targetDirectory,
            component.fullName.split('.')[0],
            'enrichments',
            directory,
            basename(file)
          ),
      },
    ];
  }
}

const getFile = (component: SourceComponent): string => {
  if (!component.xml) {
    throw messages.createError('error_parsing_xml', [component.fullName, component.type.name]);
  }
  return component.xml;
};
