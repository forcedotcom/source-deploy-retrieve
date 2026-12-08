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
import { join, sep } from 'node:path';
import { expect } from 'chai';
import fs from 'graceful-fs';
import { createSandbox } from 'sinon';
import { MetadataResolver } from '../../src';
import { ForceIgnore } from '../../src/resolve/forceIgnore';
import { NodeFSTreeContainer, withDirectoryCache } from '../../src/resolve/treeContainers';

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

  it('resolves classes in a symlinked directory', function () {
    const outside = join(root, 'outside', 'classes');
    apexClass(outside, 'Linked');
    mkdirSync(pkgDir, { recursive: true });
    try {
      symlinkSync(outside, join(pkgDir, 'classes'), 'dir');
    } catch {
      // creating symlinks needs extra rights on Windows
      this.skip();
    }

    expect(resolvedNames(join(root, 'force-app'))).to.deep.equal(['ApexClass:Linked']);
  });

  it('reads each folder once per resolve', () => {
    // each static resource looks up its meta file in the same folder, so without the cache it is listed again
    const resources = join(pkgDir, 'staticresources');
    mkdirSync(resources, { recursive: true });
    for (const name of ['One', 'Two']) {
      writeFileSync(join(resources, `${name}.resource`), 'x');
      writeFileSync(
        join(resources, `${name}.resource-meta.xml`),
        '<StaticResource xmlns="http://soap.sforce.com/2006/04/metadata"><contentType>text/plain</contentType></StaticResource>'
      );
    }
    const sandbox = createSandbox();
    const readdir = sandbox.spy(fs, 'readdirSync');
    try {
      resolvedNames(join(root, 'force-app'));
    } finally {
      sandbox.restore();
    }
    const reads = readdir
      .getCalls()
      .map((call) => String(call.args[0]))
      .filter((path) => path.startsWith(pkgDir));

    expect({
      duplicates: reads.filter((path, i) => reads.indexOf(path) !== i),
      listedResources: reads.some((path) => path.endsWith('staticresources')),
    }).to.deep.equal({ duplicates: [], listedResources: true });
  });

  it('sees changes on disk after a resolve that throws', () => {
    const resolver = new MetadataResolver();
    const classes = join(pkgDir, 'classes');
    apexClass(classes, 'First');
    // a class's meta file without its .cls makes the resolve throw
    writeFileSync(join(classes, 'Orphan.cls-meta.xml'), '<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"/>');
    expect(() => resolver.getComponentsFromPath(join(root, 'force-app')))
      .to.throw()
      .with.property('name', 'ExpectedSourceFilesError');

    rmSync(join(classes, 'Orphan.cls-meta.xml'));
    apexClass(classes, 'Second');
    expect(resolvedNames(join(root, 'force-app'), resolver)).to.deep.equal(['ApexClass:First', 'ApexClass:Second']);
  });

  it('answers isDirectory inside the cache the same as without it', function () {
    const tree = new NodeFSTreeContainer();
    const sub = join(pkgDir, 'sub');
    apexClass(pkgDir, 'File');
    mkdirSync(sub);
    try {
      symlinkSync(sub, join(pkgDir, 'link'), 'dir');
      symlinkSync(join(root, 'missing'), join(pkgDir, 'broken'));
    } catch {
      // creating symlinks needs extra rights on Windows
      this.skip();
    }
    const paths = ['File.cls', 'sub', 'link', 'broken', 'missing', `File.cls${sep}`, `sub${sep}`]
      .map((name) => join(pkgDir, name))
      .concat(['sub', 'link', 'File.cls'].map((name) => `${join(pkgDir, name)}${sep}..`));
    const answers = (): Array<boolean | string> =>
      paths.map((path) => {
        try {
          return tree.isDirectory(path);
        } catch (e) {
          return String((e as NodeJS.ErrnoException).code);
        }
      });
    const listed = ['', 'sub', 'link', 'File.cls'].map((name) => join(pkgDir, name));

    expect(
      withDirectoryCache(tree, () => {
        listed.forEach((dir) => tree.readDirectory(dir));
        return answers();
      })
    ).to.deep.equal(answers());
  });

  it('finds files added after an earlier resolve with the same resolver', () => {
    const resolver = new MetadataResolver();
    apexClass(join(pkgDir, 'classes'), 'First');
    expect(resolvedNames(join(root, 'force-app'), resolver)).to.deep.equal(['ApexClass:First']);

    apexClass(join(pkgDir, 'classes'), 'Second');
    expect(resolvedNames(join(root, 'force-app'), resolver)).to.deep.equal(['ApexClass:First', 'ApexClass:Second']);
  });
});
