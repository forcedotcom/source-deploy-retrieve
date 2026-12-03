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

import { access, chmod, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createGzip, gunzipSync, gzipSync } from 'node:zlib';
import { buffer as streamToBuffer } from 'node:stream/consumers';
import { promises as fsPromises } from 'node:fs';
import { expect } from 'chai';
import sinon from 'sinon';
import * as tarStream from 'tar-stream';
import { packageComputeBundle, unpackComputeBundle } from '../../../src/client/transports/computeSourceBundle';

type ArchiveEntry = {
  name: string;
  data?: Buffer;
  type?: 'file' | 'directory' | 'symlink' | 'link';
  linkname?: string;
};

async function archive(entries: ArchiveEntry[]): Promise<Buffer> {
  const pack = tarStream.pack();
  const output = streamToBuffer(pack.pipe(createGzip()));
  for (const entry of entries) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise<void>((resolve, reject) =>
      pack.entry({ name: entry.name, type: entry.type, linkname: entry.linkname }, entry.data ?? '', (err) =>
        err ? reject(err) : resolve()
      )
    );
  }
  pack.finalize();
  return output;
}

// The server keeps the uploaded bundle's nested source.tar.gz and returns it unchanged on download.
function serverDownload(bundle: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let source: Buffer | undefined;
    const extract = tarStream.extract();
    extract.on('entry', (header, stream, next) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: unknown) => chunks.push(chunk as Buffer));
      stream.on('end', () => {
        if (header.name === 'source.tar.gz') source = Buffer.concat(chunks);
        next();
      });
    });
    extract.on('finish', () => (source ? resolve(source) : reject(new Error('upload bundle has no source.tar.gz'))));
    extract.on('error', reject);
    extract.end(gunzipSync(bundle));
  });
}

describe('computeSourceBundle', () => {
  let tempDir: string;
  let appDir: string;

  beforeEach(async () => {
    tempDir = join(tmpdir(), `sdr-bundle-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    appDir = join(tempDir, 'force-app', 'computeApps', 'MyApp');
    await mkdir(appDir, { recursive: true });
    await writeFile(join(appDir, 'Procfile'), 'web: node index.js');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  describe('packageComputeBundle', () => {
    async function fileNames(bundle: { buffer: Buffer }): Promise<string[]> {
      const out = join(tempDir, `unpacked-${Math.random().toString(36).slice(2)}`);
      await unpackComputeBundle(await serverDownload(bundle.buffer), out);
      const { readdir } = fsPromises;
      return (await readdir(out)).sort();
    }

    it('rejects an app with no Procfile', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'spec');
      await rm(join(appDir, 'Procfile'));
      try {
        await packageComputeBundle(appDir, 'MyApp', tempDir);
        expect.fail('should reject a missing Procfile');
      } catch (err) {
        expect((err as { name: string }).name).to.equal('MissingProcfile');
        expect((err as Error).message).to.include('needs a Procfile');
      }
    });

    it('applies the project-root .forceignore as well as the app one', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'spec');
      await writeFile(join(appDir, 'a.py'), 'x');
      await writeFile(join(appDir, 'b.py'), 'x');
      await writeFile(join(appDir, 'c.py'), 'x');
      await writeFile(join(tempDir, '.forceignore'), 'force-app/computeApps/MyApp/a.py\n');
      await writeFile(join(appDir, '.forceignore'), 'b.py\n');
      const names = await fileNames(await packageComputeBundle(appDir, 'MyApp', tempDir));
      expect(names).to.deep.equal(['Procfile', 'api-spec.yaml', 'c.py']);
    });

    it('keeps Procfile even when a .forceignore matches it', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'spec');
      await writeFile(join(tempDir, '.forceignore'), 'Procfile\n**/Procfile\n');
      await writeFile(join(appDir, '.forceignore'), 'Procfile*\n');
      const names = await fileNames(await packageComputeBundle(appDir, 'MyApp', tempDir));
      expect(names).to.include('Procfile');
    });

    it('rejects a Procfile that is a directory', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'spec');
      await rm(join(appDir, 'Procfile'));
      await mkdir(join(appDir, 'Procfile'));
      try {
        await packageComputeBundle(appDir, 'MyApp', tempDir);
        expect.fail('should reject a Procfile directory');
      } catch (err) {
        expect((err as { name: string }).name).to.equal('MissingProcfile');
      }
    });

    it('ignores a .forceignore in a folder above the project root', async () => {
      const project = join(tempDir, 'nested-project');
      const nestedApp = join(project, 'force-app', 'computeApps', 'MyApp');
      await mkdir(nestedApp, { recursive: true });
      await writeFile(join(nestedApp, 'Procfile'), 'web: node index.js');
      await writeFile(join(nestedApp, 'api-spec.yaml'), 'spec');
      await writeFile(join(nestedApp, 'a.py'), 'x');
      // lives above the project root, so it must not apply
      await writeFile(join(tempDir, '.forceignore'), '**/a.py\n');
      const names = await fileNames(await packageComputeBundle(nestedApp, 'MyApp', project));
      expect(names).to.include('a.py');
    });

    it('keeps api-spec.yaml and project.toml even when the project .forceignore matches them', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'spec');
      await writeFile(join(appDir, 'project.toml'), 'x');
      await writeFile(join(tempDir, '.forceignore'), '**/*.yaml\n**/*.toml\n');
      const names = await fileNames(await packageComputeBundle(appDir, 'MyApp', tempDir));
      expect(names).to.include.members(['api-spec.yaml', 'project.toml']);
    });

    it('stops walking other directories once the source entry cap is exceeded', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'spec');
      const first = join(appDir, 'a');
      const later = join(appDir, 'z');
      await mkdir(first);
      await mkdir(later);
      await Promise.all(Array.from({ length: 1001 }, (_, i) => writeFile(join(first, `${i}.py`), 'x')));
      const readdir = sinon.spy(fsPromises, 'readdir');
      try {
        let error: Error | undefined;
        try {
          await packageComputeBundle(appDir, 'MyApp');
        } catch (err) {
          error = err as Error;
        }
        expect(error?.message).to.include('entry count limit');
        expect(readdir.getCalls().some(({ args }) => args[0] === later)).to.be.false;
      } finally {
        readdir.restore();
      }
    });

    it('rejects source entry count beyond the unpack limit', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'spec');
      await Promise.all(Array.from({ length: 1001 }, (_, i) => writeFile(join(appDir, `${i}.py`), 'x')));
      try {
        await packageComputeBundle(appDir, 'MyApp');
        expect.fail('should reject count');
      } catch (err) {
        expect((err as Error).message).to.include('entry count limit');
      }
    });

    it('accepts a source entry exactly at the per-entry limit', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'spec');
      await writeFile(join(appDir, 'large.py'), Buffer.alloc(16 * 1024 * 1024));
      const bundle = await packageComputeBundle(appDir, 'MyApp');
      await unpackComputeBundle(await serverDownload(bundle.buffer), join(tempDir, 'boundary-output'));
      expect(bundle.fileCount).to.equal(3);
    });

    it('rejects a source entry above the per-entry limit', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'spec');
      await writeFile(join(appDir, 'large.py'), Buffer.alloc(16 * 1024 * 1024 + 1));
      try {
        await packageComputeBundle(appDir, 'MyApp');
        expect.fail('should reject size');
      } catch (err) {
        expect((err as Error).message).to.include('entry size limit');
      }
    });

    it('rejects aggregate source entry bytes above the unpack limit', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'spec');
      await Promise.all([0, 1, 2].map((i) => writeFile(join(appDir, `${i}.py`), Buffer.alloc(14 * 1024 * 1024))));
      try {
        await packageComputeBundle(appDir, 'MyApp');
        expect.fail('should reject size');
      } catch (err) {
        expect((err as Error).message).to.include('total size limit');
      }
    });

    it('rejects an outer api-spec entry above the unpack per-entry limit', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), Buffer.alloc(16 * 1024 * 1024 + 1));
      try {
        await packageComputeBundle(appDir, 'MyApp');
        expect.fail('should reject outer entry size');
      } catch (err) {
        expect((err as Error).message).to.include('api-spec.yaml entry size limit');
      }
    });

    it('does not traverse dot-directories even when nested', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'spec');
      await mkdir(join(appDir, 'lib', '.hidden'), { recursive: true });
      await writeFile(join(appDir, 'lib', '.hidden', 'secret'), 'secret');
      await chmod(join(appDir, 'lib', '.hidden'), 0);
      try {
        const bundle = await packageComputeBundle(appDir, 'MyApp');
        expect(bundle.fileCount).to.equal(2);
      } finally {
        await chmod(join(appDir, 'lib', '.hidden'), 0o700);
      }
    });

    it('excludes dotfiles, VCS trees, and secrets without .forceignore', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'openapi: 3.0.0');
      await writeFile(join(appDir, 'main.py'), 'safe');
      await writeFile(join(appDir, '.env'), 'SECRET=1');
      await mkdir(join(appDir, '.git', 'objects'), { recursive: true });
      await writeFile(join(appDir, '.git', 'objects', 'secret'), 'secret');
      await mkdir(join(appDir, 'lib', '.hidden'), { recursive: true });
      await writeFile(join(appDir, 'lib', '.hidden', 'secret'), 'secret');

      const bundle = await packageComputeBundle(appDir, 'MyApp');
      expect(bundle.fileCount).to.equal(3);
      const output = join(tempDir, 'safe-output');
      await unpackComputeBundle(await serverDownload(bundle.buffer), output);
      expect(await readFile(join(output, 'main.py'), 'utf8')).to.equal('safe');
      for (const path of ['.env', '.git/objects/secret', 'lib/.hidden/secret']) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await access(join(output, path));
          expect.fail(`${path} should not be bundled`);
        } catch (err) {
          expect((err as NodeJS.ErrnoException).code).to.equal('ENOENT');
        }
      }
    });
    it('keeps .python-version and .gitignore through a deploy and retrieve round trip', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'openapi: 3.0.0');
      await writeFile(join(appDir, 'main.py'), 'safe');
      await writeFile(join(appDir, '.python-version'), '3.13\n');
      await writeFile(join(appDir, '.gitignore'), '__pycache__/\n');
      await writeFile(join(appDir, '.env'), 'SECRET=1');

      const bundle = await packageComputeBundle(appDir, 'MyApp');
      // Procfile, api-spec.yaml, main.py, .python-version and .gitignore; .env stays out.
      expect(bundle.fileCount).to.equal(5);
      const output = join(tempDir, 'dotfile-output');
      await unpackComputeBundle(await serverDownload(bundle.buffer), output);
      expect(await readFile(join(output, '.python-version'), 'utf8')).to.equal('3.13\n');
      expect(await readFile(join(output, '.gitignore'), 'utf8')).to.equal('__pycache__/\n');
      try {
        await access(join(output, '.env'));
        expect.fail('.env should not be bundled');
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).to.equal('ENOENT');
      }
    });

    it('keeps .python-version and .gitignore even when .forceignore ignores dotfiles', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'openapi: 3.0.0');
      await writeFile(join(appDir, '.forceignore'), '**/.*\n.python-version\n.gitignore\n');
      await writeFile(join(appDir, '.python-version'), '3.13\n');
      await writeFile(join(appDir, '.gitignore'), '__pycache__/\n');

      const bundle = await packageComputeBundle(appDir, 'MyApp');
      // Procfile, api-spec.yaml, .python-version and .gitignore.
      expect(bundle.fileCount).to.equal(4);
    });

    it('only keeps the allowed dotfiles at the app root', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'openapi: 3.0.0');
      await mkdir(join(appDir, 'lib'), { recursive: true });
      await writeFile(join(appDir, 'lib', '.python-version'), '3.13\n');
      await writeFile(join(appDir, '.npmrc'), '//registry:_authToken=secret');

      const bundle = await packageComputeBundle(appDir, 'MyApp');
      // Procfile and api-spec.yaml only.
      expect(bundle.fileCount).to.equal(2);
    });

    it('should package app directory into a bundle', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'openapi: 3.0.0\ninfo:\n  title: test');
      await writeFile(join(appDir, 'MyApp.computeApp-meta.xml'), '<ComputeApp/>');
      await writeFile(join(appDir, 'main.py'), 'print("hello")');
      await mkdir(join(appDir, 'lib'), { recursive: true });
      await writeFile(join(appDir, 'lib', 'utils.py'), 'def helper(): pass');

      const result = await packageComputeBundle(appDir, 'MyApp');

      expect(result.buffer).to.be.instanceOf(Buffer);
      expect(result.buffer.length).to.be.greaterThan(0);
      // Source files: Procfile, api-spec.yaml, main.py and lib/utils.py.
      expect(result.fileCount).to.equal(4);
    });

    it('should include build-critical files in source tar even when forceignored', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'openapi: 3.0.0');
      await writeFile(join(appDir, 'MyApp.computeApp-meta.xml'), '<ComputeApp/>');
      await writeFile(join(appDir, 'project.toml'), '[project]\nname = "test"');
      await writeFile(join(appDir, '.forceignore'), '*.log\n*.yaml\nproject.toml');
      await writeFile(join(appDir, 'main.py'), 'print("hello")');

      const result = await packageComputeBundle(appDir, 'MyApp');

      // Procfile, api-spec.yaml, project.toml and main.py.
      expect(result.fileCount).to.equal(4);

      const output = join(tempDir, 'build-critical-output');
      await unpackComputeBundle(await serverDownload(result.buffer), output);
      expect(await readFile(join(output, 'api-spec.yaml'), 'utf8')).to.equal('openapi: 3.0.0');
      expect(await readFile(join(output, 'project.toml'), 'utf8')).to.equal('[project]\nname = "test"');
    });

    it('should respect .forceignore patterns', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'openapi: 3.0.0');
      await writeFile(join(appDir, 'MyApp.computeApp-meta.xml'), '<ComputeApp/>');
      await writeFile(join(appDir, '.forceignore'), '*.log\n__pycache__/');
      await writeFile(join(appDir, 'main.py'), 'print("hello")');
      await writeFile(join(appDir, 'debug.log'), 'log entry');
      await mkdir(join(appDir, '__pycache__'), { recursive: true });
      await writeFile(join(appDir, '__pycache__', 'main.cpython.pyc'), 'bytecode');

      const result = await packageComputeBundle(appDir, 'MyApp');

      // Procfile, api-spec.yaml and main.py; the log and pycache files are ignored.
      expect(result.fileCount).to.equal(3);
    });
  });

  describe('unpackComputeBundle', () => {
    it('rejects an oversized compressed download buffer', async () => {
      try {
        await unpackComputeBundle(Buffer.alloc(40 * 1024 * 1024 + 1), join(tempDir, 'out'));
        expect.fail('should reject size');
      } catch (err) {
        expect((err as Error).message).to.include('size limit');
      }
    });

    it('rejects oversized decompressed gzip as a size limit', async () => {
      try {
        await unpackComputeBundle(gzipSync(Buffer.alloc(64 * 1024 * 1024 + 1)), join(tempDir, 'out'));
        expect.fail('should reject size');
      } catch (err) {
        expect((err as Error).message).to.include('size limit');
      }
    });

    it('rejects an oversized tar entry', async () => {
      const source = await archive([{ name: 'huge.py', data: Buffer.alloc(16 * 1024 * 1024 + 1) }]);
      try {
        await unpackComputeBundle(source, join(tempDir, 'out'));
        expect.fail('should reject size');
      } catch (err) {
        expect((err as Error).message).to.include('size limit');
      }
    });

    it('applies the source entry size limit even to a file named source.tar.gz', async () => {
      const source = await archive([{ name: 'source.tar.gz', data: Buffer.alloc(16 * 1024 * 1024 + 1) }]);
      try {
        await unpackComputeBundle(source, join(tempDir, 'out'));
        expect.fail('should reject size');
      } catch (err) {
        expect((err as Error).message).to.include('size limit');
      }
    });

    it('rejects aggregate tar entry bytes above the limit', async () => {
      const source = await archive([0, 1, 2].map((i) => ({ name: `${i}.py`, data: Buffer.alloc(16 * 1024 * 1024) })));
      try {
        await unpackComputeBundle(source, join(tempDir, 'out'));
        expect.fail('should reject size');
      } catch (err) {
        expect((err as Error).message).to.include('size limit');
      }
    });

    it('rejects an excessive tar entry count', async () => {
      const source = await archive(
        Array.from({ length: 1001 }, (_, i) => ({ name: `${i}.py`, data: Buffer.from('x') }))
      );
      try {
        await unpackComputeBundle(source, join(tempDir, 'out'));
        expect.fail('should reject count');
      } catch (err) {
        expect((err as Error).message).to.include('entry count limit');
      }
    });
    it('rejects an existing app and output file below a symlinked ancestor without overwriting outside', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'openapi: 3.0.0');
      await writeFile(join(appDir, 'main.py'), 'new');
      const bundle = await packageComputeBundle(appDir, 'MyApp');
      const outside = join(tempDir, 'outside');
      const outsideApp = join(outside, 'computeApps', 'MyApp');
      await mkdir(outsideApp, { recursive: true });
      await writeFile(join(outsideApp, 'api-spec.yaml'), 'original spec');
      await writeFile(join(outsideApp, 'main.py'), 'original source');
      const outputLink = join(tempDir, 'output-link');
      await symlink(outside, outputLink);

      let error: Error | undefined;
      try {
        await unpackComputeBundle(await serverDownload(bundle.buffer), join(outputLink, 'computeApps', 'MyApp'));
      } catch (err) {
        error = err as Error;
      }
      expect(error?.message).to.include('symlink');
      expect(await readFile(join(outsideApp, 'api-spec.yaml'), 'utf8')).to.equal('original spec');
      expect(await readFile(join(outsideApp, 'main.py'), 'utf8')).to.equal('original source');
    });

    it('rejects a symlinked app directory without writing outside', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'openapi: 3.0.0');
      await writeFile(join(appDir, 'main.py'), 'safe');
      const bundle = await packageComputeBundle(appDir, 'MyApp');
      const outside = join(tempDir, 'outside');
      await mkdir(outside);
      const output = join(tempDir, 'output-link');
      await symlink(outside, output);

      try {
        await unpackComputeBundle(await serverDownload(bundle.buffer), output);
        expect.fail('should reject symlinked output');
      } catch (err) {
        expect((err as Error).message).to.include('symlink');
      }
      try {
        await access(join(outside, 'api-spec.yaml'));
        expect.fail('should not write outside');
      } catch (err) {
        expect((err as Error).message).to.not.include('should not write outside');
      }
    });

    it('rejects an app directory below a symlinked ancestor without writing outside', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'openapi: 3.0.0');
      await writeFile(join(appDir, 'main.py'), 'safe');
      const bundle = await packageComputeBundle(appDir, 'MyApp');
      const outside = join(tempDir, 'outside');
      await mkdir(outside);
      const outputLink = join(tempDir, 'output-link');
      await symlink(outside, outputLink);
      const output = join(outputLink, 'computeApps', 'MyApp');

      try {
        await unpackComputeBundle(await serverDownload(bundle.buffer), output);
        expect.fail('should reject symlinked output ancestor');
      } catch (err) {
        expect((err as Error).message).to.include('symlink');
      }
      try {
        await access(join(outside, 'computeApps', 'MyApp', 'api-spec.yaml'));
        expect.fail('should not write outside');
      } catch (err) {
        expect((err as Error).message).to.not.include('should not write outside');
      }
    });

    it('rejects an existing symlinked nested source directory without writing outside', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'openapi: 3.0.0');
      await mkdir(join(appDir, 'lib'));
      await writeFile(join(appDir, 'lib', 'utils.py'), 'safe');
      const bundle = await packageComputeBundle(appDir, 'MyApp');
      const output = join(tempDir, 'output');
      const outside = join(tempDir, 'outside');
      await mkdir(output);
      await mkdir(outside);
      await symlink(outside, join(output, 'lib'));

      try {
        await unpackComputeBundle(await serverDownload(bundle.buffer), output);
        expect.fail('should reject symlinked child');
      } catch (err) {
        expect((err as Error).message).to.include('symlink');
      }
      try {
        await access(join(outside, 'utils.py'));
        expect.fail('should not write outside');
      } catch (err) {
        expect((err as Error).message).to.not.include('should not write outside');
      }
    });

    it('rejects a symlinked api-spec output without writing outside', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'openapi: 3.0.0');
      await writeFile(join(appDir, 'main.py'), 'safe');
      const bundle = await packageComputeBundle(appDir, 'MyApp');
      const output = join(tempDir, 'output');
      const outside = join(tempDir, 'outside-spec.yaml');
      await mkdir(output);
      await writeFile(outside, 'original');
      await symlink(outside, join(output, 'api-spec.yaml'));

      try {
        await unpackComputeBundle(await serverDownload(bundle.buffer), output);
        expect.fail('should reject symlinked api-spec');
      } catch (err) {
        expect((err as Error).message).to.include('symlink');
      }
      expect(await readFile(outside, 'utf8')).to.equal('original');
    });

    it('should round-trip pack and unpack', async () => {
      await writeFile(join(appDir, 'api-spec.yaml'), 'openapi: 3.0.0\ninfo:\n  title: test');
      await writeFile(join(appDir, 'MyApp.computeApp-meta.xml'), '<ComputeApp/>');
      await writeFile(join(appDir, 'main.py'), 'print("hello")');
      await mkdir(join(appDir, 'lib'), { recursive: true });
      await writeFile(join(appDir, 'lib', 'utils.py'), 'def helper(): pass');

      const packed = await packageComputeBundle(appDir, 'MyApp');

      const outputDir = join(tempDir, 'output');
      await mkdir(outputDir, { recursive: true });

      const unpacked = await unpackComputeBundle(await serverDownload(packed.buffer), outputDir);

      // Procfile, api-spec.yaml, main.py and lib/utils.py; the meta xml is never uploaded
      expect(unpacked.fileCount).to.equal(4);

      const apiSpec = await readFile(join(outputDir, 'api-spec.yaml'), 'utf8');
      expect(apiSpec).to.include('openapi: 3.0.0');

      const mainPy = await readFile(join(outputDir, 'main.py'), 'utf8');
      expect(mainPy).to.equal('print("hello")');

      const utilsPy = await readFile(join(outputDir, 'lib', 'utils.py'), 'utf8');
      expect(utilsPy).to.equal('def helper(): pass');
    });

    it('should throw on malformed bundle (not gzip)', async () => {
      try {
        await unpackComputeBundle(Buffer.from('not a gzip'), join(tempDir, 'out'));
        expect.fail('should have thrown');
      } catch (err) {
        expect((err as Error).message).to.include('not a valid gzip archive');
      }
    });

    it('should throw on an archive with no files', async () => {
      try {
        await unpackComputeBundle(await archive([]), join(tempDir, 'out'));
        expect.fail('should have thrown');
      } catch (err) {
        expect((err as Error).message).to.include('archive contains no files');
      }
    });

    it('unpacks a source archive without api-spec.yaml', async () => {
      const output = join(tempDir, 'out');
      const unpacked = await unpackComputeBundle(
        await archive([{ name: 'main.py', data: Buffer.from('print("hello")') }]),
        output
      );
      expect(unpacked.fileCount).to.equal(1);
      expect(await readFile(join(output, 'main.py'), 'utf8')).to.equal('print("hello")');
    });

    it('skips directory entries from a system tar archive', async () => {
      const output = join(tempDir, 'out');
      const unpacked = await unpackComputeBundle(
        await archive([
          { name: './', type: 'directory' },
          { name: './api-spec.yaml', data: Buffer.from('spec') },
          { name: './lib/', type: 'directory' },
          { name: './lib/utils.py', data: Buffer.from('def helper(): pass') },
        ]),
        output
      );
      expect(unpacked.fileCount).to.equal(2);
      expect(await readFile(join(output, 'api-spec.yaml'), 'utf8')).to.equal('spec');
      expect(await readFile(join(output, 'lib', 'utils.py'), 'utf8')).to.equal('def helper(): pass');
    });

    for (const type of ['symlink', 'link'] as const) {
      it(`rejects ${type} entries without writing files`, async () => {
        const output = join(tempDir, 'out');
        try {
          await unpackComputeBundle(
            await archive([
              { name: 'main.py', data: Buffer.from('safe') },
              { name: 'passwd', type, linkname: '/etc/passwd' },
            ]),
            output
          );
          expect.fail('should reject link entry');
        } catch (err) {
          expect((err as Error).message).to.include(`unsupported ${type} entry "passwd"`);
        }
        try {
          await access(output);
          expect.fail('should not create output');
        } catch (err) {
          expect((err as NodeJS.ErrnoException).code).to.equal('ENOENT');
        }
      });
    }

    it('rejects a tar-slip entry before writing any other entry', async () => {
      const output = join(tempDir, 'out');
      try {
        await unpackComputeBundle(
          await archive([
            { name: 'main.py', data: Buffer.from('safe') },
            { name: '../escape.py', data: Buffer.from('malicious') },
          ]),
          output
        );
        expect.fail('should reject tar-slip');
      } catch (err) {
        expect((err as Error).message).to.include('unsafe entry path');
      }
      try {
        await access(join(output, 'main.py'));
        expect.fail('should not write main.py');
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).to.equal('ENOENT');
      }
    });

    it('should reject tar-slip entries', async () => {
      const source = await archive([{ name: '../../../etc/passwd', data: Buffer.from('malicious') }]);

      const outputDir = join(tempDir, 'tar-slip-test');
      await mkdir(outputDir, { recursive: true });

      try {
        await unpackComputeBundle(source, outputDir);
        expect.fail('should have thrown');
      } catch (err) {
        expect((err as Error).message).to.include('unsafe entry path');
      }
    });
  });
});
