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
import { MockTestOrgData, TestContext } from '@salesforce/core/testSetup';
import { expect } from 'chai';
import { Lifecycle } from '@salesforce/core';
import { ComponentSet } from '../../src';
import { matchingContentFile } from '../mock';
import { COMPONENT } from '../mock/type-constants/apexClassConstant';
import { stubMetadataDeploy, stubMetadataRetrieve } from '../mock/client/transferOperations';

/**
 * Contract tests for the Lifecycle events and telemetry that SDR emits.
 *
 * Plugins, the vscode extensions, and telemetry dashboards/queries subscribe to these by name and read
 * specific payload keys.  A refactor (new transport, new logging/pubsub, new zip library) may change HOW these are
 * emitted, but should not silently change WHICH events fire, their ORDER, or their PAYLOAD KEYS.
 * If one of these tests fails, the change is user/telemetry visible: change it deliberately, and update consumers.
 *
 * Payloads are recorded as `{ key: typeof value }` so they're stable across runs (ids, dates, sizes vary).
 */

type Recorded = { event: string; shape: Record<string, string> };

const typeOf = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const shapeOf = (payload: unknown): Record<string, string> =>
  payload && typeof payload === 'object'
    ? Object.fromEntries(
        Object.entries(payload as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, typeOf(v)])
      )
    : { '(payload)': typeOf(payload) };

const SDR_EVENTS = [
  'scopedPreDeploy',
  'apiVersionDeploy',
  'deployZipData',
  'scopedPostDeploy',
  'scopedPreRetrieve',
  'apiVersionRetrieve',
  'scopedPostRetrieve',
  'replacement',
  'transportStage',
  'telemetry',
];

describe('Lifecycle event + telemetry contract', () => {
  const $$ = new TestContext();
  const testOrg = new MockTestOrgData();
  let recorded: Recorded[];

  beforeEach(async () => {
    await $$.stubAuths(testOrg);
    recorded = [];
    const lifecycle = Lifecycle.getInstance();
    for (const event of SDR_EVENTS) {
      lifecycle.on(event, (payload: unknown) => {
        recorded.push({ event, shape: shapeOf(payload) });
        return Promise.resolve();
      });
    }
  });

  afterEach(() => {
    const lifecycle = Lifecycle.getInstance();
    for (const event of SDR_EVENTS) lifecycle.removeAllListeners(event);
  });

  /** telemetry is emitted with `void` (fire and forget), so give those microtasks a chance to land */
  const flush = async (): Promise<void> => {
    await new Promise((resolve) => setImmediate(resolve));
  };

  const names = (): string[] => recorded.map((r) => r.event);
  const first = (event: string): Recorded | undefined => recorded.find((r) => r.event === event);

  describe('deploy (source format)', () => {
    it('emits events in order, with stable payload keys', async () => {
      const components = new ComponentSet([matchingContentFile.COMPONENT]);
      const { operation } = await stubMetadataDeploy($$, testOrg, { components });
      await operation.start();
      await operation.pollStatus();
      await flush();

      expect(names().filter((n) => n !== 'telemetry')).to.deep.equal([
        'scopedPreDeploy',
        'apiVersionDeploy',
        'deployZipData',
        'scopedPostDeploy',
      ]);

      // listeners get these payloads: plugins read componentSet/orgId, deployResult/orgId
      expect(first('scopedPreDeploy')?.shape).to.deep.equal({ componentSet: 'object', orgId: 'string' });
      expect(first('apiVersionDeploy')?.shape).to.deep.equal({
        apiVersion: 'string',
        manifestVersion: 'string',
        webService: 'string',
      });
      expect(first('deployZipData')?.shape).to.have.all.keys('zipSize', 'zipFileCount');
      expect(first('scopedPostDeploy')?.shape).to.deep.equal({ deployResult: 'object', orgId: 'string' });
    });

    it('emits the metadata_api_deploy_result telemetry event with the documented customDimensions', async () => {
      const components = new ComponentSet([matchingContentFile.COMPONENT]);
      const { operation } = await stubMetadataDeploy($$, testOrg, { components });
      await operation.start();
      await operation.pollStatus();
      await flush();

      const telemetry = recorded.filter((r) => r.event === 'telemetry');
      const deployResult = telemetry.find((t) => 'eventName' in t.shape && 'metadataTypesDeployed' in t.shape);
      expect(deployResult, 'metadata_api_deploy_result telemetry').to.exist;
      // Telemetry queries/dashboards (AppEvents customDimensions) depend on these exact keys.
      expect(Object.keys(deployResult!.shape).sort()).to.deep.equal([
        'apiVersion',
        'checkOnly',
        'completedDate',
        'createdDate',
        'done',
        'eventName',
        'filesWithReplacementsQuantity',
        'ignoreWarnings',
        'isRestDeploy',
        'library',
        'metadataTypesDeployed',
        'numberComponentErrors',
        'numberComponentsDeployed',
        'numberComponentsTotal',
        'numberTestErrors',
        'numberTestsCompleted',
        'numberTestsTotal',
        'rollbackOnError',
        'runTestsEnabled',
        'sourceApiVersion',
        'startDate',
        'status',
        'testsTotalTime',
        'zipFileCount',
        'zipSize',
      ]);
      // always-present keys that must keep their type
      expect(deployResult!.shape).to.include({
        eventName: 'string',
        library: 'string',
        isRestDeploy: 'boolean',
        metadataTypesDeployed: 'string',
        zipSize: 'number',
        zipFileCount: 'number',
        filesWithReplacementsQuantity: 'number',
      });
    });

    it('emits the telemetry eventName and library values consumers filter on', async () => {
      const components = new ComponentSet([matchingContentFile.COMPONENT]);
      const { operation } = await stubMetadataDeploy($$, testOrg, { components });
      const seen: Array<Record<string, unknown>> = [];
      Lifecycle.getInstance().on('telemetry', (p: unknown) => {
        seen.push(p as Record<string, unknown>);
        return Promise.resolve();
      });
      await operation.start();
      await operation.pollStatus();
      await flush();

      const deploy = seen.find((t) => t.eventName === 'metadata_api_deploy_result');
      expect(deploy?.library).to.equal('SDR');
    });
  });

  describe('retrieve (source format)', () => {
    it('emits events in order, with stable payload keys', async () => {
      const toRetrieve = new ComponentSet([COMPONENT]);
      const { operation } = await stubMetadataRetrieve($$, testOrg, { toRetrieve, merge: true, successes: toRetrieve });
      await operation.start();
      await operation.pollStatus();
      await flush();

      expect(names().filter((n) => n !== 'telemetry')).to.deep.equal([
        'scopedPreRetrieve',
        'apiVersionRetrieve',
        'scopedPostRetrieve',
      ]);
      expect(first('scopedPreRetrieve')?.shape).to.deep.equal({ componentSet: 'object', orgId: 'string' });
      expect(first('apiVersionRetrieve')?.shape).to.deep.equal({ apiVersion: 'string', manifestVersion: 'string' });
      expect(first('scopedPostRetrieve')?.shape).to.deep.equal({ retrieveResult: 'object', orgId: 'string' });
    });
  });

  describe('metadata-format deploys/retrieves', () => {
    it('does NOT emit the scoped pre/post hooks (those are source-format only)', async () => {
      const { operation } = await stubMetadataDeploy($$, testOrg, { components: undefined });
      // an mdapi (zipPath/mdapiPath) deploy has no ComponentSet, so scopedPreDeploy must not fire
      await operation.start().catch(() => undefined);
      await flush();
      expect(names()).to.not.include('scopedPreDeploy');
    });
  });
});
