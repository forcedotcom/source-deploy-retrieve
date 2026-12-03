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
import * as fs from 'node:fs';
import * as path from 'node:path';
import snap from 'mocha-snap';
import { expect } from 'chai';
import { Lifecycle } from '@salesforce/core';
import { createSandbox } from 'sinon';
import { dirsAreIdentical, dirEntsToPaths, fileSnap } from '../../helper/conversions';
import { MetadataConverter } from '../../../../src/convert/metadataConverter';
import { ComponentSet } from '../../../../src/collections/componentSet';
import { ComponentSetBuilder } from '../../../../src/collections/componentSetBuilder';
import { getD360ComponentsToDelete } from '../../../../src/collections/d360Dependencies';
import { RegistryAccess } from '../../../../src/registry/registryAccess';

// we don't want failing tests outputting over each other
/* eslint-disable no-await-in-loop */

/**
 * The D360 files of the d360 project next to an Apex class and a custom object with a field. Every
 * request that names no D360 component must give the same set and the same package as the same
 * project with its d360 folder removed.
 */
describe('D360 components in a project with other metadata', () => {
  const testDir = path.join('test', 'snapshot', 'sampleProjects', 'd360-mixed');
  const sourceDir = path.join(testDir, 'originalSource', 'force-app');
  const snapshotsDir = path.join(testDir, '__snapshots__');
  const testOutput = path.join(testDir, 'testOutput');
  const registry = new RegistryAccess(undefined, testDir);

  // the same project with its d360 folder removed, built in before()
  const plainDir = path.join(testOutput, 'plainProject');
  const plainSourceDir = path.join(plainDir, 'force-app');

  const filesIn = async (dir: string): Promise<string[]> =>
    dirEntsToPaths(await fs.promises.readdir(dir, { recursive: true, withFileTypes: true }));

  const names = (components: Array<{ type: { name: string }; fullName: string }>): string =>
    components
      .map((c) => `${c.type.name}:${c.fullName}`)
      .sort()
      .join('\n');

  /** What a deploy asks for: components by name, components to delete, or source paths. */
  type DeployRequest = { metadataEntries?: string[]; destructiveEntriesPost?: string[]; sourcepath?: string[] };

  /** Builds a deploy set from the mixed project, or from the copy without D360 files. */
  const buildDeploySet = (request: DeployRequest, plain = false): Promise<ComponentSet> => {
    const dir = plain ? plainSourceDir : sourceDir;
    const { sourcepath, ...entries } = request;
    return ComponentSetBuilder.build({
      sourcepath: sourcepath?.map((p) => path.join(dir, p)),
      metadata: sourcepath ? undefined : { metadataEntries: [], ...entries, directoryPaths: [dir] },
      projectDir: plain ? plainDir : testDir,
      forDeploy: true,
    });
  };

  const convert = async (cs: ComponentSet, outputDir: string): Promise<void> => {
    await new MetadataConverter(registry).convert(cs, 'metadata', {
      type: 'directory',
      outputDirectory: outputDir,
      genUniqueDir: false,
    });
  };

  /** Snapshots every file of a package and the file list. */
  const snapPackage = async (outputDir: string, expectedName: string): Promise<void> => {
    for (const file of await filesIn(outputDir)) {
      await fileSnap(file, testDir);
    }
    await dirsAreIdentical(path.join(snapshotsDir, expectedName, 'testOutput', path.basename(outputDir)), outputDir);
  };

  /** Fails if two packages differ in their file list or in any file. */
  const expectSamePackage = async (actualDir: string, expectedDir: string): Promise<void> => {
    const relativeFiles = async (dir: string): Promise<string[]> =>
      (await filesIn(dir)).map((file) => path.relative(dir, file)).sort();
    const files = await relativeFiles(expectedDir);
    expect(await relativeFiles(actualDir)).to.deep.equal(files);
    for (const file of files) {
      expect(await fs.promises.readFile(path.join(actualDir, file), 'utf8'), file).to.equal(
        await fs.promises.readFile(path.join(expectedDir, file), 'utf8')
      );
    }
  };

  /** Collects the warnings emitted while the callback runs. */
  const warningsDuring = async <T>(run: () => Promise<T>): Promise<{ result: T; warnings: unknown[] }> => {
    const sandbox = createSandbox();
    const emitWarning = sandbox.stub(Lifecycle.prototype, 'emitWarning').resolves();
    try {
      const result = await run();
      return { result, warnings: emitWarning.getCalls().map((call) => call.args[0]) };
    } finally {
      sandbox.restore();
    }
  };

  before(async () => {
    await fs.promises.cp(sourceDir, plainSourceDir, { recursive: true });
    await fs.promises.rm(path.join(plainSourceDir, 'main', 'default', 'd360'), { recursive: true });
    await fs.promises.copyFile(path.join(testDir, 'sfdx-project.json'), path.join(plainDir, 'sfdx-project.json'));
  });

  after(async () => {
    await fs.promises.rm(testOutput, { recursive: true, force: true });
  });

  it('resolves the D360 components and the other metadata in the project', async () => {
    const cs = await ComponentSetBuilder.build({ sourcepath: [sourceDir], projectDir: testDir });
    await snap(names(cs.getSourceComponents().toArray()), { dir: testDir, file: 'components.txt' });
  });

  for (const [label, name, request] of [
    ['the Apex class by name', 'apexByName', { metadataEntries: ['ApexClass:OrderService'] }],
    ['the custom object by name', 'objectByName', { metadataEntries: ['CustomObject:Order_Note__c'] }],
    [
      'the classes and objects folders',
      'classesAndObjects',
      { sourcepath: ['classes', 'objects'].map((dir) => path.join('main', 'default', dir)) },
    ],
  ] as Array<[string, string, DeployRequest]>) {
    it(`sends the same set and package as a project without D360 files for ${label}`, async () => {
      const { result: cs, warnings } = await warningsDuring(async () => {
        const set = await buildDeploySet(request);
        set.getComponentsToDeploy();
        return set;
      });
      const plain = await buildDeploySet(request, true);

      expect(warnings, 'no D360 warnings').to.deep.equal([]);
      expect(names(cs.getComponentsToDeploy())).to.equal(names(plain.getSourceComponents().toArray()));
      expect(names(cs.getComponentsToDeploy())).to.equal(names(cs.getSourceComponents().toArray()));

      const outputDir = path.join(testOutput, name);
      const plainOutputDir = path.join(testOutput, `${name}Plain`);
      await convert(cs, outputDir);
      await convert(plain, plainOutputDir);
      await expectSamePackage(outputDir, plainOutputDir);
      await snapPackage(
        outputDir,
        `sends-the-same-set-and-package-as-a-project-without-D360-files-for-${label.replace(/ /g, '-')}.expected`
      );
    });
  }

  it('sends the other metadata unchanged next to a D360 request for one dataspace', async () => {
    const entries = ['ApexClass:OrderService', 'CustomObject:Order_Note__c'];
    const cs = await buildDeploySet({ metadataEntries: [...entries, 'DataLakeObject:default.orders__dll'] });
    const plain = await buildDeploySet({ metadataEntries: entries }, true);

    await snap(names(cs.getComponentsToDeploy()), { dir: testDir, file: 'deployMixed.txt' });

    const outputDir = path.join(testOutput, 'mixed');
    const plainOutputDir = path.join(testOutput, 'mixedPlain');
    await convert(cs, outputDir);
    await convert(plain, plainOutputDir);
    for (const dir of ['classes', 'objects']) {
      await expectSamePackage(path.join(outputDir, dir), path.join(plainOutputDir, dir));
    }
    await snapPackage(
      outputDir,
      'sends-the-other-metadata-unchanged-next-to-a-D360-request-for-one-dataspace.expected'
    );
  });

  it('still deletes other metadata in a project with D360 files', async () => {
    const request = { destructiveEntriesPost: ['ApexClass:OrderService'] };
    const cs = await buildDeploySet(request);
    const plain = await buildDeploySet(request, true);

    expect(getD360ComponentsToDelete(cs)).to.deep.equal([]);

    const outputDir = path.join(testOutput, 'deleteApex');
    const plainOutputDir = path.join(testOutput, 'deleteApexPlain');
    await convert(cs, outputDir);
    await convert(plain, plainOutputDir);
    await expectSamePackage(outputDir, plainOutputDir);
    await snapPackage(outputDir, 'still-deletes-other-metadata-in-a-project-with-D360-files.expected');
  });
});
