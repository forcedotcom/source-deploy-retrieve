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
import { expect } from 'chai';
import { MetadataConverter } from '../../../../src/convert/metadataConverter';
import { ComponentSetBuilder } from '../../../../src/collections/componentSetBuilder';
import { dirEntsToPaths, fileSnap } from '../../helper/conversions';

// we don't want failing tests outputting over each other
/* eslint-disable no-await-in-loop */

/**
 * A Profile can be split across package directories.  These scenarios pin what a conversion does with the fragments.
 * Deploy merges the fragments into one profile (identical entries de-duplicated, entries from every fragment kept).
 * Retrieve updates the fragment that owns each incoming entry and keeps root namespace attributes (xmlns:xsi).
 * Conflicting singleton values are rejected, and nothing is written.
 */
const folder = 'splitProfiles';
const tmpFolder = `${folder}Tmp`;
const testOriginalDir = path.join('test', 'snapshot', 'sampleProjects', folder);
const testDir = testOriginalDir.replace(folder, tmpFolder);
const pkgDirs = ['force-app', 'extra'];
const profileFile = (pkgDir: string): string =>
  pkgDir === 'force-app'
    ? path.join(testDir, pkgDir, 'main', 'default', 'profiles', 'Admin.profile-meta.xml')
    : path.join(testDir, pkgDir, 'profiles', 'Admin.profile-meta.xml');

const listFiles = async (dir: string): Promise<string[]> =>
  dirEntsToPaths(await fs.promises.readdir(dir, { recursive: true, withFileTypes: true }));

describe('split profiles across package directories', () => {
  beforeEach(async () => {
    // merges mutate the source, so work on a copy
    await fs.promises.rm(testDir, { recursive: true, force: true });
    await fs.promises.cp(testOriginalDir, testDir, {
      recursive: true,
      force: true,
      filter: (src) => !src.includes('__snapshots__'),
    });
  });

  after(async () => {
    await fs.promises.rm(testDir, { recursive: true, force: true });
  });

  it('merges the fragments into one metadata profile on deploy', async () => {
    const cs = await ComponentSetBuilder.build({
      sourcepath: pkgDirs.map((d) => path.join(testDir, d)),
      projectDir: testDir,
    });
    const outputDirectory = path.join(testDir, 'mdapiOutput');
    await new MetadataConverter().convert(cs, 'metadata', { type: 'directory', outputDirectory, genUniqueDir: false });
    const files = await listFiles(outputDirectory);
    expect(files.map((f) => path.relative(outputDirectory, f)).sort()).to.deep.equal([
      'package.xml',
      path.join('profiles', 'Admin.profile'),
    ]);
    for (const file of files) {
      await fileSnap(file, testOriginalDir, testDir);
    }
  });

  describe('retrieve over existing fragments', () => {
    beforeEach(async () => {
      const retrieved = await ComponentSetBuilder.build({
        sourcepath: [path.join(testDir, 'originalMdapi')],
        projectDir: testDir,
      });
      const mergeWith = (
        await ComponentSetBuilder.build({
          sourcepath: pkgDirs.map((d) => path.join(testDir, d)),
          projectDir: testDir,
        })
      ).getSourceComponents();
      await new MetadataConverter().convert(retrieved, 'source', {
        type: 'merge',
        mergeWith,
        defaultDirectory: path.resolve(path.join(testDir, 'force-app')),
      });
    });

    for (const pkgDir of pkgDirs) {
      it(`updates the fragment in ${pkgDir}`, async () => {
        await fileSnap(profileFile(pkgDir), testOriginalDir, testDir);
      });
    }

    it('writes no files other than the two fragments', async () => {
      const files = (await Promise.all(pkgDirs.map((d) => listFiles(path.join(testDir, d)))))
        .flat()
        .map((f) => path.relative(testDir, f))
        .sort();
      expect(files).to.deep.equal(pkgDirs.map((d) => path.relative(testDir, profileFile(d))).sort());
    });
  });

  describe('conflicting singleton values', () => {
    it('rejects the deploy and writes nothing', async () => {
      // same singleton, different values, in two package directories
      await fs.promises.writeFile(
        profileFile('extra'),
        (
          await fs.promises.readFile(profileFile('extra'), 'utf8')
        ).replace('<classAccesses>', '<userLicense>Salesforce Platform</userLicense><classAccesses>')
      );
      const cs = await ComponentSetBuilder.build({
        sourcepath: pkgDirs.map((d) => path.join(testDir, d)),
        projectDir: testDir,
      });
      const outputDirectory = path.join(testDir, 'mdapiOutput');
      let error: Error | undefined;
      try {
        await new MetadataConverter().convert(cs, 'metadata', {
          type: 'directory',
          outputDirectory,
          genUniqueDir: false,
        });
      } catch (e) {
        error = e as Error;
      }
      expect(error, 'conversion must fail').to.be.instanceOf(Error);
      // failure meaning and context, not exact wording
      expect(error!.name).to.equal('ConversionError');
      for (const detail of ['Admin', 'userLicense', profileFile('force-app'), profileFile('extra')]) {
        expect(error!.message).to.include(detail);
      }
      // filesystem effects: no profile was written
      const written = fs.existsSync(outputDirectory) ? await listFiles(outputDirectory) : [];
      expect(
        written.filter((f) => f.endsWith('.profile')),
        'profile files written despite the failure'
      ).to.deep.equal([]);
    });
  });
});
