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
import { expect } from 'chai';
import { createSandbox, SinonStub } from 'sinon';
import { Lifecycle } from '@salesforce/core/lifecycle';
import { ComponentSet, RegistryAccess, VirtualTreeContainer } from '../../../src';
import {
  getD360ContentPath,
  getD360Dataspaces,
  getD360Location,
  getD360RelativePath,
} from '../../../src/resolve/adapters/d360SourceAdapter';

const files = (name: string): Array<{ name: string; data: Buffer }> => [
  { name: `${name}.json`, data: Buffer.from('{}') },
  { name: `${name}.meta.json`, data: Buffer.from('{}') },
];

describe('D360SourceAdapter', () => {
  const registry = new RegistryAccess();

  const resolve = (dirPath: string): string[] => {
    const tree = new VirtualTreeContainer([{ dirPath, children: files('myDlo__dll') }]);
    return ComponentSet.fromSource({ fsPaths: [dirPath], tree, registry })
      .getSourceComponents()
      .toArray()
      .map((c) => `${c.type.name}:${c.fullName}`);
  };

  it('should resolve a component outside any dataspace under its d360 folder', () => {
    expect(resolve(join('force-app', 'd360', 'dataLakeObjects'))).to.deep.equal(['DataLakeObject:myDlo__dll']);
  });

  it('should resolve a component in a dataspace under its d360 folder', () => {
    expect(resolve(join('force-app', 'd360', 'dataspace', 'default', 'dataLakeObjects'))).to.deep.equal([
      'DataLakeObject:default.myDlo__dll',
    ]);
  });

  describe('outside a d360 folder', () => {
    const sandbox = createSandbox();
    let emitWarning: SinonStub;

    beforeEach(() => {
      emitWarning = sandbox.stub(Lifecycle.prototype, 'emitWarning').resolves();
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('should skip the component with a warning', () => {
      expect(resolve(join('force-app', 'main', 'default', 'dataLakeObjects'))).to.deep.equal([]);
      expect(emitWarning.calledOnce).to.equal(true);
      expect(emitWarning.firstCall.args[0]).to.match(/was skipped\. A DataLakeObject is only read from a d360 folder/);
    });

    it('should still resolve the rest of the project', () => {
      const dataLakeObjects = join('force-app', 'd360', 'dataLakeObjects');
      const tree = VirtualTreeContainer.fromFilePaths([
        join('force-app', 'test', 'fixtures', 'dataConnections', 'sample.json'),
        join(dataLakeObjects, 'myDlo__dll.json'),
        join(dataLakeObjects, 'myDlo__dll.meta.json'),
      ]);
      expect(
        ComponentSet.fromSource({ fsPaths: ['force-app'], tree, registry })
          .getSourceComponents()
          .toArray()
          .map((c) => `${c.type.name}:${c.fullName}`)
      ).to.deep.equal(['DataLakeObject:myDlo__dll']);
      expect(emitWarning.calledOnce).to.equal(true);
    });
  });

  describe('each D360 type', () => {
    const types: Array<[type: string, directoryName: string, inManifest: boolean]> = [
      ['CalculatedInsight', 'calculatedInsights', true],
      ['DataModelObject', 'dataModelObjects', true],
      ['DataLakeObject', 'dataLakeObjects', true],
      ['DataStream', 'dataStreams', true],
      ['DataConnection', 'dataConnections', true],
      ['DataTransform', 'dataTransforms', true],
      ['ActivationTarget', 'activationTargets', true],
      ['DataAction', 'dataActions', true],
      ['DataActionTarget', 'dataActionTargets', true],
      ['DataGraph', 'dataGraphs', true],
      ['IdentityResolution', 'identityResolutions', true],
      ['MarketSegment', 'marketSegments', true],
      ['MarketSegmentActivation', 'marketSegmentActivations', true],
      ['DataspaceMember', 'dataspaceMembers', false],
      ['DataModelObjectMapping', 'dataModelObjectMappings', false],
      ['SecondaryIndex', 'secondaryIndexes', false],
      ['DataModelObjectRelationship', 'dataModelObjectRelationships', true],
    ];

    const resolveAs = (dirPath: string): string[] => {
      const tree = new VirtualTreeContainer([{ dirPath, children: files('myComponent') }]);
      return ComponentSet.fromSource({ fsPaths: [dirPath], tree, registry })
        .getSourceComponents()
        .toArray()
        .map((c) => `${c.type.name}:${c.fullName}`);
    };

    for (const [type, directoryName, inManifest] of types) {
      it(`should resolve a ${type} in a dataspace and outside one`, () => {
        expect(resolveAs(join('force-app', 'd360', 'dataspace', 'default', directoryName))).to.deep.equal([
          `${type}:default.myComponent`,
        ]);
        expect(resolveAs(join('force-app', 'd360', directoryName))).to.deep.equal([`${type}:myComponent`]);
      });

      it(`should ${inManifest ? 'list' : 'not list'} a ${type} in the manifest`, () => {
        expect(Boolean(registry.getTypeByName(type).excludeFromManifest)).to.equal(!inManifest);
      });
    }
  });

  describe('DataModelObjectRelationship', () => {
    it('should resolve a relationship in a dataspace as its own type', () => {
      const dirPath = join('force-app', 'd360', 'dataspace', 'default', 'dataModelObjectRelationships');
      const tree = new VirtualTreeContainer([{ dirPath, children: files('Order_Customer') }]);
      expect(
        ComponentSet.fromSource({ fsPaths: [dirPath], tree, registry })
          .getSourceComponents()
          .toArray()
          .map((c) => `${c.type.name}:${c.fullName}`)
      ).to.deep.equal(['DataModelObjectRelationship:default.Order_Customer']);
    });

    it('should keep the dots in a relationship name', () => {
      const name = 'ssot__Account__dlm.ssot__Id__c_ssot__Individual__dlm.ssot__FirstName__c';
      const resolveIn = (dirPath: string): string[] =>
        ComponentSet.fromSource({
          fsPaths: [dirPath],
          tree: new VirtualTreeContainer([{ dirPath, children: files(name) }]),
          registry,
        })
          .getSourceComponents()
          .toArray()
          .map((c) => `${c.type.name}:${c.fullName}`);

      expect(resolveIn(join('force-app', 'd360', 'dataModelObjectRelationships'))).to.deep.equal([
        `DataModelObjectRelationship:${name}`,
      ]);
      expect(
        resolveIn(join('force-app', 'd360', 'dataspace', 'default', 'dataModelObjectRelationships'))
      ).to.deep.equal([`DataModelObjectRelationship:default.${name}`]);
    });

    it('should leave the standard FieldSrcTrgtRelationship type as it is', () => {
      const dirPath = join('force-app', 'main', 'default', 'fieldSrcTrgtRelationships');
      const tree = new VirtualTreeContainer([
        {
          dirPath,
          children: [{ name: 'Order_Customer.fieldSrcTrgtRelationship-meta.xml', data: Buffer.from('<x/>') }],
        },
      ]);
      expect(
        ComponentSet.fromSource({ fsPaths: [dirPath], tree, registry })
          .getSourceComponents()
          .toArray()
          .map((c) => `${c.type.name}:${c.fullName}`)
      ).to.deep.equal(['FieldSrcTrgtRelationship:Order_Customer']);
    });

    it('should list a relationship in the manifest so it can be retrieved by name', async () => {
      const name = 'default.ssot__Account__dlm.ssot__Id__c_ssot__Individual__dlm.ssot__FirstName__c';
      const manifest = await new ComponentSet(
        [{ fullName: name, type: 'DataModelObjectRelationship' }],
        registry
      ).getObject();
      expect(manifest.Package.types).to.deep.equal([{ name: 'DataModelObjectRelationship', members: [name] }]);
    });
  });
});

describe('getD360RelativePath', () => {
  it('should keep the path from the d360 folder down', () => {
    expect(getD360RelativePath(join('a', 'd360', 'dataLakeObjects', 'x.json'), 'dataLakeObjects')).to.equal(
      join('d360', 'dataLakeObjects', 'x.json')
    );
    expect(
      getD360RelativePath(join('a', 'd360', 'dataspace', 'ds', 'dataTransforms', 'x.json'), 'dataTransforms')
    ).to.equal(join('d360', 'dataspace', 'ds', 'dataTransforms', 'x.json'));
  });

  it('should not mistake a dataspace named d360 for the d360 folder', () => {
    expect(
      getD360RelativePath(join('a', 'd360', 'dataspace', 'd360', 'dataTransforms', 'x.json'), 'dataTransforms')
    ).to.equal(join('d360', 'dataspace', 'd360', 'dataTransforms', 'x.json'));
  });

  it('should return undefined for any other path', () => {
    expect(getD360RelativePath(join('a', 'dataLakeObjects', 'x.json'), 'dataLakeObjects')).to.equal(undefined);
    expect(getD360RelativePath(join('d360', 'other', 'dataLakeObjects', 'x.json'), 'dataLakeObjects')).to.equal(
      undefined
    );
  });
});

describe('getD360Location', () => {
  it('should find the d360 folder and the dataspace of a path', () => {
    expect(
      getD360Location(join('a', 'd360', 'dataspace', 'ds', 'dataTransforms', 'x.json'), 'dataTransforms')
    ).to.deep.equal({
      root: join('a', 'd360'),
      dataspace: 'ds',
      relativePath: join('d360', 'dataspace', 'ds', 'dataTransforms', 'x.json'),
    });
  });

  it('should leave the dataspace undefined outside every dataspace', () => {
    expect(getD360Location(join('a', 'd360', 'dataLakeObjects', 'x.json'), 'dataLakeObjects')).to.deep.equal({
      root: join('a', 'd360'),
      dataspace: undefined,
      relativePath: join('d360', 'dataLakeObjects', 'x.json'),
    });
  });
});

describe('getD360ContentPath', () => {
  const type = { directoryName: 'dataModelObjects' };

  it('should build the path in a dataspace', () => {
    expect(getD360ContentPath(join('a', 'd360'), type, 'x', 'ds')).to.equal(
      join('a', 'd360', 'dataspace', 'ds', 'dataModelObjects', 'x.json')
    );
  });

  it('should build the path outside every dataspace', () => {
    expect(getD360ContentPath(join('a', 'd360'), type, 'x')).to.equal(join('a', 'd360', 'dataModelObjects', 'x.json'));
  });
});

describe('getD360Dataspaces', () => {
  it('should list the dataspace folders', () => {
    const tree = new VirtualTreeContainer([
      { dirPath: join('a', 'd360', 'dataspace'), children: ['default', 'other'] },
    ]);
    expect(getD360Dataspaces(tree, join('a', 'd360'))).to.deep.equal(['default', 'other']);
  });

  it('should return none when there is no dataspace folder', () => {
    expect(getD360Dataspaces(new VirtualTreeContainer([]), join('a', 'd360'))).to.be.empty;
  });
});
