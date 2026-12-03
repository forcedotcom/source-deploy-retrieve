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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'chai';
import { createSandbox, SinonStub } from 'sinon';
import { Lifecycle } from '@salesforce/core/lifecycle';
import {
  ComponentSet,
  ComponentSetBuilder,
  DestructiveChangesType,
  MetadataApiDeploy,
  RegistryAccess,
  SourceComponent,
  VirtualTreeContainer,
} from '../../src';
import { expandD360ComponentSet, resolveDataspaceQualifiedComponents } from '../../src/collections/d360Dependencies';

type Ref = { componentType: string; name: string; dataspaceName?: string };

const D360_DIR = join('force-app', 'd360');

const component = (
  componentType: string,
  componentName: string,
  dataspaceName?: string,
  deploysWith: Ref[] = []
): Array<{ name: string; data: Buffer }> => [
  { name: `${componentName}.json`, data: Buffer.from('{}') },
  {
    name: `${componentName}.meta.json`,
    data: Buffer.from(JSON.stringify({ componentType, componentName, dataspaceName, deploysWith })),
  },
];

const members = (set: ComponentSet): string[] =>
  set
    .getSourceComponents()
    .toArray()
    .map((c) => `${c.type.name}:${c.fullName}`)
    .sort();

describe('expandD360ComponentSet', () => {
  const registry = new RegistryAccess();

  // A Data Lake Object outside any dataspace, a member of two dataspaces. Its DataspaceMember shares its name.
  const tree = new VirtualTreeContainer([
    { dirPath: 'force-app', children: ['d360'] },
    { dirPath: D360_DIR, children: ['dataLakeObjects', 'dataStreams', 'dataspace'] },
    {
      dirPath: join(D360_DIR, 'dataLakeObjects'),
      children: [
        ...component('DataLakeObject', 'myDlo__dll', undefined, [
          { componentType: 'DataspaceMember', name: 'myDlo__dll' },
          { componentType: 'DataModelObject', name: 'myDmo__dlm' },
        ]),
        ...component('DataLakeObject', 'pinnedDlo__dll', undefined, [
          { componentType: 'DataModelObject', name: 'myDmo__dlm', dataspaceName: 'other' },
        ]),
        // Retrieved once per dataspace, so its sidecar names the peers of both.
        ...component('DataLakeObject', 'sharedDlo__dll', undefined, [
          { componentType: 'DataModelObject', name: 'myDmo__dlm', dataspaceName: 'default' },
          { componentType: 'DataModelObject', name: 'myDmo__dlm', dataspaceName: 'other' },
        ]),
        // Names a file whose sidecar is for another component.
        ...component('DataLakeObject', 'strayDlo__dll', undefined, [
          { componentType: 'DataModelObject', name: 'strayDmo__dlm', dataspaceName: 'default' },
        ]),
      ],
    },
    {
      dirPath: join(D360_DIR, 'dataStreams'),
      children: [
        ...component('DataStream', 'myStream', undefined, [{ componentType: 'DataLakeObject', name: 'myDlo__dll' }]),
        // The server names the DLO with the dataspace the stream uses it in, though the DLO is stored bare.
        ...component('DataStream', 'pinnedStream', undefined, [
          { componentType: 'DataLakeObject', name: 'myDlo__dll', dataspaceName: 'default' },
        ]),
      ],
    },
    { dirPath: join(D360_DIR, 'dataspace'), children: ['default', 'other'] },
    ...['default', 'other'].flatMap((ds) => [
      { dirPath: join(D360_DIR, 'dataspace', ds), children: ['dataspaceMembers', 'dataModelObjects'] },
      {
        dirPath: join(D360_DIR, 'dataspace', ds, 'dataspaceMembers'),
        children: component('DataspaceMember', 'myDlo__dll', ds),
      },
      {
        dirPath: join(D360_DIR, 'dataspace', ds, 'dataModelObjects'),
        children: [
          ...component('DataModelObject', 'myDmo__dlm', ds),
          // Stored as strayDmo__dlm, with the sidecar of otherDmo__dlm.
          ...component('DataModelObject', 'otherDmo__dlm', ds).map((file) => ({
            ...file,
            name: file.name.replace('otherDmo__dlm', 'strayDmo__dlm'),
          })),
        ],
      },
    ]),
  ]);
  const full = ComponentSet.fromSource({ fsPaths: ['force-app'], tree, registry });

  const expand = (member: string): ComponentSet => {
    const [type, fullName] = member.split(':');
    const requested = new ComponentSet([], registry);
    requested.add(full.getSourceComponents({ fullName, type: registry.getTypeByName(type) }).first()!);
    return expandD360ComponentSet(requested, registry);
  };

  // Mirrors what the builder produces for `DataLakeObject:<dataspace>.myDlo__dll`: the requested name,
  // plus the local component without a manifest entry of its own.
  const expandInDataspaces = (...dataspaces: string[]): ComponentSet => {
    const type = registry.getTypeByName('DataLakeObject');
    const requested = new ComponentSet([], registry);
    dataspaces.forEach((ds) => requested.add({ type, fullName: `${ds}.myDlo__dll` }));
    requested.addWithoutManifestEntry(full.getSourceComponents({ type, fullName: 'myDlo__dll' }).first()!);
    return expandD360ComponentSet(requested, registry);
  };

  it('should tell apart components of different types that share a name', () => {
    expect(members(expand('DataLakeObject:myDlo__dll'))).to.include.members([
      'DataLakeObject:myDlo__dll',
      'DataspaceMember:default.myDlo__dll',
    ]);
  });

  it('should pull peers from every dataspace for a component outside any dataspace', () => {
    expect(members(expand('DataLakeObject:myDlo__dll'))).to.deep.equal([
      'DataLakeObject:myDlo__dll',
      'DataModelObject:default.myDmo__dlm',
      'DataModelObject:other.myDmo__dlm',
      'DataspaceMember:default.myDlo__dll',
      'DataspaceMember:other.myDlo__dll',
    ]);
  });

  it('should list only the requested component in the manifest', async () => {
    expect((await expand('DataLakeObject:myDlo__dll').getObject()).Package.types).to.deep.equal([
      { name: 'DataLakeObject', members: ['myDlo__dll'] },
    ]);
  });

  it('should pull a peer only from the dataspace its reference names', () => {
    expect(members(expand('DataLakeObject:pinnedDlo__dll'))).to.deep.equal([
      'DataLakeObject:pinnedDlo__dll',
      'DataModelObject:other.myDmo__dlm',
    ]);
  });

  it('should pull peers only from the requested dataspace', () => {
    expect(members(expandInDataspaces('default'))).to.deep.equal([
      'DataLakeObject:myDlo__dll',
      'DataModelObject:default.myDmo__dlm',
      'DataspaceMember:default.myDlo__dll',
    ]);
  });

  it('should skip peers named for another dataspace than the requested one', () => {
    const type = registry.getTypeByName('DataLakeObject');
    const requested = new ComponentSet([], registry);
    requested.add({ type, fullName: 'default.sharedDlo__dll' });
    requested.addWithoutManifestEntry(full.getSourceComponents({ type, fullName: 'sharedDlo__dll' }).first()!);

    expect(members(expandD360ComponentSet(requested, registry))).to.deep.equal([
      'DataLakeObject:sharedDlo__dll',
      'DataModelObject:default.myDmo__dlm',
    ]);
  });

  it('should send the sidecar with only the peers of the requested dataspace', () => {
    const type = registry.getTypeByName('DataLakeObject');
    const requested = new ComponentSet([], registry);
    requested.add({ type, fullName: 'default.sharedDlo__dll' });
    requested.addWithoutManifestEntry(full.getSourceComponents({ type, fullName: 'sharedDlo__dll' }).first()!);

    const dlo = expandD360ComponentSet(requested, registry)
      .getSourceComponents({ type, fullName: 'sharedDlo__dll' })
      .first()!;
    const sidecar = dlo.content!.replace(/\.json$/, '.meta.json');
    const parse = (data: Buffer): { deploysWith: Array<{ dataspaceName?: string }> } =>
      JSON.parse(data.toString()) as { deploysWith: Array<{ dataspaceName?: string }> };

    expect(parse(dlo.tree.readFileSync(sidecar)).deploysWith.map((ref) => ref.dataspaceName)).to.deep.equal([
      'default',
    ]);
    expect(
      parse(full.getSourceComponents({ type, fullName: 'sharedDlo__dll' }).first()!.tree.readFileSync(sidecar))
        .deploysWith
    ).to.have.length(2);
  });

  it('should send the sidecar as is for a component requested by its bare name', () => {
    const type = registry.getTypeByName('DataLakeObject');
    const original = full.getSourceComponents({ type, fullName: 'sharedDlo__dll' }).first()!;
    const requested = new ComponentSet([original], registry);

    expect(
      expandD360ComponentSet(requested, registry).getSourceComponents({ type, fullName: 'sharedDlo__dll' }).first()
    ).to.equal(original);
  });

  it('should pull peers from each requested dataspace', () => {
    expect(members(expandInDataspaces('default', 'other'))).to.have.length(5);
  });

  it('should list the dataspace-qualified name in the manifest', async () => {
    expect((await expandInDataspaces('default').getObject()).Package.types).to.deep.equal([
      { name: 'DataLakeObject', members: ['default.myDlo__dll'] },
    ]);
  });

  describe('the set it is given', () => {
    // Resolved again for each test, since marking a component for delete changes the component itself.
    const resolveOne = (type: string, fullName: string): SourceComponent =>
      ComponentSet.fromSource({ fsPaths: ['force-app'], tree, registry })
        .getSourceComponents({ type: registry.getTypeByName(type), fullName })
        .first()!;
    const dlo = (): SourceComponent => resolveOne('DataLakeObject', 'myDlo__dll');
    const dmo = (dataspace: string): SourceComponent => resolveOne('DataModelObject', `${dataspace}.myDmo__dlm`);

    it('should add the peers to it and keep its versions and other members', async () => {
      const requested = new ComponentSet([dlo(), { type: 'ApexClass', fullName: '*' }], registry);
      requested.apiVersion = '68.0';
      requested.sourceApiVersion = '67.0';

      const expanded = expandD360ComponentSet(requested, registry);

      expect(expanded).to.equal(requested);
      expect(expanded.apiVersion).to.equal('68.0');
      expect(expanded.sourceApiVersion).to.equal('67.0');
      expect(members(expanded)).to.have.length(5);
      expect((await expanded.getObject()).Package).to.deep.include({
        types: [
          { name: 'ApexClass', members: ['*'] },
          { name: 'DataLakeObject', members: ['myDlo__dll'] },
        ],
        version: '67.0',
      });
    });

    it('should keep a component marked for delete as a delete, without its peers', async () => {
      const requested = new ComponentSet([], registry);
      requested.add(dlo(), DestructiveChangesType.POST);

      const expanded = expandD360ComponentSet(requested, registry);

      expect(members(expanded)).to.deep.equal(['DataLakeObject:myDlo__dll']);
      expect((await expanded.getObject(DestructiveChangesType.POST)).Package.types).to.deep.equal([
        { name: 'DataLakeObject', members: ['myDlo__dll'] },
      ]);
      expect((await expanded.getObject()).Package.types).to.be.empty;
    });

    it('should leave a peer marked for delete as a delete', () => {
      const requested = new ComponentSet([dlo()], registry);
      requested.add(dmo('other'), DestructiveChangesType.POST);

      const expanded = expandD360ComponentSet(requested, registry);

      expect(
        expanded
          .getSourceComponents()
          .toArray()
          .filter((c) => c.isMarkedForDelete())
          .map((c) => c.fullName)
      ).to.deep.equal(['other.myDmo__dlm']);
      expect(members(expanded)).to.include('DataModelObject:default.myDmo__dlm');
    });
  });

  const expandStream = (name: string): ComponentSet => {
    const type = registry.getTypeByName('DataStream');
    const requested = new ComponentSet([{ type, fullName: `default.${name}` }], registry);
    requested.addWithoutManifestEntry(full.getSourceComponents({ type, fullName: name }).first()!);
    return expandD360ComponentSet(requested, registry);
  };

  it('should pull the Data Lake Object of a data stream and its closure', () => {
    expect(members(expandStream('myStream'))).to.deep.equal([
      'DataLakeObject:myDlo__dll',
      'DataModelObject:default.myDmo__dlm',
      'DataStream:myStream',
      'DataspaceMember:default.myDlo__dll',
    ]);
  });

  it('should pull a Data Lake Object a data stream references with a dataspace, though the DLO is stored bare', () => {
    expect(members(expandStream('pinnedStream'))).to.deep.equal([
      'DataLakeObject:myDlo__dll',
      'DataModelObject:default.myDmo__dlm',
      'DataStream:pinnedStream',
      'DataspaceMember:default.myDlo__dll',
    ]);
  });

  it('should not pull a file whose sidecar is for another component', () => {
    expect(members(expand('DataLakeObject:strayDlo__dll'))).to.deep.equal(['DataLakeObject:strayDlo__dll']);
  });

  describe('a peer it does not find', () => {
    const sandbox = createSandbox();
    let emitWarning: SinonStub;

    beforeEach(() => {
      emitWarning = sandbox.stub(Lifecycle.prototype, 'emitWarning').resolves();
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('should warn that the deploy does not include it', () => {
      expand('DataLakeObject:strayDlo__dll');

      expect(emitWarning.calledOnce).to.equal(true);
      expect(emitWarning.firstCall.args[0]).to.equal(
        `DataLakeObject:strayDlo__dll deploys together with DataModelObject:default.strayDmo__dlm, but that component wasn't found in ${D360_DIR}, so the deploy doesn't include it. Components that deploy together are only looked up in the same d360 folder.`
      );
    });

    it('should warn once when the same set is expanded again', () => {
      expandD360ComponentSet(expand('DataLakeObject:strayDlo__dll'), registry);

      expect(emitWarning.calledOnce).to.equal(true);
    });

    it('should not warn when every peer is found', () => {
      expand('DataLakeObject:myDlo__dll');

      expect(emitWarning.called).to.equal(false);
    });

    it('should not warn about a peer named for a dataspace that was not requested', () => {
      const type = registry.getTypeByName('DataLakeObject');
      const requested = new ComponentSet([], registry);
      requested.add({ type, fullName: 'default.sharedDlo__dll' });
      requested.addWithoutManifestEntry(full.getSourceComponents({ type, fullName: 'sharedDlo__dll' }).first()!);
      expandD360ComponentSet(requested, registry);

      expect(emitWarning.called).to.equal(false);
    });
  });

  describe('a set it already expanded', () => {
    const snapshot = async (set: ComponentSet): Promise<unknown> => ({
      members: members(set),
      types: (await set.getObject()).Package.types,
    });

    it('should add nothing to a component requested by its bare name', async () => {
      const expanded = expand('DataLakeObject:myDlo__dll');
      const before = await snapshot(expanded);

      expect(await snapshot(expandD360ComponentSet(expanded, registry))).to.deep.equal(before);
    });

    it('should not walk a peer outside every dataspace in other dataspaces', async () => {
      const expanded = expandStream('myStream');
      const before = await snapshot(expanded);

      expect(await snapshot(expandD360ComponentSet(expanded, registry))).to.deep.equal(before);
      expect(members(expanded)).to.not.include('DataModelObject:other.myDmo__dlm');
    });

    it('should keep the sidecar narrowed for the requested dataspace', () => {
      const type = registry.getTypeByName('DataLakeObject');
      const requested = new ComponentSet([], registry);
      requested.add({ type, fullName: 'default.sharedDlo__dll' });
      requested.addWithoutManifestEntry(full.getSourceComponents({ type, fullName: 'sharedDlo__dll' }).first()!);
      const narrowed = expandD360ComponentSet(requested, registry)
        .getSourceComponents({ type, fullName: 'sharedDlo__dll' })
        .first();

      expect(
        expandD360ComponentSet(requested, registry).getSourceComponents({ type, fullName: 'sharedDlo__dll' }).first()
      ).to.equal(narrowed);
    });
  });

  it('should leave a set without Data Cloud components as it is', () => {
    const requested = new ComponentSet([{ type: 'ApexClass', fullName: 'MyClass' }], registry);

    expect([...expandD360ComponentSet(requested, registry)]).to.have.length(1);
  });
});

describe('expandD360ComponentSet with unusual projects', () => {
  const registry = new RegistryAccess();

  const expandFrom = (tree: VirtualTreeContainer, fsPaths: string[], type: string, fullName: string): ComponentSet => {
    const requested = new ComponentSet([], registry);
    requested.add(
      ComponentSet.fromSource({ fsPaths, tree, registry })
        .getSourceComponents({ fullName, type: registry.getTypeByName(type) })
        .first()!
    );
    return expandD360ComponentSet(requested, registry);
  };

  it('should stop at components that deploy together with each other', () => {
    // The DLO and its data model object each name the other.
    const tree = new VirtualTreeContainer([
      { dirPath: 'force-app', children: ['d360'] },
      { dirPath: D360_DIR, children: ['dataLakeObjects', 'dataspace'] },
      {
        dirPath: join(D360_DIR, 'dataLakeObjects'),
        children: component('DataLakeObject', 'loopDlo__dll', undefined, [
          { componentType: 'DataModelObject', name: 'loopDmo__dlm', dataspaceName: 'default' },
        ]),
      },
      { dirPath: join(D360_DIR, 'dataspace'), children: ['default'] },
      { dirPath: join(D360_DIR, 'dataspace', 'default'), children: ['dataModelObjects'] },
      {
        dirPath: join(D360_DIR, 'dataspace', 'default', 'dataModelObjects'),
        children: component('DataModelObject', 'loopDmo__dlm', 'default', [
          { componentType: 'DataLakeObject', name: 'loopDlo__dll' },
        ]),
      },
    ]);

    expect(members(expandFrom(tree, ['force-app'], 'DataLakeObject', 'loopDlo__dll'))).to.deep.equal([
      'DataLakeObject:loopDlo__dll',
      'DataModelObject:default.loopDmo__dlm',
    ]);
  });

  describe('a peer that .forceignore excludes', () => {
    let projectDir: string;
    const sandbox = createSandbox();
    let emitWarning: SinonStub;

    beforeEach(() => {
      emitWarning = sandbox.stub(Lifecycle.prototype, 'emitWarning').resolves();
      projectDir = mkdtempSync(join(tmpdir(), 'd360-'));
      const d360Dir = join(projectDir, 'force-app', 'd360');
      const dloDir = join(d360Dir, 'dataLakeObjects');
      const dmoDir = join(d360Dir, 'dataspace', 'default', 'dataModelObjects');
      mkdirSync(dloDir, { recursive: true });
      mkdirSync(dmoDir, { recursive: true });
      const files: Array<[string, Array<{ name: string; data: Buffer }>]> = [
        [
          dloDir,
          component('DataLakeObject', 'myDlo__dll', undefined, [
            { componentType: 'DataModelObject', name: 'keptDmo__dlm', dataspaceName: 'default' },
            { componentType: 'DataModelObject', name: 'ignoredDmo__dlm', dataspaceName: 'default' },
          ]),
        ],
        [
          dmoDir,
          [
            ...component('DataModelObject', 'keptDmo__dlm', 'default'),
            ...component('DataModelObject', 'ignoredDmo__dlm', 'default'),
          ],
        ],
      ];
      files.forEach(([dir, entries]) => entries.forEach(({ name, data }) => writeFileSync(join(dir, name), data)));
      writeFileSync(
        join(projectDir, 'sfdx-project.json'),
        JSON.stringify({ packageDirectories: [{ path: 'force-app' }] })
      );
      writeFileSync(join(projectDir, '.forceignore'), '**/ignoredDmo__dlm.*\n');
    });

    afterEach(() => {
      sandbox.restore();
      rmSync(projectDir, { recursive: true, force: true });
    });

    it('should not send it, and warn that the deploy does not include it', async () => {
      const set = await ComponentSetBuilder.build({
        sourcepath: [join(projectDir, 'force-app', 'd360', 'dataLakeObjects')],
        projectDir,
        forDeploy: true,
      });

      expect(
        set
          .getComponentsToDeploy()
          .map((c) => `${c.type.name}:${c.fullName}`)
          .sort()
      ).to.deep.equal(['DataLakeObject:myDlo__dll', 'DataModelObject:default.keptDmo__dlm']);
      expect(emitWarning.calledOnce).to.equal(true);
      expect(emitWarning.firstCall.args[0]).to.include('DataModelObject:default.ignoredDmo__dlm');
      expect(emitWarning.firstCall.args[0]).to.include('.forceignore excludes');
      expect(emitWarning.firstCall.args[0]).to.include('ignoredDmo__dlm.json');
    });
  });

  it('should fail with the sidecar path when a sidecar is not valid JSON', () => {
    const sidecar = join(D360_DIR, 'dataLakeObjects', 'brokenDlo__dll.meta.json');
    const tree = new VirtualTreeContainer([
      { dirPath: 'force-app', children: ['d360'] },
      { dirPath: D360_DIR, children: ['dataLakeObjects'] },
      {
        dirPath: join(D360_DIR, 'dataLakeObjects'),
        children: [
          { name: 'brokenDlo__dll.json', data: Buffer.from('{}') },
          { name: 'brokenDlo__dll.meta.json', data: Buffer.from('{ "componentType": "DataLakeObject",') },
        ],
      },
    ]);

    expect(() => expandFrom(tree, ['force-app'], 'DataLakeObject', 'brokenDlo__dll'))
      .to.throw(`DataLakeObject:brokenDlo__dll: The sidecar ${sidecar} isn't valid JSON`)
      .with.property('name', 'D360SidecarError');
  });

  describe('a peer in another package directory', () => {
    const otherD360Dir = join('other-app', 'd360');
    const tree = new VirtualTreeContainer([
      { dirPath: 'force-app', children: ['d360'] },
      { dirPath: D360_DIR, children: ['dataLakeObjects'] },
      {
        dirPath: join(D360_DIR, 'dataLakeObjects'),
        children: component('DataLakeObject', 'splitDlo__dll', undefined, [
          { componentType: 'DataModelObject', name: 'splitDmo__dlm', dataspaceName: 'default' },
        ]),
      },
      { dirPath: 'other-app', children: ['d360'] },
      { dirPath: otherD360Dir, children: ['dataspace'] },
      { dirPath: join(otherD360Dir, 'dataspace'), children: ['default'] },
      { dirPath: join(otherD360Dir, 'dataspace', 'default'), children: ['dataModelObjects'] },
      {
        dirPath: join(otherD360Dir, 'dataspace', 'default', 'dataModelObjects'),
        children: component('DataModelObject', 'splitDmo__dlm', 'default'),
      },
    ]);
    const sandbox = createSandbox();
    let emitWarning: SinonStub;

    beforeEach(() => {
      emitWarning = sandbox.stub(Lifecycle.prototype, 'emitWarning').resolves();
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('should not pull it, and warn that the deploy does not include it', () => {
      const expanded = expandFrom(tree, ['force-app', 'other-app'], 'DataLakeObject', 'splitDlo__dll');

      expect(members(expanded)).to.deep.equal(['DataLakeObject:splitDlo__dll']);
      expect(emitWarning.calledOnce).to.equal(true);
      expect(emitWarning.firstCall.args[0]).to.include('DataModelObject:default.splitDmo__dlm');
      expect(emitWarning.firstCall.args[0]).to.include('only looked up in the same d360 folder');
    });
  });
});

describe('resolveDataspaceQualifiedComponents', () => {
  const registry = new RegistryAccess();
  let projectDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), 'd360-'));
    const typeDir = join(projectDir, 'd360', 'dataLakeObjects');
    mkdirSync(typeDir, { recursive: true });
    component('DataLakeObject', 'myDlo__dll').forEach(({ name, data }) => writeFileSync(join(typeDir, name), data));
  });

  afterEach(() => rmSync(projectDir, { recursive: true, force: true }));

  const resolve = (fullName: string): ComponentSet => {
    const set = new ComponentSet([{ type: registry.getTypeByName('DataLakeObject'), fullName }], registry);
    resolveDataspaceQualifiedComponents(set, [projectDir], registry);
    return set;
  };

  it('should resolve a dataspace-qualified name to the local component', () => {
    expect(members(resolve('default.myDlo__dll'))).to.deep.equal(['DataLakeObject:myDlo__dll']);
  });

  it('should keep the requested name in the manifest', async () => {
    expect((await resolve('default.myDlo__dll').getObject()).Package.types).to.deep.equal([
      { name: 'DataLakeObject', members: ['default.myDlo__dll'] },
    ]);
  });

  it('should leave a name without a dataspace alone', () => {
    expect(members(resolve('unknown__dll'))).to.be.empty;
  });

  it('should resolve a dataspace-qualified name in a manifest', async () => {
    const manifestPath = join(projectDir, 'package.xml');
    writeFileSync(
      manifestPath,
      '<?xml version="1.0" encoding="UTF-8"?><Package xmlns="http://soap.sforce.com/2006/04/metadata">' +
        '<types><members>default.myDlo__dll</members><name>DataLakeObject</name></types><version>68.0</version></Package>'
    );
    const set = await ComponentSetBuilder.build({ manifest: { manifestPath, directoryPaths: [projectDir] } });
    expect(members(set)).to.deep.equal(['DataLakeObject:myDlo__dll']);
    expect((await set.getObject()).Package.types).to.deep.equal([
      { name: 'DataLakeObject', members: ['default.myDlo__dll'] },
    ]);
  });

  it('should keep the bare name in the manifest when it is requested too', async () => {
    const manifestPath = join(projectDir, 'package.xml');
    writeFileSync(
      manifestPath,
      '<?xml version="1.0" encoding="UTF-8"?><Package xmlns="http://soap.sforce.com/2006/04/metadata">' +
        '<types><members>myDlo__dll</members><members>default.myDlo__dll</members><name>DataLakeObject</name></types>' +
        '<version>68.0</version></Package>'
    );
    const set = await ComponentSetBuilder.build({ manifest: { manifestPath, directoryPaths: [projectDir] } });
    expect((await set.getObject()).Package.types).to.deep.equal([
      { name: 'DataLakeObject', members: ['default.myDlo__dll', 'myDlo__dll'] },
    ]);
  });
});

describe('ComponentSetBuilder.build for a deploy', () => {
  let projectDir: string;
  let dloDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), 'd360-'));
    dloDir = join(projectDir, 'd360', 'dataLakeObjects');
    const dmoDir = join(projectDir, 'd360', 'dataspace', 'default', 'dataModelObjects');
    [dloDir, dmoDir].forEach((dir) => mkdirSync(dir, { recursive: true }));
    component('DataLakeObject', 'myDlo__dll', undefined, [
      { componentType: 'DataModelObject', name: 'myDmo__dlm', dataspaceName: 'default' },
    ]).forEach(({ name, data }) => writeFileSync(join(dloDir, name), data));
    component('DataModelObject', 'myDmo__dlm', 'default').forEach(({ name, data }) =>
      writeFileSync(join(dmoDir, name), data)
    );
  });

  afterEach(() => rmSync(projectDir, { recursive: true, force: true }));

  it('should add the components that deploy together with the requested ones', async () => {
    const set = await ComponentSetBuilder.build({ sourcepath: [dloDir], forDeploy: true });

    expect(members(set)).to.deep.equal(['DataLakeObject:myDlo__dll', 'DataModelObject:default.myDmo__dlm']);
    expect((await set.getObject()).Package.types).to.deep.equal([{ name: 'DataLakeObject', members: ['myDlo__dll'] }]);
  });

  it('should add them for a dataspace-qualified name in a manifest', async () => {
    const manifestPath = join(projectDir, 'package.xml');
    writeFileSync(
      manifestPath,
      '<?xml version="1.0" encoding="UTF-8"?><Package xmlns="http://soap.sforce.com/2006/04/metadata">' +
        '<types><members>default.myDlo__dll</members><name>DataLakeObject</name></types><version>68.0</version></Package>'
    );
    const set = await ComponentSetBuilder.build({
      manifest: { manifestPath, directoryPaths: [projectDir] },
      forDeploy: true,
    });

    expect(members(set)).to.deep.equal(['DataLakeObject:myDlo__dll', 'DataModelObject:default.myDmo__dlm']);
    expect((await set.getObject()).Package.types).to.deep.equal([
      { name: 'DataLakeObject', members: ['default.myDlo__dll'] },
    ]);
  });

  it('should build the set as asked for anything other than a deploy', async () => {
    const set = await ComponentSetBuilder.build({ sourcepath: [dloDir] });

    expect(members(set)).to.deep.equal(['DataLakeObject:myDlo__dll']);
  });
});

describe('ComponentSet.deploy with Data Cloud components', () => {
  const registry = new RegistryAccess();
  const sandbox = createSandbox();
  const tree = new VirtualTreeContainer([
    { dirPath: D360_DIR, children: ['dataLakeObjects', 'dataspace'] },
    {
      dirPath: join(D360_DIR, 'dataLakeObjects'),
      children: component('DataLakeObject', 'myDlo__dll', undefined, [
        { componentType: 'DataModelObject', name: 'myDmo__dlm', dataspaceName: 'default' },
      ]),
    },
    { dirPath: join(D360_DIR, 'dataspace'), children: ['default'] },
    { dirPath: join(D360_DIR, 'dataspace', 'default'), children: ['dataModelObjects'] },
    {
      dirPath: join(D360_DIR, 'dataspace', 'default', 'dataModelObjects'),
      children: component('DataModelObject', 'myDmo__dlm', 'default'),
    },
  ]);

  let start: SinonStub;
  beforeEach(() => {
    start = sandbox.stub(MetadataApiDeploy.prototype, 'start').resolves();
  });
  afterEach(() => sandbox.restore());

  describe('a delete', () => {
    const dataLakeObjects = (): SourceComponent[] =>
      ComponentSet.fromSource({ fsPaths: [join(D360_DIR, 'dataLakeObjects')], tree, registry })
        .getSourceComponents()
        .toArray();

    for (const deletionType of [DestructiveChangesType.PRE, DestructiveChangesType.POST]) {
      it(`should refuse a deploy that deletes a D360 component before it (${deletionType})`, async () => {
        const set = new ComponentSet([], registry);
        for (const dlo of dataLakeObjects()) {
          set.add(dlo, deletionType);
        }

        try {
          await set.deploy({ usernameOrConnection: 'test@example.com' });
          expect.fail('the deploy should have been refused');
        } catch (error) {
          expect(error).to.have.property('name', 'D360DeleteError');
          expect((error as Error).message).to.equal(
            "D360 components can't be deleted: DataLakeObject:myDlo__dll. Leave them out of the delete and try again."
          );
        }
        expect(start.called).to.equal(false);
      });
    }

    it('should refuse a deploy that also deploys other components', async () => {
      const set = new ComponentSet([], registry);
      const [dlo] = dataLakeObjects();
      set.add(new SourceComponent({ name: 'MyClass', type: registry.getTypeByName('ApexClass') }));
      set.add(dlo, DestructiveChangesType.POST);

      try {
        await set.deploy({ usernameOrConnection: 'test@example.com' });
        expect.fail('the deploy should have been refused');
      } catch (error) {
        expect(error).to.have.property('name', 'D360DeleteError');
      }
      expect(start.called).to.equal(false);
    });

    it('should still deploy a delete of other components', async () => {
      const set = new ComponentSet([], registry);
      set.add(
        new SourceComponent({ name: 'MyClass', type: registry.getTypeByName('ApexClass') }),
        DestructiveChangesType.POST
      );

      await set.deploy({ usernameOrConnection: 'test@example.com' });

      expect(start.calledOnce).to.equal(true);
    });
  });

  it('should deploy the components that deploy together with the requested ones', async () => {
    const set = ComponentSet.fromSource({ fsPaths: [join(D360_DIR, 'dataLakeObjects')], tree, registry });

    await set.deploy({ usernameOrConnection: 'test@example.com' });

    expect(members(set)).to.deep.equal(['DataLakeObject:myDlo__dll', 'DataModelObject:default.myDmo__dlm']);
    expect((await set.getObject()).Package.types).to.deep.equal([{ name: 'DataLakeObject', members: ['myDlo__dll'] }]);
  });
});

describe('ComponentSet.getComponentsToDeploy', () => {
  const registry = new RegistryAccess();
  let projectDir: string;
  let d360Dir: string;
  let dloDir: string;
  let dmoDir: string;
  let classesDir: string;

  const write = (dir: string, files: Array<{ name: string; data: Buffer }>): void => {
    mkdirSync(dir, { recursive: true });
    files.forEach(({ name, data }) => writeFileSync(join(dir, name), data));
  };

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), 'd360-'));
    d360Dir = join(projectDir, 'force-app', 'd360');
    dloDir = join(d360Dir, 'dataLakeObjects');
    dmoDir = join(d360Dir, 'dataspace', 'default', 'dataModelObjects');
    classesDir = join(projectDir, 'force-app', 'classes');
    write(
      dloDir,
      component('DataLakeObject', 'myDlo__dll', undefined, [
        { componentType: 'DataModelObject', name: 'myDmo__dlm', dataspaceName: 'default' },
      ])
    );
    write(dmoDir, component('DataModelObject', 'myDmo__dlm', 'default'));
    write(classesDir, [
      { name: 'MyClass.cls', data: Buffer.from('public class MyClass {}') },
      { name: 'MyClass.cls-meta.xml', data: Buffer.from('<ApexClass><apiVersion>66.0</apiVersion></ApexClass>') },
    ]);
  });

  afterEach(() => rmSync(projectDir, { recursive: true, force: true }));

  const sent = (set: ComponentSet): string[] =>
    set
      .getComponentsToDeploy()
      .map((c) => `${c.type.name}:${c.fullName}`)
      .sort();

  const localFileOf = (set: ComponentSet, fullName: string): string | undefined =>
    set
      .getComponentsToDeploy()
      .filter((c): c is SourceComponent => c instanceof SourceComponent)
      .find((c) => c.fullName === fullName)?.content;

  it('should list the peers of a set built from source', () => {
    const set = ComponentSet.fromSource({ fsPaths: [dloDir], registry });

    expect(sent(set)).to.deep.equal(['DataLakeObject:myDlo__dll', 'DataModelObject:default.myDmo__dlm']);
  });

  it('should list the peers of a set built by hand, as source tracking builds it', () => {
    const set = new ComponentSet(undefined, registry);
    ComponentSet.fromSource({ fsPaths: [dloDir, classesDir], registry })
      .getSourceComponents()
      .toArray()
      .forEach((c) => set.add(c));

    expect(sent(set)).to.deep.equal([
      'ApexClass:MyClass',
      'DataLakeObject:myDlo__dll',
      'DataModelObject:default.myDmo__dlm',
    ]);
  });

  it('should not change the set', async () => {
    const set = ComponentSet.fromSource({ fsPaths: [dloDir], registry });
    const before = { members: members(set), manifest: await set.getObject() };

    set.getComponentsToDeploy();

    expect({ members: members(set), manifest: await set.getObject() }).to.deep.equal(before);
  });

  it('should list what deploy sends', () => {
    const set = ComponentSet.fromSource({ fsPaths: [dloDir], registry });
    const listed = sent(set);

    expect(members(expandD360ComponentSet(set, registry))).to.deep.equal(listed);
  });

  it('should list each component once for a set built for a deploy', async () => {
    const set = await ComponentSetBuilder.build({ sourcepath: [dloDir], forDeploy: true });

    expect(sent(set)).to.deep.equal(['DataLakeObject:myDlo__dll', 'DataModelObject:default.myDmo__dlm']);
  });

  describe('a <dataspace>.<name> request', () => {
    const build = (...names: string[]): Promise<ComponentSet> =>
      ComponentSetBuilder.build({
        metadata: { metadataEntries: names.map((n) => `DataLakeObject:${n}`), directoryPaths: [projectDir] },
      });

    it('should list it once, under the requested name, with the local file it sends', async () => {
      const set = await build('default.myDlo__dll');

      expect(sent(set)).to.deep.equal(['DataLakeObject:default.myDlo__dll', 'DataModelObject:default.myDmo__dlm']);
      expect(localFileOf(set, 'default.myDlo__dll')).to.equal(join(dloDir, 'myDlo__dll.json'));
    });

    it('should list it the same once the set is built for a deploy', async () => {
      const set = await ComponentSetBuilder.build({
        metadata: { metadataEntries: ['DataLakeObject:default.myDlo__dll'], directoryPaths: [projectDir] },
        forDeploy: true,
      });

      expect(sent(set)).to.deep.equal(['DataLakeObject:default.myDlo__dll', 'DataModelObject:default.myDmo__dlm']);
    });

    it('should list the bare name too when it is requested too', async () => {
      const set = await build('default.myDlo__dll', 'myDlo__dll');

      expect(sent(set)).to.deep.equal([
        'DataLakeObject:default.myDlo__dll',
        'DataLakeObject:myDlo__dll',
        'DataModelObject:default.myDmo__dlm',
      ]);
    });

    it('should list a request with no local file by its name', async () => {
      const set = await build('default.unknown__dll');

      expect(sent(set)).to.deep.equal(['DataLakeObject:default.unknown__dll']);
      expect(set.getComponentsToDeploy()[0]).to.not.be.instanceOf(SourceComponent);
    });
  });

  it('should list a set without D360 components as iterating it does', () => {
    const set = ComponentSet.fromSource({ fsPaths: [classesDir], registry });
    set.add({ type: registry.getTypeByName('CustomObject'), fullName: '*' });

    expect(set.getComponentsToDeploy()).to.deep.equal([...set]);
  });

  it('should keep a D360 component marked for delete as a delete, without its peers', () => {
    const set = new ComponentSet(undefined, registry);
    const dlo = ComponentSet.fromSource({ fsPaths: [dloDir], registry })
      .getSourceComponents()
      .first()!;
    set.add(dlo, DestructiveChangesType.POST);

    const listed = set.getComponentsToDeploy();
    expect(listed.map((c) => `${c.type.name}:${c.fullName}`)).to.deep.equal(['DataLakeObject:myDlo__dll']);
    expect((listed[0] as SourceComponent).getDestructiveChangesType()).to.equal(DestructiveChangesType.POST);
  });
});
