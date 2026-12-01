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
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { Readable } from 'node:stream';
import { Logger } from '@salesforce/core/logger';
import { Messages } from '@salesforce/core/messages';
import { SfError } from '@salesforce/core/sfError';
import { DEFAULT_PACKAGE_ROOT_SFDX } from '../../common/constants';
import { SourcePath } from '../../common/types';
import {
  getD360Location,
  getD360RelativePath,
  METADATA_SIDECAR_SUFFIX,
  parseDataspaceQualifiedName,
} from '../../resolve/adapters/d360SourceAdapter';
import { ManifestResolver } from '../../resolve/manifestResolver';
import { MetadataComponent } from '../../resolve/types';
import { TreeContainer } from '../../resolve/treeContainers';
import { RegistryAccess } from '../../registry/registryAccess';
import { getReplacementStreamForReadable } from '../replacements';
import { WriteInfo } from '../types';
import { SourceComponent } from '../../resolve/sourceComponent';
import { BaseMetadataTransformer } from './baseMetadataTransformer';

Messages.importMessagesDirectory(__dirname);
const messages = Messages.loadMessages('@salesforce/source-deploy-retrieve', 'sdr');

/**
 * Transformer for any Data Cloud dataspace-scoped type. It is type-agnostic — it operates purely on
 * the `d360/dataspace/<dataspace>/<typeDir>/` path shape and the sidecar convention, so it applies
 * unchanged to every dataspace-scoped type; onboarding a new one is a registry change, not a code change.
 *
 * Each component is a PAIR of generic `.json` files nested under a
 * `d360/dataspace/<dataspace>/<typeDir>/` wrapper: the payload `<name>.json` (the component's
 * content) and a `<name>.meta.json` sidecar (`{ componentType, componentName, dataspaceName,
 * deploysWith, dependsOn }`). The stock `calculateRelativePath` would collapse the path to
 * `<typeDir>/<name>.json` (dropping the `d360/dataspace/<ds>/` prefix), so this transformer instead
 * preserves the whole path from `d360` down and co-writes the sidecar. The layout is identical in
 * both directions:
 *
 * - source format:   `main/default/d360/dataspace/<ds>/<typeDir>/<name>.json` (+ `.meta.json`)
 * - metadata format: `d360/dataspace/<ds>/<typeDir>/<name>.json` (+ `.meta.json`)
 */
export class D360MetadataTransformer extends BaseMetadataTransformer {
  // eslint-disable-next-line @typescript-eslint/require-await, class-methods-use-this
  public async toMetadataFormat(component: SourceComponent): Promise<WriteInfo[]> {
    // The org rejects a payload deployed without its sidecar, so stop here with a clearer message.
    const sidecar = component.content?.replace(/\.json$/, METADATA_SIDECAR_SUFFIX);
    if (sidecar && !component.tree.exists(sidecar)) {
      throw new SfError(
        messages.getMessage('error_d360_missing_sidecar', [component.content, component.type.name, sidecar]),
        'ExpectedSourceFilesError'
      );
    }
    return getWriteInfos(component, 'metadata');
  }

  public async toSourceFormat({
    component,
    mergeWith,
  }: {
    component: SourceComponent;
    mergeWith?: SourceComponent;
  }): Promise<WriteInfo[]> {
    const infos = getWriteInfos(component, 'source', mergeWith);
    const { defaultDirectory } = this;
    const scope = await getRequestedScope(component, this.registry);
    const sidecars = new Map(
      getSidecars(component).map((sidecar) => [getSourceDestination(sidecar, component, mergeWith), sidecar])
    );
    return Promise.all(
      infos.map(async (info) => {
        const sidecar = sidecars.get(info.output);
        // A relative output is written under the default directory, an absolute one where it points.
        const localPath = isAbsolute(info.output)
          ? info.output
          : defaultDirectory
          ? join(defaultDirectory, info.output)
          : undefined;
        return sidecar && localPath
          ? mergeWithLocalSidecar((await component.tree.readFile(sidecar)).toString('utf8'), info, localPath, scope)
          : info;
      })
    );
  }
}

/** The `<name>.meta.json` sidecar of each payload file the component has one for. */
const getSidecars = (component: SourceComponent): SourcePath[] =>
  component
    .walkContent()
    .map((path) => path.replace(/\.json$/, METADATA_SIDECAR_SUFFIX))
    .filter((sidecar) => sidecar.endsWith(METADATA_SIDECAR_SUFFIX) && component.tree.exists(sidecar));

const getWriteInfos = (
  component: SourceComponent,
  targetFormat: 'source' | 'metadata',
  mergeWith?: SourceComponent
): WriteInfo[] =>
  // walkContent() yields only the payload file(s), so their sidecars are added to write both halves of each pair.
  [...component.walkContent(), ...getSidecars(component)].map((path) => ({
    source: getReplacementStreamForReadable(component, path),
    output:
      targetFormat === 'source'
        ? getSourceDestination(path, component, mergeWith)
        : getD360Destination(path, targetFormat, component),
  }));

/**
 * Where a retrieved file goes in the project. A component already in the project is written over its
 * own files, wherever they are; a new one goes under the default directory.
 */
const getSourceDestination = (
  path: SourcePath,
  component: SourceComponent,
  mergeWith?: SourceComponent
): SourcePath => {
  if (!mergeWith?.content) {
    return getD360Destination(path, 'source', component);
  }
  return path.endsWith(METADATA_SIDECAR_SUFFIX)
    ? mergeWith.content.replace(/\.json$/, METADATA_SIDECAR_SUFFIX)
    : mergeWith.content;
};

/** The `package.xml` an org returns next to the retrieved files. It lists what the retrieve asked for. */
const RETRIEVE_MANIFEST = 'package.xml';

/** What a retrieve asked for of one component. */
type RequestedScope = {
  /** Asked for by its bare name, so the retrieved sidecar holds every peer the component has. */
  bareName: boolean;
  /** Asked for as `<dataspace>.<name>`, so the retrieved sidecar holds every peer in these dataspaces. */
  dataspaces: string[];
};

/** A retrieve's manifest is read once, however many components it returned. */
const requestedMembersByTree = new WeakMap<TreeContainer, Map<SourcePath, Promise<MetadataComponent[]>>>();

const readRequestedMembers = (
  tree: TreeContainer,
  manifestPath: SourcePath,
  registry: RegistryAccess
): Promise<MetadataComponent[]> => {
  const byPath = requestedMembersByTree.get(tree) ?? new Map<SourcePath, Promise<MetadataComponent[]>>();
  requestedMembersByTree.set(tree, byPath);
  const cached = byPath.get(manifestPath);
  if (cached) {
    return cached;
  }
  const members = new ManifestResolver(tree, registry)
    .resolve(manifestPath)
    .then(({ components }) => components)
    .catch((error: Error) => {
      Logger.childFromRoot('D360MetadataTransformer').debug(
        `Can't read ${manifestPath}, so D360 sidecars are merged by their peers only: ${error.message}`
      );
      return [];
    });
  byPath.set(manifestPath, members);
  return members;
};

/**
 * Read from the manifest next to the retrieved `d360` folder. With no manifest, or when the
 * component wasn't asked for itself (it came back as a peer), nothing is known about the request.
 */
const getRequestedScope = async (component: SourceComponent, registry: RegistryAccess): Promise<RequestedScope> => {
  const root = component.content ? getD360Location(component.content, component.type.directoryName)?.root : undefined;
  const manifestPath = root ? join(dirname(root), RETRIEVE_MANIFEST) : undefined;
  if (!manifestPath || !component.tree.exists(manifestPath)) {
    return { bareName: false, dataspaces: [] };
  }
  const names = (await readRequestedMembers(component.tree, manifestPath, registry))
    .filter((member) => member.type.name === component.type.name)
    .map((member) => member.fullName);
  return {
    bareName: names.includes(component.fullName),
    dataspaces: names
      .map(parseDataspaceQualifiedName)
      .filter((parsed) => parsed?.name === component.fullName)
      .map((parsed) => parsed!.dataspace),
  };
};

/**
 * Merge a retrieved sidecar into the one already in the project, if any. The retrieved sidecar is
 * written unchanged when there is no local one, when the component was asked for by its bare name,
 * or when nothing in the local one needs keeping.
 */
const mergeWithLocalSidecar = async (
  retrieved: string,
  info: WriteInfo,
  localPath: string,
  scope: RequestedScope
): Promise<WriteInfo> => {
  if (scope.bareName) {
    return info;
  }
  let local: string;
  try {
    local = await readFile(localPath, 'utf8');
  } catch {
    return info;
  }
  const merged = mergeSidecars(local, retrieved, scope.dataspaces);
  return merged === retrieved ? info : { output: info.output, source: Readable.from(merged) };
};

type SidecarRef = { componentType?: string; name?: string; dataspaceName?: string };
type Sidecar = { dataspaceName?: string; deploysWith?: SidecarRef[] };

/**
 * A component outside any dataspace (e.g. a Data Lake Object) has one sidecar on disk but can be
 * retrieved once per dataspace, and each retrieve only reports the peers of the dataspace it was run
 * for. Rather than letting the latest retrieve overwrite the others, keep the existing peers of every
 * dataspace the new retrieve didn't cover and take the rest from the new sidecar.
 *
 * A dataspace is covered when the new sidecar has a peer in it, or when the retrieve asked for it in
 * `requestedDataspaces`. The second catches a dataspace with no peers left in the org, whose old
 * peers must go.
 */
export const mergeSidecars = (
  existingJson: string,
  incomingJson: string,
  requestedDataspaces: string[] = []
): string => {
  let existing: Sidecar;
  let incoming: Sidecar;
  try {
    existing = JSON.parse(existingJson) as Sidecar;
    incoming = JSON.parse(incomingJson) as Sidecar;
  } catch {
    return incomingJson;
  }
  const incomingPeers = incoming.deploysWith ?? [];
  const covered = new Set(
    [incoming.dataspaceName, ...requestedDataspaces, ...incomingPeers.map((ref) => ref.dataspaceName)].filter(Boolean)
  );
  const keyOf = (ref: SidecarRef): string => `${ref.componentType ?? ''}|${ref.dataspaceName ?? ''}|${ref.name ?? ''}`;
  const incomingKeys = new Set(incomingPeers.map(keyOf));
  const kept = (existing.deploysWith ?? []).filter(
    (ref) => ref.dataspaceName && !covered.has(ref.dataspaceName) && !incomingKeys.has(keyOf(ref))
  );
  if (!kept.length) {
    return incomingJson;
  }
  return `${JSON.stringify({ ...incoming, deploysWith: [...kept, ...incomingPeers] }, null, 2)}\n`;
};

/**
 * Build the destination path preserving the `d360/dataspace/<ds>/<typeDir>/<name>.json` structure.
 * Source format is rooted under `main/default`; metadata format keeps it at the package root.
 */
const getD360Destination = (
  source: SourcePath,
  targetFormat: 'source' | 'metadata',
  component: SourceComponent
): SourcePath => {
  const base = targetFormat === 'source' ? DEFAULT_PACKAGE_ROOT_SFDX : '';
  // The adapter only resolves files under a `d360` folder, so this is a guard, not an expected path.
  const relative = getD360RelativePath(source, component.type.directoryName);
  if (!relative) {
    throw new SfError(
      messages.getMessage('error_d360_outside_root', [
        source,
        component.type.name,
        component.type.directoryName,
        component.type.directoryName,
      ]),
      'ExpectedSourceFilesError'
    );
  }
  return join(base, relative);
};
