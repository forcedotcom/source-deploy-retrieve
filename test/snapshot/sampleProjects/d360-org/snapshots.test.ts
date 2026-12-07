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
import { dirsAreIdentical, dirEntsToPaths, fileSnap } from '../../helper/conversions';
import { MetadataConverter } from '../../../../src/convert/metadataConverter';
import { ComponentSet } from '../../../../src/collections/componentSet';
import { ComponentSetBuilder } from '../../../../src/collections/componentSetBuilder';
import { RegistryAccess } from '../../../../src/registry/registryAccess';

// we don't want failing tests outputting over each other
/* eslint-disable no-await-in-loop */

/**
 * Files as an org returned them on retrieve: one Data Lake Object, testDLO__dll, stored outside every
 * dataspace and a member of two of them, default and custom_ds. Each dataspace has its own data model
 * objects and mappings, and a secondary index serves both.
 */
describe('D360 components retrieved from an org', () => {
  const testDir = path.join('test', 'snapshot', 'sampleProjects', 'd360-org');
  const sourceDir = path.join(testDir, 'originalSource', 'force-app');
  const snapshotsDir = path.join(testDir, '__snapshots__');
  const testOutput = path.join(testDir, 'testOutput');
  const registry = new RegistryAccess(undefined, testDir);

  const filesIn = async (dir: string): Promise<string[]> =>
    dirEntsToPaths(await fs.promises.readdir(dir, { recursive: true, withFileTypes: true }));

  const relativeFiles = async (dir: string): Promise<string[]> =>
    (await filesIn(dir)).map((file) => path.relative(dir, file)).sort();

  const names = (components: Array<{ type: { name: string }; fullName: string }>): string =>
    components
      .map((c) => `${c.type.name}:${c.fullName}`)
      .sort()
      .join('\n');

  /** Builds the set a deploy of these entries sends: the requested components and their peers. */
  const buildDeploySet = (metadataEntries: string[]): Promise<ComponentSet> =>
    ComponentSetBuilder.build({
      metadata: { metadataEntries, directoryPaths: [sourceDir] },
      projectDir: testDir,
      forDeploy: true,
    });

  /** Converts a set to the package a deploy sends, then snapshots every file and the file list. */
  const snapPackage = async (cs: ComponentSet, name: string, expectedName: string): Promise<void> => {
    const outputDir = path.join(testOutput, name);
    await new MetadataConverter(registry).convert(cs, 'metadata', {
      type: 'directory',
      outputDirectory: outputDir,
      genUniqueDir: false,
    });
    for (const file of await filesIn(outputDir)) {
      await fileSnap(file, testDir);
    }
    await dirsAreIdentical(path.join(snapshotsDir, expectedName, 'testOutput', name), outputDir);
  };

  after(async () => {
    await fs.promises.rm(testOutput, { recursive: true, force: true });
  });

  it('resolves every D360 component in the project', async () => {
    const cs = await ComponentSetBuilder.build({ sourcepath: [sourceDir], projectDir: testDir });
    await snap(names(cs.getSourceComponents().toArray()), { dir: testDir, file: 'components.txt' });
  });

  it('converts the project to a package and back to the same source files', async () => {
    const packageDir = path.join(testOutput, 'roundTrip', 'package');
    const projectDir = path.join(testOutput, 'roundTrip', 'force-app');
    const converter = new MetadataConverter(registry);
    await converter.convert(
      await ComponentSetBuilder.build({ sourcepath: [sourceDir], projectDir: testDir }),
      'metadata',
      { type: 'directory', outputDirectory: packageDir, genUniqueDir: false }
    );
    await converter.convert(
      await ComponentSetBuilder.build({ sourcepath: [packageDir], projectDir: testDir }),
      'source',
      { type: 'directory', outputDirectory: projectDir, genUniqueDir: false }
    );

    expect(await relativeFiles(projectDir)).to.deep.equal(await relativeFiles(sourceDir));
    for (const file of await relativeFiles(sourceDir)) {
      expect(await fs.promises.readFile(path.join(projectDir, file), 'utf8'), file).to.equal(
        await fs.promises.readFile(path.join(sourceDir, file), 'utf8')
      );
    }
  });

  for (const [request, name] of [
    ['DataLakeObject:default.testDLO__dll', 'deployDefault'],
    ['DataLakeObject:custom_ds.testDLO__dll', 'deployCustomDs'],
  ]) {
    it(`sends the DLO with its peers in that dataspace for ${request}`, async () => {
      const cs = await buildDeploySet([request]);
      await snap(names(cs.getComponentsToDeploy()), { dir: testDir, file: `${name}.txt` });
      await snapPackage(
        cs,
        name,
        `sends-the-DLO-with-its-peers-in-that-dataspace-for-${request.replace(/[:.]/g, '-')}.expected`
      );
    });
  }
});
