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
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { expect } from 'chai';
import { createSandbox } from 'sinon';
import { Lifecycle } from '@salesforce/core/lifecycle';
import { ComponentSet, MetadataConverter, RegistryAccess } from '../../src';

const TYPE = 'CustomObject.PilotAIGeneratedDescriptionEnrichment';
const DIR = 'aiGeneratedDescriptions';
const FILES: Record<string, string> = {
  'Foo__c.aigenerateddescription': `<${TYPE}>\n  <description>object</description>\n</${TYPE}>\n`,
  'Foo__c.Bar__c.aigenerateddescription': `<${TYPE}>\n  <description>field</description>\n</${TYPE}>\n`,
};

const registry = new RegistryAccess();
const listDir = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);

describe('enrichment convert', () => {
  const sandbox = createSandbox();
  let root: string;
  let project: string;

  const writeSource = (files = FILES): void => {
    const dir = join(project, 'main', 'default', 'objects', 'Foo__c', 'enrichments', DIR);
    mkdirSync(dir, { recursive: true });
    Object.entries(files).forEach(([name, content]) => writeFileSync(join(dir, name), content));
  };
  const toMdapi = async (out: string): Promise<string> => {
    const { packagePath } = await new MetadataConverter(registry).convert(
      ComponentSet.fromSource({ fsPaths: [project], registry }),
      'metadata',
      { type: 'directory', outputDirectory: out }
    );
    return packagePath as string;
  };
  const toSource = async (mdapi: string, out: string): Promise<string> => {
    const { packagePath } = await new MetadataConverter(registry).convert(
      ComponentSet.fromSource({ fsPaths: [mdapi], registry }),
      'source',
      { type: 'directory', outputDirectory: out }
    );
    return packagePath as string;
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'enrichment-convert-'));
    project = join(root, 'project');
  });
  afterEach(() => {
    sandbox.restore();
    rmSync(root, { recursive: true, force: true });
  });

  it('source to mdapi writes flat files with the content unchanged and lists them in package.xml', async () => {
    writeSource();
    const mdapi = await toMdapi(join(root, 'mdapi'));
    const flatDir = join(mdapi, 'objects', 'enrichments', DIR);
    expect(listDir(flatDir)).to.deep.equal(Object.keys(FILES).sort());
    Object.entries(FILES).forEach(([name, content]) => {
      expect(readFileSync(join(flatDir, name), 'utf8')).to.equal(content);
    });
    const packageXml = readFileSync(join(mdapi, 'package.xml'), 'utf8');
    expect(packageXml).to.include(`<name>${TYPE}</name>`);
    expect(packageXml).to.include('<members>Foo__c</members>');
    expect(packageXml).to.include('<members>Foo__c.Bar__c</members>');
    expect(packageXml.match(/<members>/g)).to.have.length(2);
  });

  it('a wildcard member expands to every enrichment in the project', () => {
    writeSource();
    const names = ComponentSet.fromSource({
      fsPaths: [project],
      registry,
      include: new ComponentSet([{ type: registry.getTypeByName(TYPE), fullName: ComponentSet.WILDCARD }], registry),
    })
      .getSourceComponents()
      .toArray()
      .map((c) => c.fullName)
      .sort();
    expect(names).to.deep.equal(['Foo__c', 'Foo__c.Bar__c']);
  });

  it('mdapi to source writes the object folder layout with no -meta.xml', async () => {
    writeSource();
    const mdapi = await toMdapi(join(root, 'mdapi'));
    const source = await toSource(mdapi, join(root, 'source'));
    const dir = join(source, 'main', 'default', 'objects', 'Foo__c', 'enrichments', DIR);
    expect(listDir(dir)).to.deep.equal(Object.keys(FILES).sort());
  });

  it('a round trip leaves every file byte-identical', async () => {
    writeSource();
    const source = await toSource(await toMdapi(join(root, 'mdapi')), join(root, 'source'));
    const dir = join(source, 'main', 'default', 'objects', 'Foo__c', 'enrichments', DIR);
    Object.entries(FILES).forEach(([name, content]) => {
      expect(readFileSync(join(dir, name), 'utf8')).to.equal(content);
    });
  });

  it('converts a payload with only enrichment files and no target object', async () => {
    writeSource();
    const mdapi = await toMdapi(join(root, 'mdapi'));
    expect(readFileSync(join(mdapi, 'package.xml'), 'utf8')).to.not.include('<name>CustomObject</name>');
  });

  it('keeps enrichments out of the object when the object is in the same project', async () => {
    writeSource();
    const objectDir = join(project, 'main', 'default', 'objects', 'Foo__c');
    writeFileSync(
      join(objectDir, 'Foo__c.object-meta.xml'),
      '<?xml version="1.0" encoding="UTF-8"?>\n<CustomObject xmlns="http://soap.sforce.com/2006/04/metadata">\n  <label>Foo</label>\n</CustomObject>\n'
    );
    const mdapi = await toMdapi(join(root, 'mdapi'));
    expect(listDir(join(mdapi, 'objects', 'enrichments', DIR))).to.deep.equal(Object.keys(FILES).sort());
    expect(existsSync(join(mdapi, 'objects', 'Foo__c.object'))).to.equal(true);
    expect(readFileSync(join(mdapi, 'package.xml'), 'utf8')).to.include('<name>CustomObject</name>');
  });

  it('writes into the existing file when merging', async () => {
    writeSource();
    const mdapi = await toMdapi(join(root, 'mdapi'));
    const flat = join(mdapi, 'objects', 'enrichments', DIR, 'Foo__c.aigenerateddescription');
    const updated = `<${TYPE}>\n  <description>changed</description>\n</${TYPE}>\n`;
    writeFileSync(flat, updated);
    await new MetadataConverter(registry).convert(ComponentSet.fromSource({ fsPaths: [mdapi], registry }), 'source', {
      type: 'merge',
      mergeWith: ComponentSet.fromSource({ fsPaths: [project], registry }).getSourceComponents(),
      defaultDirectory: join(project, 'main', 'default'),
      forceIgnoredPaths: new Set<string>(),
    });
    const dir = join(project, 'main', 'default', 'objects', 'Foo__c', 'enrichments', DIR);
    expect(readFileSync(join(dir, 'Foo__c.aigenerateddescription'), 'utf8')).to.equal(updated);
    expect(listDir(dir)).to.deep.equal(Object.keys(FILES).sort());
    expect(existsSync(join(project, 'main', 'default', 'objects', 'enrichments'))).to.equal(false);
  });

  it('does not warn that the file is already in metadata format', async () => {
    writeSource();
    const emitWarning = sandbox.stub(Lifecycle.prototype, 'emitWarning').resolves();
    await toMdapi(join(root, 'mdapi'));
    expect(emitWarning.args.filter(([w]) => w.includes('metadata format'))).to.deep.equal([]);
  });
});
