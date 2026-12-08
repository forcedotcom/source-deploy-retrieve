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
import { SfError } from '@salesforce/core';
import { dirsAreIdentical, dirEntsToPaths, fileSnap } from '../../helper/conversions';
import { MetadataConverter } from '../../../../src/convert/metadataConverter';
import { ComponentSet } from '../../../../src/collections/componentSet';
import { ComponentSetBuilder } from '../../../../src/collections/componentSetBuilder';
import { expandD360ComponentSet } from '../../../../src/collections/d360Dependencies';
import { RegistryAccess } from '../../../../src/registry/registryAccess';

// we don't want failing tests outputting over each other
/* eslint-disable no-await-in-loop */

/**
 * One Data Lake Object, orders__dll, stored outside every dataspace and a member of two of them,
 * default and sales. Each dataspace has its own peers, and a secondary index serves both.
 */
describe('D360 components', () => {
  const testDir = path.join('test', 'snapshot', 'sampleProjects', 'd360');
  const sourceDir = path.join(testDir, 'originalSource', 'force-app');
  const retrieveDir = path.join(testDir, 'retrieveMdapi');
  const snapshotsDir = path.join(testDir, '__snapshots__');
  const testOutput = path.join(testDir, 'testOutput');
  const registry = new RegistryAccess(undefined, testDir);

  const filesIn = async (dir: string): Promise<string[]> =>
    dirEntsToPaths(await fs.promises.readdir(dir, { recursive: true, withFileTypes: true }));

  const members = (cs: ComponentSet): string =>
    cs
      .getSourceComponents()
      .toArray()
      .map((c) => `${c.type.name}:${c.fullName}`)
      .sort()
      .join('\n');

  /** Builds the set a deploy of these entries sends: the requested components and their peers. */
  const buildDeploySet = async (metadataEntries: string[]): Promise<ComponentSet> => {
    const cs = await ComponentSetBuilder.build({
      metadata: { metadataEntries, directoryPaths: [sourceDir] },
      projectDir: testDir,
    });
    return expandD360ComponentSet(cs, registry);
  };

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

  describe('resolve', () => {
    it('resolves every D360 component in the project', async () => {
      const cs = await ComponentSetBuilder.build({ sourcepath: [sourceDir], projectDir: testDir });
      await snap(members(cs), { dir: testDir, file: 'components.txt' });
    });
  });

  describe('convert', () => {
    it('converts the whole project to a package', async () => {
      const cs = await ComponentSetBuilder.build({ sourcepath: [sourceDir], projectDir: testDir });
      await snapPackage(cs, 'project', 'converts-the-whole-project-to-a-package.expected');
    });

    it('converts that package back to the same source files', async () => {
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

      const relativeFiles = async (dir: string): Promise<string[]> =>
        (await filesIn(dir)).map((file) => path.relative(dir, file)).sort();
      expect(await relativeFiles(projectDir)).to.deep.equal(await relativeFiles(sourceDir));
      for (const file of await relativeFiles(sourceDir)) {
        expect(await fs.promises.readFile(path.join(projectDir, file), 'utf8'), file).to.equal(
          await fs.promises.readFile(path.join(sourceDir, file), 'utf8')
        );
      }
    });
  });

  describe('deploy', () => {
    it('sends the DLO with its peers in default for default.orders__dll', async () => {
      await snapPackage(
        await buildDeploySet(['DataLakeObject:default.orders__dll']),
        'deployDefault',
        'sends-the-DLO-with-its-peers-in-default-for-default-orders__dll.expected'
      );
    });

    it('sends the DLO with its peers in sales for sales.orders__dll', async () => {
      await snapPackage(
        await buildDeploySet(['DataLakeObject:sales.orders__dll']),
        'deploySales',
        'sends-the-DLO-with-its-peers-in-sales-for-sales-orders__dll.expected'
      );
    });

    it('sends the DLO with the peers of every dataspace for the bare name', async () => {
      await snapPackage(
        await buildDeploySet(['DataLakeObject:orders__dll']),
        'deployBare',
        'sends-the-DLO-with-the-peers-of-every-dataspace-for-the-bare-name.expected'
      );
    });
  });

  describe('retrieve', () => {
    it('writes default.orders__dll over the project files and keeps the peers of sales', async () => {
      // a retrieve works with absolute project paths
      const projectDir = path.resolve(testOutput, 'retrieve', 'force-app');
      await fs.promises.cp(sourceDir, projectDir, { recursive: true });

      await new MetadataConverter(registry).convert(
        await ComponentSetBuilder.build({ sourcepath: [retrieveDir], projectDir: testDir }),
        'source',
        {
          type: 'merge',
          mergeWith: ComponentSet.fromSource({ fsPaths: [projectDir], registry }).getSourceComponents(),
          defaultDirectory: projectDir,
        }
      );

      for (const file of await filesIn(projectDir)) {
        await fileSnap(file, testDir, path.dirname(projectDir));
      }
      await dirsAreIdentical(
        path.join(
          snapshotsDir,
          'writes-default-orders__dll-over-the-project-files-and-keeps-the-peers-of-sales.expected',
          'force-app'
        ),
        projectDir
      );
    });
  });

  describe('delete', () => {
    const refusal = async (cs: ComponentSet): Promise<string> => {
      try {
        await cs.deploy({ usernameOrConnection: 'user@example.com' });
      } catch (error) {
        expect(error).to.be.instanceOf(SfError);
        expect((error as SfError).name).to.equal('D360DeleteError');
        return (error as SfError).message;
      }
      expect.fail('the delete was not refused');
    };

    it('refuses a delete of a D360 component before anything is sent', async () => {
      const cs = await ComponentSetBuilder.build({
        metadata: {
          metadataEntries: [],
          destructiveEntriesPost: ['DataLakeObject:orders__dll', 'DataModelObjectMapping:default.orders_map_Order'],
          directoryPaths: [sourceDir],
        },
        projectDir: testDir,
      });
      await snap(await refusal(cs), { dir: testDir, file: 'refusal.txt' });
    });

    it('keeps the local files of a refused delete', async () => {
      const before = await filesIn(sourceDir);
      const cs = await ComponentSetBuilder.build({
        metadata: {
          metadataEntries: [],
          destructiveEntriesPre: ['DataLakeObject:orders__dll'],
          directoryPaths: [sourceDir],
        },
        projectDir: testDir,
      });
      await refusal(cs);
      expect(await filesIn(sourceDir)).to.deep.equal(before);
    });
  });
});
