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
import { Readable } from 'node:stream';
import { Lifecycle } from '@salesforce/core/lifecycle';
import { Logger } from '@salesforce/core/logger';
import { Messages } from '@salesforce/core/messages';
import { SfError } from '@salesforce/core/sfError';
import { RegistryAccess } from '../registry/registryAccess';
import { MetadataType } from '../registry/types';
import { MetadataResolver } from '../resolve/metadataResolver';
import { SourceComponent } from '../resolve/sourceComponent';
import { TreeContainer } from '../resolve/treeContainers';
import { MetadataComponent } from '../resolve/types';
import { SourcePath } from '../common/types';
import {
  getD360ContentPath,
  getD360Dataspaces,
  getD360Location,
  METADATA_SIDECAR_SUFFIX,
  parseDataspaceQualifiedName,
} from '../resolve/adapters/d360SourceAdapter';
import { ComponentSet } from './componentSet';

Messages.importMessagesDirectory(__dirname);
const messages = Messages.loadMessages('@salesforce/source-deploy-retrieve', 'sdr');

/**
 * Every Data Cloud component is stored as a PAIR of files: a payload `<name>.json` carrying the
 * component's definition, and a `<name>.meta.json` sidecar carrying
 * `{ componentType, componentName, dataspaceName, requires, deploysWith, dependsOn }`. This module is
 * type-agnostic — it works off the sidecar convention alone, so it covers every Data Cloud type
 * without per-type logic.
 *
 * The sidecar declares TWO distinct relationships, and they mean different things.
 * `deploysWith` is the list of components that travel together with this one as a single deployable
 * unit — the deploy closure that {@link expandD360ComponentSet} walks. `dependsOn` is informational
 * metadata about what this component references and is NOT used to build the closure.
 *
 * Each `deploysWith` entry names its target as `{ componentType, name, dataspaceName? }`, where
 * `dataspaceName` is present only for a target inside a dataspace. Resolution matches it against the
 * target's own sidecar, which every type carries regardless of how its payload is shaped. Some types
 * (e.g. Data Lake Objects) live outside any dataspace, under `d360/<typeDir>/`, and are named without one.
 *
 * A component outside any dataspace can still be requested for one dataspace as `<dataspace>.<name>`,
 * the same name retrieve accepts. Its closure is then limited to that dataspace.
 */

/** The adapter strategy id shared by every Data Cloud type. */
const D360_ADAPTER = 'd360';

/** A `deploysWith` entry. `dataspaceName` is absent when the target is outside every dataspace. */
type ComponentRef = { componentType?: string; name?: string; dataspaceName?: string };

/** One `dependsOn` entry. */
type DependencyRef = { componentType?: string; componentApiName?: string };

type ComponentSidecar = {
  componentType?: string;
  componentName?: string;
  dataspaceName?: string;
  /** Components that deploy together with this one as one unit — drives the deploy closure. */
  deploysWith?: ComponentRef[];
  /** Informational: what this component references (e.g. source DMOs). Not used for the closure. */
  dependsOn?: { derived?: DependencyRef[]; inbound?: DependencyRef[] };
};

const isD360Type = (type: MetadataType): boolean => type.strategies?.adapter === D360_ADAPTER;

const isD360 = (component: MetadataComponent): boolean => isD360Type(component.type);

/** A requested name with no local source behind it, e.g. one that still has to be resolved. */
const isNameOnly = (component: MetadataComponent): boolean => !(component instanceof SourceComponent);

/**
 * Reads a JSON file next to a component. A missing file reads as undefined. A file that isn't valid JSON
 * stops the deploy, since the components the sidecar names can't be known and would be left out.
 */
const readJson = <T>(component: SourceComponent, path: string | undefined): T | undefined => {
  if (!path || !component.tree.exists(path)) {
    return undefined;
  }
  try {
    return JSON.parse(component.tree.readFileSync(path).toString()) as T;
  } catch {
    throw new SfError(
      messages.getMessage('error_d360_invalid_sidecar', [`${component.type.name}:${component.fullName}`, path]),
      'D360SidecarError'
    );
  }
};

/** The `<name>.meta.json` sidecar sitting next to the payload content file. */
const getSidecarPath = (component: SourceComponent): string | undefined =>
  component.content?.replace(/\.json$/, METADATA_SIDECAR_SUFFIX);

const readSidecar = (component: SourceComponent): ComponentSidecar | undefined =>
  readJson<ComponentSidecar>(component, getSidecarPath(component));

/** Identifies a component across sets; the same component resolved into two sets is two objects. */
const memberKey = (component: MetadataComponent): string => `${component.type.name}|${component.fullName}`;

/**
 * The dataspaces a component outside any dataspace was requested for. A request of
 * `DataLakeObject:default.myDlo__dll` for the local `myDlo__dll` yields `default`.
 */
const getRequestedDataspaces = (requested: ComponentSet, component: SourceComponent): string[] =>
  [...requested]
    .filter((member) => isNameOnly(member) && member.type.name === component.type.name)
    .map((member) => parseDataspaceQualifiedName(member.fullName))
    .filter((parsed) => parsed?.name === component.fullName)
    .map((parsed) => parsed!.dataspace);

/**
 * Resolve `<dataspace>.<name>` requests for components stored outside any dataspace.
 *
 * Retrieve accepts such a name because the org resolves it. Locally the component is stored once,
 * under its bare `<name>`, so the requested name matches no source. This adds the local component for
 * each such request, without a manifest entry of its own, so the manifest keeps the requested name.
 *
 * @param componentSet The set being built; it already holds the requested names.
 * @param fsPaths Package directories to resolve from.
 * @param registry RegistryAccess used to resolve the components.
 */
export const resolveDataspaceQualifiedComponents = (
  componentSet: ComponentSet,
  fsPaths: string[],
  registry: RegistryAccess
): void => {
  const include = new ComponentSet(undefined, registry);
  for (const member of componentSet) {
    const parsed = isD360(member) && isNameOnly(member) ? parseDataspaceQualifiedName(member.fullName) : undefined;
    if (parsed && componentSet.getSourceComponents(member).toArray().length === 0) {
      include.add({ type: member.type, fullName: parsed.name });
    }
  }
  if (include.size === 0) {
    return;
  }
  for (const component of ComponentSet.fromSource({ fsPaths, include, registry }).getSourceComponents()) {
    // Requested by its bare name too: it is already in the set, with the manifest entry that name needs.
    if (!componentSet.has(component)) {
      componentSet.addWithoutManifestEntry(component);
    }
  }
};

/** Serves one file from memory and reads everything else from the tree it wraps. */
class OverlayTreeContainer extends TreeContainer {
  public constructor(
    private readonly base: TreeContainer,
    private readonly path: string,
    private readonly data: Buffer
  ) {
    super();
  }

  public exists(fsPath: SourcePath): boolean {
    return fsPath === this.path || this.base.exists(fsPath);
  }

  public isDirectory(fsPath: SourcePath): boolean {
    return fsPath !== this.path && this.base.isDirectory(fsPath);
  }

  public readDirectory(fsPath: SourcePath): string[] {
    return this.base.readDirectory(fsPath);
  }

  public readFile(fsPath: SourcePath): Promise<Buffer> {
    return fsPath === this.path ? Promise.resolve(this.data) : this.base.readFile(fsPath);
  }

  public readFileSync(fsPath: SourcePath): Buffer {
    return fsPath === this.path ? this.data : this.base.readFileSync(fsPath);
  }

  public stream(fsPath: SourcePath): Readable {
    return fsPath === this.path ? Readable.from([this.data]) : this.base.stream(fsPath);
  }
}

/**
 * A component outside every dataspace keeps one sidecar for all the dataspaces it was retrieved from,
 * and its `deploysWith` mixes their peers. Deploying it for some of them sends a copy of the sidecar
 * listing only the peers in those dataspaces or outside every dataspace, so the org isn't asked for
 * peers the deploy doesn't include. The local file is left as is.
 */
const withSidecarFor = (
  component: SourceComponent,
  dataspaces: Set<string | undefined> | undefined
): SourceComponent => {
  // Not walked, or walked outside any dataspace too, so every peer is part of the deploy.
  if (!dataspaces || dataspaces.has(undefined)) {
    return component;
  }
  const path = getSidecarPath(component);
  const sidecar = readSidecar(component);
  if (!path || sidecar?.dataspaceName || !Array.isArray(sidecar?.deploysWith)) {
    return component;
  }
  const deploysWith = sidecar.deploysWith.filter((ref) => !ref.dataspaceName || dataspaces.has(ref.dataspaceName));
  if (deploysWith.length === sidecar.deploysWith.length) {
    return component;
  }
  const data = Buffer.from(`${JSON.stringify({ ...sidecar, deploysWith }, null, 2)}\n`);
  const { name, type, xml, parent, content, parentType } = component;
  const copy = new SourceComponent(
    { name, type, xml, parent, content, parentType },
    new OverlayTreeContainer(component.tree, path, data)
  );
  copy.replacements = component.replacements;
  return copy;
};

/** The dataspace a Data Cloud component is stored in, from its path. Undefined outside every dataspace. */
const getDataspace = (component: SourceComponent): string | undefined =>
  component.content ? getD360Location(component.content, component.type.directoryName)?.dataspace : undefined;

/** The peers found for a `deploysWith` entry, and the candidate paths `.forceignore` excludes. */
type PeerLookup = { peers: SourceComponent[]; ignored: SourcePath[] };

/**
 * Finds the components a `deploysWith` entry points at, by path. The layout under a `d360` folder is
 * fixed, so an entry's type, name and dataspace give the path of each candidate directly, and only those
 * paths are checked. Peers are looked up in the same `d360` folder as the component that names them.
 *
 * A candidate is a peer when its sidecar names the same type and component as the entry, so a file
 * without a matching sidecar is never pulled in.
 *
 * Returns undefined when the entry doesn't apply to the dataspace being walked. Otherwise returns the
 * peers found, which is empty when the entry names nothing in the `d360` folder, and the candidate paths
 * that `.forceignore` excludes, so a peer left out on purpose is reported as such.
 */
const createPeerFinder = (
  registry: RegistryAccess
): ((from: SourceComponent, ref: ComponentRef, dataspace: string | undefined) => PeerLookup | undefined) => {
  const types = new Map<string, MetadataType | undefined>();
  const getType = (name: string): MetadataType | undefined => {
    if (!types.has(name)) {
      types.set(
        name,
        registry.findType((type) => type.name === name && isD360Type(type))
      );
    }
    return types.get(name);
  };

  const resolved = new Map<SourcePath, SourceComponent | undefined>();
  const ignored = new Set<SourcePath>();
  const resolveAt = (tree: TreeContainer, path: SourcePath): SourceComponent | undefined => {
    if (!resolved.has(path)) {
      const resolver = new MetadataResolver(registry, tree);
      resolved.set(path, tree.exists(path) ? resolver.getComponentsFromPath(path).find(isD360) : undefined);
      if (resolver.forceIgnoredPaths.has(path)) {
        ignored.add(path);
      }
    }
    return resolved.get(path);
  };

  // A reference that names its dataspace matches a peer in that dataspace, and also one outside every
  // dataspace (a bare component serves every dataspace), but is skipped while walking another dataspace.
  // Otherwise, while walking a dataspace, only peers in it or outside every dataspace qualify; with no
  // dataspace to walk, all of them do.
  return (from, ref, dataspace) => {
    const { componentType, name, dataspaceName } = ref;
    if (dataspace && dataspaceName && dataspaceName !== dataspace) {
      return undefined;
    }
    const type = componentType ? getType(componentType) : undefined;
    const location = from.content ? getD360Location(from.content, from.type.directoryName) : undefined;
    if (!type || !name || !location) {
      return { peers: [], ignored: [] };
    }
    const dataspaces = dataspaceName ?? dataspace;
    const paths = [undefined, ...(dataspaces ? [dataspaces] : getD360Dataspaces(from.tree, location.root))].map((ds) =>
      getD360ContentPath(location.root, type, name, ds)
    );
    return {
      peers: paths
        .map((path) => resolveAt(from.tree, path))
        .filter((peer): peer is SourceComponent => {
          const sidecar = peer ? readSidecar(peer) : undefined;
          return sidecar?.componentType === componentType && sidecar?.componentName === name;
        }),
      ignored: paths.filter((path) => ignored.has(path)),
    };
  };
};

/**
 * A `deploysWith` entry the deploy leaves out, keyed so each is reported once, with its warning. Either
 * `.forceignore` excludes the peer, or the entry names nothing next to the component. Peers are only
 * looked up in the component's own `d360` folder, so one in another package directory isn't found either.
 */
const missingPeer = (component: SourceComponent, ref: ComponentRef, ignored: SourcePath[]): [string, string] => {
  const location = component.content ? getD360Location(component.content, component.type.directoryName) : undefined;
  const peer = `${ref.componentType ?? ''}:${[ref.dataspaceName, ref.name].filter(Boolean).join('.')}`;
  const requester = `${component.type.name}:${component.fullName}`;
  return [
    `${requester}|${peer}`,
    ignored.length
      ? messages.getMessage('warning_d360_peer_ignored', [requester, peer, ignored.join(', ')])
      : messages.getMessage('warning_d360_peer_not_found', [
          requester,
          peer,
          location?.root ?? component.content ?? component.fullName,
        ]),
  ];
};

/** The missing peers already reported for a set, since a deploy can expand the same set more than once. */
const reported = new WeakMap<ComponentSet, Set<string>>();

const warnMissingPeers = (set: ComponentSet, missing: Map<string, string>): void => {
  const done = reported.get(set) ?? new Set<string>();
  reported.set(set, done);
  for (const [key, warning] of missing) {
    if (!done.has(key)) {
      done.add(key);
      void Lifecycle.getInstance().emitWarning(warning);
    }
  }
};

/**
 * The D360 components a set marks for delete, as `<type>:<fullName>`. D360 components can't be
 * deleted through the Metadata API, so a deploy that would delete any of them is refused before it is sent.
 */
export const getD360ComponentsToDelete = (set: ComponentSet): string[] =>
  [set.destructiveChangesPre, set.destructiveChangesPost]
    .flatMap((byKey) => [...byKey.values()].flatMap((byPath) => [...byPath.values()]))
    .filter(isD360)
    .map((component) => `${component.type.name}:${component.fullName}`);

/** A component of the closure, and whether it was requested and needs a manifest entry of its own. */
type Member = { component: SourceComponent; inManifest: boolean; requested: boolean };

/** A component a deploy adds to a set, and whether it gets a manifest entry of its own. */
type Addition = { component: SourceComponent; inManifest: boolean };

/** What the walked members add to the set, each with the sidecar for the dataspaces it was walked in. */
const toAdditions = (members: Map<string, Member>, walkedIn: Map<string, Set<string | undefined>>): Addition[] => {
  const peers = [...members.keys()].filter((key) => !members.get(key)?.requested);
  if (peers.length) {
    Logger.childFromRoot('expandD360ComponentSet').debug(`D360 deploy peers: ${peers.join(', ')}`);
  }
  const additions: Addition[] = [];
  for (const [key, { component, inManifest, requested }] of members) {
    const sent = withSidecarFor(component, walkedIn.get(key));
    // A requested component is already in the set; it is only replaced when its sidecar is narrowed.
    if (!requested || sent !== component) {
      additions.push({ component: sent, inManifest });
    }
  }
  return additions;
};

/**
 * What a deploy adds to a set for its D360 components, without changing the set: the peers of the
 * closure, and the requested components whose sidecar is narrowed to the dataspaces they are deployed for.
 */
const getD360Additions = (requested: ComponentSet, registry: RegistryAccess): Addition[] => {
  const findPeers = createPeerFinder(registry);
  const inSet = new Set(requested.getSourceComponents().toArray().map(memberKey));

  // Members are collected first and written once the walk is done, since how a component outside every
  // dataspace is sent depends on all the dataspaces it was walked in.
  const members = new Map<string, Member>();
  const walkedIn = new Map<string, Set<string | undefined>>();
  const worklist: Array<{ component: SourceComponent; dataspace: string | undefined }> = [];
  // A component is walked once per dataspace, since it can be requested for several of them.
  const visit = (component: SourceComponent, dataspace: string | undefined): void => {
    const dataspaces = walkedIn.get(memberKey(component)) ?? new Set<string | undefined>();
    if (!dataspaces.has(dataspace)) {
      walkedIn.set(memberKey(component), dataspaces.add(dataspace));
      worklist.push({ component, dataspace });
    }
  };

  // Seed with the Data Cloud components to deploy.
  for (const component of requested.getSourceComponents()) {
    if (!isD360(component) || component.isMarkedForDelete() || members.has(memberKey(component))) {
      continue;
    }
    const dataspaces = getDataspace(component) ? [] : getRequestedDataspaces(requested, component);
    // Without a manifest entry and not requested for a dataspace, it is a peer an earlier expansion added.
    // Its closure is already in the set, and walking it again could reach dataspaces it wasn't reached in.
    if (!dataspaces.length && requested.isWithoutManifestEntry(component)) {
      continue;
    }
    // Requested as `<dataspace>.<name>`: that name is in the manifest, so walk only those dataspaces.
    members.set(memberKey(component), { component, inManifest: !dataspaces.length, requested: true });
    dataspaces.forEach((dataspace) => visit(component, dataspace));
    if (!dataspaces.length) {
      visit(component, getDataspace(component));
    }
  }

  // A `deploysWith` entry that names nothing in the `d360` folder, reported once the walk is done.
  const missing = new Map<string, string>();

  // Walk deploysWith transitively, pulling in only the referenced Data Cloud components.
  while (worklist.length) {
    const { component, dataspace } = worklist.pop()!;
    for (const ref of readSidecar(component)?.deploysWith ?? []) {
      const lookup = findPeers(component, ref, dataspace);
      if (!lookup) {
        continue;
      }
      const { peers, ignored } = lookup;
      if (!peers.length) {
        missing.set(...missingPeer(component, ref, ignored));
      }
      for (const peer of peers) {
        const key = memberKey(peer);
        // A peer the set already has (to deploy or to delete) keeps what the caller asked for it.
        if (inSet.has(key) && !members.has(key)) {
          continue;
        }
        if (!members.has(key)) {
          // Peers travel as files only. The Metadata API deploys them as part of the requested
          // component, so package.xml lists just what the user asked for, the same as on retrieve.
          members.set(key, { component: peer, inManifest: false, requested: false });
        }
        // A peer outside every dataspace keeps walking in the dataspace it was reached from.
        visit(peer, getDataspace(peer) ?? dataspace);
      }
    }
  }

  warnMissingPeers(requested, missing);
  return toAdditions(members, walkedIn);
};

/**
 * Add the deploy closure of the Data Cloud components in a set to that set.
 *
 * The closure is the transitive closure of the requested components' `deploysWith` peers (resolved via
 * `deploysWith` -> sidecar `componentType` + `componentName`). A peer named with a dataspace is pulled
 * from that dataspace. Otherwise a peer that exists in several dataspaces is pulled from the requester's
 * dataspace. A component outside any dataspace pulls peers from the dataspaces it was requested for, or
 * from all of them when requested by its bare name.
 *
 * The set is changed in place, so everything else about it is kept: other components, components marked
 * for delete, wildcards, and its API versions. Components marked for delete are not walked, and a peer
 * already in the set is left as it is. Expanding a set that was already expanded adds nothing.
 *
 * Peers are found by path, in the same `d360` folder as the component that names them, so the project
 * is not resolved as a whole.
 *
 * @param requested The components to deploy. The closure peers are added to it.
 * @param registry RegistryAccess used to resolve the peers.
 * @returns The same set, with the closure peers added. They are sent as files, without package.xml entries.
 */
export const expandD360ComponentSet = (requested: ComponentSet, registry: RegistryAccess): ComponentSet => {
  for (const { component, inManifest } of getD360Additions(requested, registry)) {
    if (inManifest) {
      requested.add(component);
    } else {
      requested.addWithoutManifestEntry(component);
    }
  }
  return requested;
};

/** Gives a component the name a deploy sends it under, keeping its files. */
const withFullName = (component: SourceComponent, fullName: string): SourceComponent => {
  const { type, xml, parent, content, parentType } = component;
  const renamed = new SourceComponent({ name: fullName, type, xml, parent, content, parentType }, component.tree);
  renamed.replacements = component.replacements;
  return renamed;
};

/**
 * The components a deploy of a set sends, as it sends them. The set isn't changed.
 *
 * - D360 components come with the peers they deploy together with, as {@link expandD360ComponentSet} adds them.
 * - A D360 component requested as `<dataspace>.<name>` is listed under that name, with the local file the
 * deploy sends for it. That file isn't listed again under its bare name, unless the bare name was requested too.
 *
 * Every other member is listed as the set iterates it, so a set without D360 components lists the same.
 *
 * @param set The set to deploy.
 * @param registry RegistryAccess used to resolve the peers.
 * @returns The members of the set, with the additions and names a deploy uses.
 */
export const listComponentsToDeploy = (set: ComponentSet, registry: RegistryAccess): MetadataComponent[] => {
  const additions = getD360Additions(set, registry);
  const replaced = new Map(additions.map((addition) => [memberKey(addition.component), addition]));
  const sent: MetadataComponent[] = [];
  for (const member of set) {
    const addition = replaced.get(memberKey(member));
    sent.push(addition && member instanceof SourceComponent ? addition.component : member);
    replaced.delete(memberKey(member));
  }
  sent.push(...[...replaced.values()].map(({ component }) => component));

  const withoutManifestEntry = new Set(
    additions.filter((addition) => !addition.inManifest).map((addition) => memberKey(addition.component))
  );
  const hasNoManifestEntry = (component: SourceComponent): boolean =>
    withoutManifestEntry.has(memberKey(component)) || set.isWithoutManifestEntry(component);

  // A `<dataspace>.<name>` request is sent as the local file of `<name>`.
  const servingRequest = new Set<string>();
  const named = sent.map((member) => {
    const parsed = isD360(member) && isNameOnly(member) ? parseDataspaceQualifiedName(member.fullName) : undefined;
    const local = parsed
      ? sent.find(
          (candidate): candidate is SourceComponent =>
            candidate instanceof SourceComponent &&
            candidate.type.name === member.type.name &&
            candidate.fullName === parsed.name
        )
      : undefined;
    if (!local) {
      return member;
    }
    if (hasNoManifestEntry(local)) {
      servingRequest.add(memberKey(local));
    }
    return withFullName(local, member.fullName);
  });
  return named.filter((member) => !(member instanceof SourceComponent && servingRequest.has(memberKey(member))));
};
