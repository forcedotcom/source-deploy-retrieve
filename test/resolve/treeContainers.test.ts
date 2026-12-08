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
/* eslint-disable class-methods-use-this */

import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { Messages, SfError } from '@salesforce/core';
import { assert, expect } from 'chai';
import { createSandbox } from 'sinon';
import fs from 'graceful-fs';
import JSZip from 'jszip';
import {
  MetadataResolver,
  NodeFSTreeContainer,
  TreeContainer,
  VirtualDirectory,
  VirtualTreeContainer,
  ZipTreeContainer,
} from '../../src';

Messages.importMessagesDirectory(__dirname);
const messages = Messages.loadMessages('@salesforce/source-deploy-retrieve', 'sdr');

describe('Tree Containers', () => {
  const readDirResults = ['a.q', 'a.x-meta.xml', 'b', 'b.x-meta.xml', 'c.z', 'c.x-meta.xml'];

  const streamToString = async (stream: Readable) => {
    stream.setEncoding('utf-8');
    const chunks = [];

    for await (const chunk of stream) {
      chunks.push(chunk);
    }

    return chunks.join('');
  };

  describe('TreeContainer Base Class', () => {
    class TestTreeContainer extends TreeContainer {
      public readDirectory(): string[] {
        return readDirResults;
      }

      public exists(): boolean {
        return false;
      }

      public isDirectory(): boolean {
        return false;
      }

      public readFile(): Promise<Buffer> {
        return Promise.resolve(Buffer.from(''));
      }

      public readFileSync(): Buffer {
        return Buffer.from('');
      }

      public stream(): Readable {
        // @ts-expect-error it's a mock!
        return;
      }
    }
    const tree = new TestTreeContainer();

    it('should find first matching metadata file', () => {
      expect(tree.find('metadataXml', 'b', '')).to.equal('b.x-meta.xml');
    });

    it('should find first matching content file', () => {
      expect(tree.find('content', 'c', '')).to.equal('c.z');
    });
    it('should list directory entries through readDirectory and isDirectory', () => {
      const virtualTree = new VirtualTreeContainer([
        { dirPath: 'root', children: ['a.txt', 'sub'] },
        { dirPath: join('root', 'sub'), children: ['b.txt'] },
      ]);

      expect(virtualTree.readDirectoryEntries('root').map((entry) => [entry.name, entry.isDirectory()])).to.deep.equal([
        ['a.txt', false],
        ['sub', true],
      ]);
    });
  });

  describe('NodeFSTreeContainer', () => {
    const env = createSandbox();
    const sharedTree = new NodeFSTreeContainer();
    const sharedPath = join('path', 'to', 'test');

    afterEach(() => env.restore());

    it('should use expected Node API for exists', () => {
      const existsStub = env.stub(fs, 'existsSync');
      existsStub.withArgs(sharedPath).returns(true);
      expect(sharedTree.exists(sharedPath)).to.be.true;
      expect(existsStub.calledOnce).to.be.true;
    });

    it('should use expected Node API for isDirectory', () => {
      const statStub = env.stub(fs, 'statSync');
      // @ts-expect-error lstat returns more than isDirectory function
      statStub.withArgs(sharedPath).returns({ isDirectory: () => true });
      expect(sharedTree.isDirectory(sharedPath)).to.be.true;
      expect(statStub.calledOnce).to.be.true;
    });

    it('should use expected Node API for readDirectory', () => {
      const statStub = env.stub(fs, 'statSync');
      // @ts-expect-error lstat returns more than isDirectory function
      statStub.withArgs(sharedPath).returns({ isDirectory: () => true });
      const readdirStub = env.stub(fs, 'readdirSync');
      // @ts-expect-error wants Dirents but string[] works as well
      readdirStub.withArgs(sharedPath).returns(readDirResults);
      expect(sharedTree.readDirectory(sharedPath)).to.deep.equal(readDirResults);
      expect(readdirStub.calledOnce).to.be.true;
    });

    it('should return empty array for readDirectory on a file path', () => {
      const statStub = env.stub(fs, 'statSync');
      // @ts-expect-error lstat returns more than isDirectory function
      statStub.withArgs(sharedPath).returns({ isDirectory: () => false });
      expect(sharedTree.readDirectory(sharedPath)).to.deep.equal([]);
    });

    it('should use expected Node API for readFile', async () => {
      const readFileStub = env.stub(fs, 'readFileSync');
      readFileStub.withArgs(sharedPath).resolves(Buffer.from('test'));
      const data = await sharedTree.readFile(sharedPath);
      expect(data.toString()).to.deep.equal('test');
      expect(readFileStub.calledOnce).to.be.true;
    });

    it('should use expected Node API for readFileSync', () => {
      const readFileStub = env.stub(fs, 'readFileSync');
      readFileStub.withArgs(sharedPath).returns(Buffer.from('test'));
      const data = sharedTree.readFileSync(sharedPath);
      expect(data.toString()).to.deep.equal('test');
      expect(readFileStub.calledOnce).to.be.true;
    });

    it('should use expected Node API for stream', () => {
      const readable = new Readable();
      // @ts-expect-error wants ReadStream but Readable works for testing
      env.stub(fs, 'createReadStream').returns(readable);
      env.stub(fs, 'existsSync').returns(true);
      expect(sharedTree.stream(sharedPath)).to.deep.equal(readable);
    });

    describe('readDirectoryEntries', () => {
      let dir: string;

      before(function () {
        dir = fs.mkdtempSync(join(tmpdir(), 'sdr-entries-'));
        fs.writeFileSync(join(dir, 'file.txt'), 'x');
        fs.mkdirSync(join(dir, 'folder'));
        try {
          fs.symlinkSync(join(dir, 'folder'), join(dir, 'folderLink'), 'dir');
          fs.symlinkSync(join(dir, 'missing'), join(dir, 'brokenLink'));
        } catch {
          // creating symlinks needs extra rights on Windows
          this.skip();
        }
      });

      after(() => fs.rmSync(dir, { recursive: true, force: true }));

      it('gives each entry its type from the listing, following a symlink to a folder', () => {
        const tree = new NodeFSTreeContainer();
        const entries = tree.readDirectoryEntries(dir).filter((entry) => entry.name !== 'brokenLink');

        expect(Object.fromEntries(entries.map((entry) => [entry.name, entry.isDirectory()]))).to.deep.equal({
          'file.txt': false,
          folder: true,
          folderLink: true,
        });
      });

      it('lists a broken symlink, and throws only when asked if it is a directory, as isDirectory does', () => {
        const tree = new NodeFSTreeContainer();
        const broken = tree.readDirectoryEntries(dir).find((entry) => entry.name === 'brokenLink');

        assert(broken);
        expect(() => broken.isDirectory()).to.throw();
        expect(() => tree.isDirectory(join(dir, 'brokenLink'))).to.throw();
      });

      it('honors a subclass that overrides readDirectory', () => {
        class HidesFiles extends NodeFSTreeContainer {
          public readDirectory(fsPath: string): string[] {
            return super.readDirectory(fsPath).filter((name) => name !== 'file.txt');
          }
        }

        expect(new HidesFiles().readDirectoryEntries(dir).map((entry) => entry.name)).to.deep.equal([
          'brokenLink',
          'folder',
          'folderLink',
        ]);
      });

      it('honors a stub of isDirectory', () => {
        env.stub(NodeFSTreeContainer.prototype, 'isDirectory').returns(false);
        const entries = new NodeFSTreeContainer().readDirectoryEntries(dir);

        expect(Object.fromEntries(entries.map((entry) => [entry.name, entry.isDirectory()]))).to.deep.equal({
          brokenLink: false,
          'file.txt': false,
          folder: false,
          folderLink: false,
        });
      });

      it('returns no entries for a missing path or a file, as readDirectory does', () => {
        const tree = new NodeFSTreeContainer();

        expect([
          tree.readDirectoryEntries(join(dir, 'missing')),
          tree.readDirectoryEntries(join(dir, 'file.txt')),
        ]).to.deep.equal([[], []]);
      });
    });

    describe('with projectPath/cwd', () => {
      let projectPath: string;
      // mocking fs will defeat the goal of these tests, so we'll use the real one and clean it up
      before(async () => {
        projectPath = join('path', 'to', 'project');
        await fs.promises.mkdir(projectPath, { recursive: true });
        await fs.promises.writeFile(join(projectPath, 'test.txt'), 'test');
      });

      after(async () => {
        await fs.promises.rm(projectPath, { recursive: true });
      });

      it('should return the path as is if it is already relative to the project path', () => {
        const tree = new NodeFSTreeContainer(projectPath);
        const path = join(projectPath, 'test.txt');
        expect(tree.exists(path)).to.be.true;
        expect(tree.readDirectory(projectPath)).to.deep.equal(['test.txt']);
      });

      it('should add the project path to the path if it is not already relative to the project path', () => {
        const tree = new NodeFSTreeContainer(projectPath);
        const path = 'test.txt';
        expect(tree.exists(path)).to.be.true;
        expect(tree.readDirectory(projectPath)).to.deep.equal(['test.txt']);
      });

      it('reads the entries of a path relative to the project path', () => {
        const tree = new NodeFSTreeContainer(projectPath);
        expect(tree.readDirectoryEntries('.').map((entry) => [entry.name, entry.isDirectory()])).to.deep.equal([
          ['test.txt', false],
        ]);
      });
    });
  });

  describe('ZipTreeContainer', () => {
    let tree: ZipTreeContainer;
    let zipBuffer: Buffer;

    //
    // NOTE: All files in zips use a forward slash as a file separator, so we build
    //       the zip using paths with hard-coded forward slashes, not OS specific seps.
    //

    const filesRoot = 'main/default';
    const moreFiles = `${filesRoot}/morefiles`;

    before(async () => {
      const zip = new JSZip();
      zip
        ?.file(`${filesRoot}/test.txt`, 'test text')
        ?.file(`${filesRoot}/test2.txt`, 'test text 2')
        ?.file(`${moreFiles}/test3.txt`, 'test text 3');

      zipBuffer = await zip.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
        compressionOptions: { level: 3 },
      });

      tree = await ZipTreeContainer.create(zipBuffer);
    });

    describe('exists', () => {
      it('should return true for file that exists', () => {
        const path = join(filesRoot, 'test.txt');
        expect(tree.exists(path)).to.be.true;
      });

      it('should return true for directory that exists', () => {
        const path = join(filesRoot, 'morefiles');
        expect(tree.exists(path)).to.be.true;
      });

      it('should return false for file that does not exist', () => {
        const path = join(filesRoot, 'test4.txt');
        expect(tree.exists(path)).to.be.false;
      });

      it('should return false for directory that does not exist', () => {
        const path = join('.', 'dne');
        expect(tree.exists(path)).to.be.false;
      });
    });

    describe('isDirectory', () => {
      it('should return false for isDirectory', () => {
        const path = join(filesRoot, 'test.txt');
        expect(tree.isDirectory(path)).to.be.false;
      });

      it('should return true for isDirectory', () => {
        expect(tree.isDirectory(filesRoot)).to.be.true;
      });

      it('should throw an error if path does not exist', () => {
        const path = 'dne';
        assert.throws(() => tree.isDirectory(path), SfError, messages.getMessage('error_path_not_found', [path]));
      });
    });

    describe('readDirectory', () => {
      it('should return correct directory entries for directory with files and directories', () => {
        expect(tree.readDirectory(filesRoot)).to.deep.equal(['test.txt', 'test2.txt', 'morefiles']);
      });

      it('should return correct directory entries for directory only files', () => {
        const path = join(filesRoot, 'morefiles');
        expect(tree.readDirectory(path)).to.deep.equal(['test3.txt']);
      });

      it('should return correct directory entries for directory with only directories', () => {
        expect(tree.readDirectory('main')).to.deep.equal(['default']);
      });

      it('should return correct directory entries for current directory character', () => {
        expect(tree.readDirectory('.')).to.deep.equal(['main']);
      });

      it('should throw an error if path is not a directory', () => {
        const path = join(filesRoot, 'test2.txt');
        assert.throws(
          () => tree.readDirectory(path),
          SfError,
          messages.getMessage('error_expected_directory_path', [path])
        );
      });
    });

    describe('readFile', () => {
      it('should read contents of zip entry into buffer', async () => {
        const path = join(filesRoot, 'test.txt');
        const contents = (await tree.readFile(path)).toString();
        expect(contents).to.equal('test text');
      });

      it('should throw an error if path is to directory', async () => {
        try {
          await tree.readFile(filesRoot);
          assert(false, 'Expected an error to be thrown');
        } catch (err) {
          expect(err).to.be.instanceOf(SfError);
          const errMsg = `Expected a file at path ${filesRoot} but found a directory.`;
          expect(err).to.have.property('message', errMsg);
        }
      });
    });

    describe('readFileSync', () => {
      it('should throw an error because it is not implemented yet', () => {
        assert.throws(() => tree.readFileSync(join(filesRoot, 'test.txt')), Error, 'Method not implemented');
      });
    });

    describe('stream', () => {
      it('should return a readable stream', async () => {
        const path = join(filesRoot, 'test.txt');
        const readableStream = tree.stream(path);
        expect(readableStream instanceof Readable).to.be.true;
        const contents = await streamToString(readableStream);
        expect(contents).to.equal('test text');
      });

      it('should throw an error if given path is to a directory', () => {
        try {
          tree.stream(filesRoot);
          assert(false, 'Expected an error to be thrown');
        } catch (err) {
          expect(err).to.be.instanceOf(SfError);
          const errMsg = messages.getMessage('error_no_directory_stream', [tree.constructor.name]);
          expect(err).to.have.property('message', errMsg);
        }
      });
    });
  });

  describe('VirtualTreeContainer', () => {
    const virtualFS: VirtualDirectory[] = [
      {
        dirPath: '.',
        children: ['test.txt', 'test2.txt', 'files', 'logs'],
      },
      {
        dirPath: join('.', 'files'),
        children: ['test3.txt'],
      },
      {
        dirPath: join('.', 'logs'),
        children: [{ name: 'run.log', data: Buffer.from('successful') }],
      },
    ];
    const tree = new VirtualTreeContainer(virtualFS);

    describe('exists', () => {
      it('should return true for file that exists', () => {
        const path = join('.', 'test.txt');
        expect(tree.exists(path)).to.be.true;
      });

      it('should return true for directory that exists', () => {
        const path = join('.', 'files');
        expect(tree.exists(path)).to.be.true;
      });

      it('should return false for file that does not exist', () => {
        const path = join('.', 'files', 'text4.txt');
        expect(tree.exists(path)).to.be.false;
      });

      it('should return false for directory that does not exist', () => {
        const path = join('.', 'otherfiles');
        expect(tree.exists(path)).to.be.false;
      });
    });

    describe('isDirectory', () => {
      it('should return false for isDirectory', () => {
        const path = join('.', 'test.txt');
        expect(tree.isDirectory(path)).to.be.false;
      });

      it('should return true for isDirectory', () => {
        const path = join('.', 'files');
        expect(tree.isDirectory(path)).to.be.true;
      });

      it('should throw an error if path does not exist', () => {
        const path = 'dne';
        assert.throws(() => tree.isDirectory(path), SfError, messages.getMessage('error_path_not_found', [path]));
      });
    });

    describe('readDirectory', () => {
      it('should return directory entries for readDirectory', () => {
        expect(tree.readDirectory('.')).to.deep.equal(virtualFS[0].children);
      });

      it('should throw an error if path is not a directory', () => {
        assert.throws(
          () => tree.readDirectory('test.txt'),
          SfError,
          messages.getMessage('error_expected_directory_path', ['test.txt'])
        );
      });
    });

    describe('readFile', () => {
      it('should return file data for given path', async () => {
        const data = await tree.readFile(join('.', 'logs', 'run.log'));
        expect(data.toString()).to.equal('successful');
      });

      it('should return empty string buffer if file initialize without data', async () => {
        const data = await tree.readFile(join('.', 'test.txt'));
        expect(data.toString()).to.equal('');
      });

      it('should throw error if path does not exist', async () => {
        const path = 'dne';
        try {
          await tree.readFile(path);
          assert.fail('should have thrown an error');
        } catch (e) {
          assert(e instanceof Error);
          expect(e.message).to.deep.equal(messages.getMessage('error_path_not_found', [path]));
        }
      });
    });

    describe('readFileSync', () => {
      it('should return file data for given path', () => {
        const data = tree.readFileSync(join('.', 'logs', 'run.log'));
        expect(data.toString()).to.equal('successful');
      });

      it('should return empty string buffer if file initialize without data', () => {
        const data = tree.readFileSync(join('.', 'test.txt'));
        expect(data.toString()).to.equal('');
      });

      it('should throw error if path does not exist', () => {
        const path = 'dne';
        try {
          tree.readFileSync(path);
          assert.fail('should have thrown an error');
        } catch (e) {
          assert(e instanceof Error);
          expect(e.message).to.deep.equal(messages.getMessage('error_path_not_found', [path]));
        }
      });
    });

    describe('stream', () => {
      it('should throw a not implemented error', () => {
        assert.throws(() => tree.stream('file'), 'Method not implemented');
      });
    });

    describe('fromFilePaths', () => {
      const classesPath = join('force-app', 'main', 'default', 'classes');
      const tree = VirtualTreeContainer.fromFilePaths([
        join(classesPath, 'TestOrderController.cls'),
        join(classesPath, 'TestOrderController.cls-meta.xml'),
      ]);

      it('tree has expected structure', () => {
        expect(tree.isDirectory('force-app'), 'force-app').to.equal(true);
        expect(tree.isDirectory(join('force-app', 'main')), 'force-app/main').to.equal(true);
        expect(tree.isDirectory(join('force-app', 'main', 'default')), 'force-app/main/default').to.equal(true);
        expect(tree.isDirectory(classesPath), classesPath).to.equal(true);
        expect(tree.readDirectory(classesPath)).to.deep.equal([
          'TestOrderController.cls',
          'TestOrderController.cls-meta.xml',
        ]);
      });

      it('tree resolves to a class', () => {
        const resolver = new MetadataResolver(undefined, tree);
        const resolved = resolver.getComponentsFromPath('force-app');
        expect(resolved.length).to.equal(1);
        expect(resolved[0].type.name).to.equal('ApexClass');
      });

      it('builds parent directories for a single file path', () => {
        const filePath = join('force-app', 'main', 'default', 'classes', 'Foo.cls');
        const t = VirtualTreeContainer.fromFilePaths([filePath]);
        expect(t.exists(filePath)).to.be.true;
        expect(t.isDirectory(join('force-app', 'main', 'default', 'classes'))).to.be.true;
        expect(t.readDirectory(join('force-app', 'main', 'default', 'classes'))).to.include.members(['Foo.cls']);
      });

      it('merges overlapping paths into shared directory entries', () => {
        const base = join('force-app', 'main', 'default');
        const a = join(base, 'classes', 'A.cls');
        const b = join(base, 'triggers', 'T.trigger');
        const t = VirtualTreeContainer.fromFilePaths([a, b]);
        expect(t.exists(a)).to.be.true;
        expect(t.exists(b)).to.be.true;
        const rootChildren = t.readDirectory(base);
        expect(rootChildren).to.include.members(['classes', 'triggers']);
        expect(t.readDirectory(join(base, 'classes'))).to.deep.equal(['A.cls']);
        expect(t.readDirectory(join(base, 'triggers'))).to.deep.equal(['T.trigger']);
      });

      it('deduplicates identical paths', () => {
        const p = join('pkg', 'objects', 'Obj__c', 'Obj__c.object-meta.xml');
        const t = VirtualTreeContainer.fromFilePaths([p, p, p]);
        expect(t.exists(p)).to.be.true;
        expect(t.readDirectory(join('pkg', 'objects', 'Obj__c'))).to.deep.equal(['Obj__c.object-meta.xml']);
      });

      it('handles a deep path', () => {
        const parts = ['a', 'b', 'c', 'd', 'e', 'deep.txt'];
        const filePath = join(...parts);
        const t = VirtualTreeContainer.fromFilePaths([filePath]);
        expect(t.exists(filePath)).to.be.true;
        expect(t.isDirectory(join('a', 'b', 'c', 'd'))).to.be.true;
        expect(t.readDirectory(join('a', 'b', 'c', 'd'))).to.deep.equal(['e']);
      });

      it('ignores non-string entries like the previous implementation', () => {
        const p = join('x', 'y.txt');
        const t = VirtualTreeContainer.fromFilePaths([p, undefined as unknown as string, null as unknown as string]);
        expect(t.exists(p)).to.be.true;
      });

      it('produces no tree entries for a root-level filename (no parent segments)', () => {
        const t = VirtualTreeContainer.fromFilePaths(['rootOnly.txt']);
        expect(t.exists('rootOnly.txt')).to.be.false;
        expect(() => t.readFileSync('rootOnly.txt')).to.throw();
      });

      it('handles absolute paths', () => {
        const classesDir = resolve(sep, 'home', 'user', 'project', 'force-app', 'main', 'default', 'classes');
        const abs = join(classesDir, 'Foo.cls-meta.xml');
        const t = VirtualTreeContainer.fromFilePaths([abs]);
        expect(t.exists(abs)).to.be.true;
        expect(t.isDirectory(classesDir)).to.be.true;
        expect(t.readDirectory(classesDir)).to.deep.equal(['Foo.cls-meta.xml']);
      });
    });
  });
});
