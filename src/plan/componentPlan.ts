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

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Connection } from '@salesforce/core';
import { ComponentSet } from '../collections/componentSet';
import { SourceComponent } from '../resolve/sourceComponent';
import { RegistryAccess } from '../registry/registryAccess';
import * as planSupportedTypes from '../registry/planSupportedTypes.json';

/** What deploying a component would do to the org. */
export type PlanOperation = 'create' | 'modify' | 'unchanged' | 'skipped';

export type PlannedComponent = {
  type: string;
  fullName: string;
  operation: PlanOperation;
  /** Repo file whose content was fingerprinted (the component `.json`, never the `.meta.json`). */
  filePath?: string;
  localFingerprint?: string;
  orgFingerprint?: string;
  /** Name the org copy was retrieved by, e.g. `default.myDlo__dll`. */
  retrievedAs?: string;
  /** Problem the org reported for this component's retrieve (it reports a missing component this way too). */
  orgMessage?: string;
};

export type ComponentPlan = {
  components: PlannedComponent[];
  /** The components to deploy: created and modified only. Write it with `getPackageXml()`. */
  manifest: ComponentSet;
};

export type PlanComponentsOptions = {
  /** Local components to plan, usually built from the project or the changed files. */
  componentSet: ComponentSet;
  usernameOrConnection: string | Connection;
  apiVersion?: string;
  registry?: RegistryAccess;
};

/** Types `planComponents` compares; anything else is reported as skipped. */
export const getPlanSupportedTypes = (): string[] => [...planSupportedTypes.types];

const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, canonicalize((value as Record<string, unknown>)[key])])
    );
  }
  return value;
};

/**
 * sha256 of a JSON document with its keys sorted, so key order and whitespace don't change it.
 * Content that isn't JSON is hashed as-is.
 */
export const fingerprintJson = (content: string | Buffer): string => {
  const text = content.toString();
  let normalized: string;
  try {
    normalized = JSON.stringify(canonicalize(JSON.parse(text)));
  } catch {
    normalized = text;
  }
  return createHash('sha256').update(normalized).digest('hex');
};

const keyOf = (component: { type: { name: string }; fullName: string }): string =>
  `${component.type.name}:${component.fullName}`;

const fingerprintOf = (component: SourceComponent): string | undefined =>
  component.content ? fingerprintJson(component.tree.readFileSync(component.content)) : undefined;

/**
 * Compare local components with the org's copies of them. A component the org doesn't have is a create;
 * one whose `.json` fingerprint differs is a modify. Only the `.json` is compared, not the `.meta.json`.
 */
export const comparePlan = (
  local: SourceComponent[],
  org: SourceComponent[],
  registry: RegistryAccess = new RegistryAccess(),
  details: Map<string, Pick<PlannedComponent, 'retrievedAs' | 'orgMessage'>> = new Map()
): ComponentPlan => {
  const supported = new Set(getPlanSupportedTypes());
  const orgByKey = new Map(org.map((component) => [keyOf(component), component]));
  const manifest = new ComponentSet(undefined, registry);
  const components = local.map((component): PlannedComponent => {
    const base = { type: component.type.name, fullName: component.fullName, filePath: component.content };
    if (!supported.has(component.type.name)) {
      return { ...base, operation: 'skipped' };
    }
    const localFingerprint = fingerprintOf(component);
    const orgComponent = orgByKey.get(keyOf(component));
    const orgFingerprint = orgComponent ? fingerprintOf(orgComponent) : undefined;
    const operation: PlanOperation = !orgComponent
      ? 'create'
      : orgFingerprint === localFingerprint
      ? 'unchanged'
      : 'modify';
    if (operation === 'create' || operation === 'modify') {
      manifest.add(component);
    }
    return { ...base, operation, localFingerprint, orgFingerprint, ...details.get(keyOf(component)) };
  });
  return { components, manifest };
};

/**
 * The dataspace a component outside any dataspace is retrieved through: the first
 * `d360/dataspace/<dataspace>/dataspaceMembers/<name>.json` next to it in the repo, else `default`.
 */
const dataspaceOf = (component: SourceComponent): string => {
  if (!component.content) {
    return 'default';
  }
  const dataspaceRoot = join(dirname(dirname(component.content)), 'dataspace');
  const file = basename(component.content);
  const dataspaces = component.tree.exists(dataspaceRoot) ? component.tree.readDirectory(dataspaceRoot) : [];
  return (
    dataspaces.find((ds) => component.tree.exists(join(dataspaceRoot, ds, 'dataspaceMembers', file))) ?? 'default'
  );
};

/**
 * Plan a deploy: retrieve the supported components from the org into a temp directory, then compare
 * them with the local ones (see `comparePlan`). The manifest holds only created and modified components;
 * the deploy adds their related components itself.
 */
export const planComponents = async (options: PlanComponentsOptions): Promise<ComponentPlan> => {
  const registry = options.registry ?? new RegistryAccess();
  const supported = new Set(getPlanSupportedTypes());
  const local = options.componentSet.getSourceComponents().toArray();
  // The org retrieves a component outside any dataspace only by `<dataspace>.<name>`.
  const details = new Map<string, Pick<PlannedComponent, 'retrievedAs' | 'orgMessage'>>();
  const toRetrieve = new ComponentSet(undefined, registry);
  for (const component of local.filter((c) => supported.has(c.type.name))) {
    const retrievedAs = component.fullName.includes('.')
      ? component.fullName
      : `${dataspaceOf(component)}.${component.fullName}`;
    details.set(keyOf(component), { retrievedAs });
    toRetrieve.add({ type: component.type, fullName: retrievedAs });
  }

  if (toRetrieve.size === 0) {
    return comparePlan(local, [], registry);
  }
  // The retrieved files are read while comparing, so compare before the temp directory is removed.
  const output = mkdtempSync(join(tmpdir(), 'sdr-plan-'));
  try {
    if (options.apiVersion) {
      toRetrieve.apiVersion = options.apiVersion;
      toRetrieve.sourceApiVersion = options.apiVersion;
    }
    const retrieve = await toRetrieve.retrieve({
      usernameOrConnection: options.usernameOrConnection,
      output,
      merge: false,
    });
    const result = await retrieve.pollStatus();
    for (const response of result.getFileResponses()) {
      if (response.state === 'Failed') {
        const name = response.fullName.includes('.') ? response.fullName.slice(response.fullName.indexOf('.') + 1) : response.fullName;
        const key = `${response.type}:${name}`;
        const entry = details.get(key);
        if (entry) {
          entry.orgMessage = 'error' in response ? response.error : undefined;
        }
      }
    }
    const org = existsSync(output)
      ? ComponentSet.fromSource({ fsPaths: [output], registry }).getSourceComponents().toArray()
      : [];
    return comparePlan(local, org, registry, details);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
};
