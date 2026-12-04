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

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'chai';
import { MetadataResolver } from '../../src';
import { ForceIgnore } from '../../src/resolve/forceIgnore';

const apexClass = (dir: string, name: string): void => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.cls`), `public class ${name} {}`);
  writeFileSync(
    join(dir, `${name}.cls-meta.xml`),
    '<?xml version="1.0" encoding="UTF-8"?><ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>62.0</apiVersion></ApexClass>'
  );
};

const resolvedNames = (path: string, resolver = new MetadataResolver()): string[] =>
  resolver
    .getComponentsFromPath(path)
    .map((c) => `${c.type.name}:${c.fullName}`)
    .sort();

describe('MetadataResolver on disk', () => {
  let root: string;
  let pkgDir: string;

  beforeEach(() => {
    ForceIgnore.clearCacheForTest();
    root = mkdtempSync(join(tmpdir(), 'sdr-resolver-'));
    pkgDir = join(root, 'force-app', 'main', 'default');
    writeFileSync(join(root, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app' }] }));
  });

  afterEach(() => {
    ForceIgnore.clearCacheForTest();
    rmSync(root, { recursive: true, force: true });
  });

  it('resolves classes in a symlinked directory', () => {
    const outside = join(root, 'outside', 'classes');
    apexClass(outside, 'Linked');
    mkdirSync(pkgDir, { recursive: true });
    symlinkSync(outside, join(pkgDir, 'classes'), 'dir');

    expect(resolvedNames(join(root, 'force-app'))).to.deep.equal(['ApexClass:Linked']);
  });

  it('finds files added after an earlier resolve with the same resolver', () => {
    const resolver = new MetadataResolver();
    apexClass(join(pkgDir, 'classes'), 'First');
    expect(resolvedNames(join(root, 'force-app'), resolver)).to.deep.equal(['ApexClass:First']);

    apexClass(join(pkgDir, 'classes'), 'Second');
    expect(resolvedNames(join(root, 'force-app'), resolver)).to.deep.equal(['ApexClass:First', 'ApexClass:Second']);
  });
});
