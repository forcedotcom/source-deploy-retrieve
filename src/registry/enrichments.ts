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
import { MetadataRegistry, MetadataType } from './types';

/**
 * Enrichment (meta-metadata) types, and the targets they can be attached to.
 *
 * These tables are not a second registry. They are the input to `generateEnrichmentTypes`, and its output is
 * merged into the one SDR registry (see `registry.ts`). At runtime SDR reads only the registry.
 *
 * To add an enrichment type: add a row to ENRICHMENT_TYPES. By default it applies to every target in TARGETS.
 * If the API does not list the type on every target, add a `targets` list of target type names.
 *
 * To add a target: add a row to TARGETS. Every enrichment type without a `targets` list gets an entry for it,
 * so first check with `sf org list metadata-types` (describeMetadata) that each of those types exists on the new
 * target. If one does not, add the target to the `targets` lists instead.
 *
 * Take every `dir` from describeMetadata, not from a naming pattern: the letter case of target folders varies
 * (`sharingSets`, but `permissionsets`).
 */
export type EnrichmentTypeRow = {
  /** Name after the target, e.g. `PilotAIGeneratedDescriptionEnrichment` */
  name: string;
  suffix: string;
  /** Last segment of the API directory, e.g. `aiGeneratedDescriptions` */
  dir: string;
  /** Limit the type to these target types. Leave out for every target in the targets table. */
  targets?: string[];
};

export type EnrichmentTargetRow = {
  /** Registered type name of the target, e.g. `CustomObject` */
  type: string;
  /** API directory of the target type, e.g. `objects` */
  dir: string;
};

export const ENRICHMENT_TYPES: EnrichmentTypeRow[] = [
  { name: 'PilotAIGeneratedDescriptionEnrichment', suffix: 'aigenerateddescription', dir: 'aiGeneratedDescriptions' },
];

export const ENRICHMENT_TARGETS: EnrichmentTargetRow[] = [{ type: 'CustomObject', dir: 'objects' }];

/** One registry entry per (enrichment type, target) pair */
export const generateEnrichmentTypes = (
  enrichmentTypes: EnrichmentTypeRow[] = ENRICHMENT_TYPES,
  targets: EnrichmentTargetRow[] = ENRICHMENT_TARGETS
): MetadataType[] =>
  enrichmentTypes.flatMap((e) =>
    targets
      .filter((t) => !e.targets || e.targets.includes(t.type))
      .map((t) => ({
        id: `${t.type}.${e.name}`.toLowerCase(),
        name: `${t.type}.${e.name}`,
        suffix: e.suffix,
        directoryName: `${t.dir}/enrichments/${e.dir}`,
        inFolder: false,
        enrichment: { targetType: t.type, targetDirectory: t.dir, directory: e.dir },
      }))
  );

/**
 * Add the generated enrichment types to a registry.
 *
 * They go in `types` only. All enrichment types share a suffix and the `suffixes` map holds one type per suffix, so
 * the suffix is deliberately not mapped: the resolver picks the type from the target directory, using the
 * `enrichment` property.
 */
export const withEnrichmentTypes = (
  base: MetadataRegistry,
  enrichmentTypes: EnrichmentTypeRow[] = ENRICHMENT_TYPES,
  targets: EnrichmentTargetRow[] = ENRICHMENT_TARGETS
): MetadataRegistry => ({
  ...base,
  types: {
    ...base.types,
    ...Object.fromEntries(generateEnrichmentTypes(enrichmentTypes, targets).map((t) => [t.id, t])),
  },
});
