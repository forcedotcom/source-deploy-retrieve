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
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RegistryAccess, VirtualDirectory, VirtualTreeContainer, registry as shippedRegistry } from '../../src';
import { MetadataRegistry, MetadataType } from '../../src/registry/types';

/** test-only types: these must never be added to the shipped registry JSON */
const objectEnrichment: MetadataType = {
  id: 'customobject.pilotaigenerateddescriptionenrichment',
  name: 'CustomObject.PilotAIGeneratedDescriptionEnrichment',
  suffix: 'aigenerateddescription',
  directoryName: 'enrichments',
  inFolder: false,
};

const dottedMetadataRegistry: MetadataRegistry = {
  ...shippedRegistry,
  types: {
    ...shippedRegistry.types,
    [objectEnrichment.id]: objectEnrichment,
  },
  suffixes: {
    ...shippedRegistry.suffixes,
    [objectEnrichment.suffix as string]: objectEnrichment.id,
  },
};

export const OBJECT_ENRICHMENT_TYPE = objectEnrichment;
export const dottedRegistry = new RegistryAccess(dottedMetadataRegistry);

const PACKAGE_DIR = join('force-app', 'main', 'default');
const enrichmentDir = join(PACKAGE_DIR, 'enrichments');

export const fixturePaths = {
  packageDir: PACKAGE_DIR,
  object: join(enrichmentDir, 'Enrichment_Test__c.aigenerateddescription'),
  field: join(enrichmentDir, 'Customer_Profile__c.Email__c.aigenerateddescription'),
};

export const objectXml = (): string =>
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<CustomObject.PilotAIGeneratedDescriptionEnrichment xmlns="http://soap.sforce.com/2006/04/metadata">\n' +
  '    <description>object description</description>\n' +
  '</CustomObject.PilotAIGeneratedDescriptionEnrichment>\n';

export const fieldXml = (): string =>
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<CustomObject.PilotAIGeneratedDescriptionEnrichment xmlns="http://soap.sforce.com/2006/04/metadata">\n' +
  '    <description>field description</description>\n' +
  '</CustomObject.PilotAIGeneratedDescriptionEnrichment>\n';

export const fixtureVirtualFs = (): VirtualDirectory[] => [
  { dirPath: 'force-app', children: ['main'] },
  { dirPath: join('force-app', 'main'), children: ['default'] },
  { dirPath: PACKAGE_DIR, children: ['enrichments'] },
  {
    dirPath: enrichmentDir,
    children: [
      { name: 'Enrichment_Test__c.aigenerateddescription', data: Buffer.from(objectXml()) },
      { name: 'Customer_Profile__c.Email__c.aigenerateddescription', data: Buffer.from(fieldXml()) },
    ],
  },
];

export const fixtureTree = (): VirtualTreeContainer => new VirtualTreeContainer(fixtureVirtualFs());

/** for tests that need real files (ex: convert streams file contents, which the virtual tree can't) */
export const writeFixturesToDisk = (root: string): void => {
  for (const [path, xml] of [
    [fixturePaths.object, objectXml()],
    [fixturePaths.field, fieldXml()],
  ]) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), xml);
  }
};
