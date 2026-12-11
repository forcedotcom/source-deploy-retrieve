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
import * as os from 'node:os';
import * as path from 'node:path';
import { expect } from 'chai';
import { ComponentSetBuilder } from '../../../src/collections/componentSetBuilder';
import { MetadataConverter } from '../../../src/convert/metadataConverter';
import { RegistryAccess } from '../../../src/registry/registryAccess';

/**
 * CHARACTERIZATION TESTS: these record what SDR does today so a rewrite has to either match it or change it on purpose.
 * They are not statements that the behavior is desirable.  If a scenario is marked "(decision pending)",
 * changing the behavior is allowed, but whoever does it must update the test and explain why in the PR.
 */
const NS = 'xmlns="http://soap.sforce.com/2006/04/metadata"';
const apexMeta = (apiVersion: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<ApexClass ${NS}>\n    <apiVersion>${apiVersion}</apiVersion>\n    <status>Active</status>\n</ApexClass>\n`;

const write = async (file: string, content: string): Promise<void> => {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, content);
};

/** every file (relative, posix) with its content, so a test can assert the exact filesystem result */
const inventory = async (dir: string): Promise<Record<string, string>> => {
  if (!fs.existsSync(dir)) return {};
  const ents = await fs.promises.readdir(dir, { recursive: true, withFileTypes: true });
  const files = await Promise.all(
    ents
      .filter((e) => e.isFile())
      .map(async (e) => {
        const full = path.join(e.parentPath, e.name);
        return [path.relative(dir, full).split(path.sep).join('/'), await fs.promises.readFile(full, 'utf8')] as const;
      })
  );
  return Object.fromEntries(files.sort(([a], [b]) => a.localeCompare(b)));
};

const project = async (packageDirectories: string[]): Promise<string> => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sdr-characterize-'));
  await write(
    path.join(dir, 'sfdx-project.json'),
    JSON.stringify({
      packageDirectories: packageDirectories.map((p, i) => ({ path: p, default: i === 0 })),
      sourceApiVersion: '60.0',
    })
  );
  return dir;
};

const convertToMetadata = async (dir: string, sourcepath: string[], outputDirectory: string): Promise<void> => {
  const cs = await ComponentSetBuilder.build({ sourcepath: sourcepath.map((p) => path.join(dir, p)), projectDir: dir });
  await new MetadataConverter(new RegistryAccess(undefined, dir)).convert(cs, 'metadata', {
    type: 'directory',
    outputDirectory,
    genUniqueDir: false,
  });
};

describe('characterization of current behavior', () => {
  let dir: string;
  afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  describe('the same component in several package directories', () => {
    for (const order of [
      ['first', 'second'],
      ['second', 'first'],
    ]) {
      it(`the LAST package directory wins when packageDirectories is ${order.join(' then ')}`, async () => {
        dir = await project(order);
        await Promise.all(
          order.flatMap((pkg) => [
            write(path.join(dir, pkg, 'classes', 'Dup.cls'), `// ${pkg}`),
            write(path.join(dir, pkg, 'classes', 'Dup.cls-meta.xml'), apexMeta('60.0')),
          ])
        );
        const out = path.join(dir, 'mdapi');
        await convertToMetadata(dir, order, out);
        const files = await inventory(out);
        expect(Object.keys(files)).to.deep.equal(['classes/Dup.cls', 'classes/Dup.cls-meta.xml', 'package.xml']);
        expect(files['classes/Dup.cls']).to.equal(`// ${order[order.length - 1]}`);
      });
    }
  });

  describe('retrieving over existing source', () => {
    it('replaces content files of retrieved components and leaves unrelated local files alone', async () => {
      dir = await project(['force-app']);
      const cls = path.join(dir, 'force-app', 'main', 'default', 'classes');
      await write(path.join(cls, 'Kept.cls'), 'OLD kept');
      await write(path.join(cls, 'Kept.cls-meta.xml'), apexMeta('1.0'));
      await write(path.join(cls, 'Unrelated.cls'), 'unrelated');
      await write(path.join(cls, 'Unrelated.cls-meta.xml'), apexMeta('1.0'));
      await write(path.join(dir, 'force-app', 'notes.txt'), 'not metadata');
      const mdapi = path.join(dir, 'mdapi');
      await write(path.join(mdapi, 'classes', 'Kept.cls'), 'NEW kept');
      await write(path.join(mdapi, 'classes', 'Kept.cls-meta.xml'), apexMeta('60.0'));
      await write(
        path.join(mdapi, 'package.xml'),
        `<?xml version="1.0" encoding="UTF-8"?>\n<Package ${NS}>\n    <types>\n        <members>Kept</members>\n        <name>ApexClass</name>\n    </types>\n    <version>60.0</version>\n</Package>\n`
      );
      const before = await inventory(path.join(dir, 'force-app'));

      const retrieved = await ComponentSetBuilder.build({ sourcepath: [mdapi], projectDir: dir });
      const mergeWith = (
        await ComponentSetBuilder.build({ sourcepath: [path.join(dir, 'force-app')], projectDir: dir })
      ).getSourceComponents();
      await new MetadataConverter(new RegistryAccess(undefined, dir)).convert(retrieved, 'source', {
        type: 'merge',
        mergeWith,
        defaultDirectory: path.join(dir, 'force-app', 'main', 'default'),
      });

      const after = await inventory(path.join(dir, 'force-app'));
      // exactly one file's content changes (the retrieved class and its meta), everything else is byte-identical
      expect(Object.keys(after)).to.deep.equal(Object.keys(before));
      const changed = Object.keys(after).filter((f) => after[f] !== before[f]);
      expect(changed).to.deep.equal(['main/default/classes/Kept.cls', 'main/default/classes/Kept.cls-meta.xml']);
      expect(after['main/default/classes/Kept.cls']).to.equal('NEW kept');
      expect(after['notes.txt']).to.equal('not metadata');
    });
  });

  describe('malformed input', () => {
    // Malformed metadata XML: how SDR handles each kind of breakage TODAY.  The parser is lenient and the validator only runs
    // after the parser throws, so most malformed files are converted without any error.  Changing any row (for example
    // to make SDR reject truncated files) is allowed, but it is an intentional behavior change: update the row and say why.
    const field = (body: string): string => `<CustomField ${NS}><fullName>Bad__c</fullName>${body}`;
    const object = (fields: string): string =>
      `<?xml version="1.0" encoding="UTF-8"?>\n<CustomObject ${NS}>\n    <fields>${fields}</fields>\n</CustomObject>\n`;
    const accepted: Array<{ name: string; xml: string; fields: string }> = [
      {
        name: 'truncated in the middle of a value (the value is lost)',
        xml: field('<label>x'),
        fields: '\n        <fullName>Bad__c</fullName>\n        <label></label>\n    ',
      },
      {
        name: 'truncated right after an opening tag',
        xml: field('<label>'),
        fields: '\n        <fullName>Bad__c</fullName>\n        <label></label>\n    ',
      },
      { name: 'only the root opening tag (all content lost)', xml: `<CustomField ${NS}>`, fields: '' },
      {
        name: 'mismatched closing tag (later content lost)',
        xml: field('</Wrong><label>L</label></CustomField>'),
        fields: '\n        <fullName>Bad__c</fullName>\n    ',
      },
      {
        name: 'root element never closed (content kept)',
        xml: field('<label>L</label>'),
        fields: '\n        <fullName>Bad__c</fullName>\n        <label>L</label>\n    ',
      },
      {
        name: 'inner element never closed (content kept)',
        xml: field('<label>L</CustomField>'),
        fields: '\n        <fullName>Bad__c</fullName>\n        <label>L</label>\n    ',
      },
      {
        name: 'bare ampersand in text (written back escaped)',
        xml: field('<label>a & b</label></CustomField>'),
        fields: '\n        <fullName>Bad__c</fullName>\n        <label>a &amp; b</label>\n    ',
      },
      {
        name: 'unquoted attribute (attribute dropped)',
        xml: `<CustomField ${NS}><fullName a=1>Bad__c</fullName></CustomField>`,
        fields: '\n        <fullName>Bad__c</fullName>\n    ',
      },
      {
        name: 'a second root element (ignored)',
        xml: `${field('</CustomField>')}<Other/>`,
        fields: '\n        <fullName>Bad__c</fullName>\n    ',
      },
    ];
    for (const { name, xml, fields } of accepted) {
      it(`(decision pending) accepts without error: ${name}`, async () => {
        dir = await project(['force-app']);
        await write(
          path.join(dir, 'force-app', 'main', 'default', 'objects', 'Account', 'fields', 'Bad__c.field-meta.xml'),
          xml
        );
        const out = path.join(dir, 'mdapi');
        await convertToMetadata(dir, ['force-app'], out);
        const files = await inventory(out);
        expect(Object.keys(files)).to.deep.equal(['objects/Account.object', 'package.xml']);
        expect(files['objects/Account.object']).to.equal(object(fields));
        expect(files['package.xml']).to.include('<members>Account.Bad__c</members>');
      });
    }

    for (const [name, xml, detail] of [
      ['an empty file', '', 'Start tag expected'],
      ['text that is not XML', 'hello world', "char 'h' is not expected"],
    ]) {
      it(`fails with the file path and parser detail, leaving a partial package.xml: ${name}`, async () => {
        dir = await project(['force-app']);
        const file = path.join(
          dir,
          'force-app',
          'main',
          'default',
          'objects',
          'Account',
          'fields',
          'Bad__c.field-meta.xml'
        );
        await write(file, xml);
        let error: Error | undefined;
        try {
          await convertToMetadata(dir, ['force-app'], path.join(dir, 'mdapi'));
        } catch (e) {
          error = e as Error;
        }
        expect(error, 'conversion must fail').to.be.instanceOf(Error);
        expect(error!.name).to.equal('LibraryError');
        expect(error!.message).to.include(file);
        expect(error!.message).to.include(detail);
        // (decision pending) a failed conversion still leaves a package.xml that lists the component which never converted
        const left = await inventory(path.join(dir, 'mdapi'));
        expect(Object.keys(left)).to.deep.equal(['package.xml']);
        expect(left['package.xml']).to.include('<members>Account.Bad__c</members>');
      });
    }

    it('a source path that does not exist fails and creates no output', async () => {
      dir = await project(['force-app']);
      let error: Error | undefined;
      try {
        await ComponentSetBuilder.build({ sourcepath: [path.join(dir, 'does-not-exist')], projectDir: dir });
      } catch (e) {
        error = e as Error;
      }
      expect(error, 'build must fail').to.be.instanceOf(Error);
      expect(error!.message).to.include(path.join(dir, 'does-not-exist'));
      expect(await inventory(path.join(dir, 'mdapi'))).to.deep.equal({});
    });
  });
});
