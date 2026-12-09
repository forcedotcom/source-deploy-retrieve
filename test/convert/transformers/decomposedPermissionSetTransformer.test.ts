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
import { stream2buffer } from '../../../src/convert/streams';
import { SourceComponent } from '../../../src/resolve/sourceComponent';
import { VirtualTreeContainer } from '../../../src/resolve/treeContainers';
import { ComponentSet } from '../../../src/collections/componentSet';
import { RegistryAccess } from '../../../src/registry/registryAccess';
import { getEffectiveRegistry } from '../../../src/registry/variants';
import { presetMap } from '../../../src/registry/presets/presetMap';
import { DecomposedPermissionSetTransformer } from '../../../src/convert/transformers/decomposedPermissionSetTransformer';
import {
  MD_FORMAT_PS,
  MD_FORMAT_PS_ONE_CHILD,
  ONLY_PS_PARENT,
  SOURCE_FORMAT_PS,
} from '../../mock/type-constants/decomposedPermissionSetConstant';

describe('DecomposedPermissionSetTransformer', () => {
  const regAcc = new RegistryAccess(getEffectiveRegistry({ presets: [presetMap.get('decomposePermissionSetBeta2')!] }));

  describe('toSourceFormat', () => {
    describe('WriteInfo output (where the file will write to)', () => {
      it('multiple children combined, and some written to individual files', async () => {
        const component = MD_FORMAT_PS;
        const xf = new DecomposedPermissionSetTransformer(regAcc);
        const result = await xf.toSourceFormat({ component });
        expect(result).to.have.length(8);
        result.map((l) => {
          expect(l.output).to.include(join('main', 'default', 'permissionsets'));
        });
        expect(result[0].output).to.match(/myPS.classAccess-meta.xml$/);
        expect(result[1].output).to.match(/myPS.userPermission-meta.xml$/);
        expect(result[2].output).to.match(/objectSettings[\\/]Account.objectSettings-meta.xml$/);
        expect(result[3].output).to.match(/objectSettings[\\/]AppAnalyticsQueryRequest.objectSettings-meta.xml$/);
        expect(result[4].output).to.match(/objectSettings[\\/]Asset.objectSettings-meta.xml$/);
        expect(result[5].output).to.match(/objectSettings[\\/]AssetAction.objectSettings-meta.xml$/);
        expect(result[6].output).to.match(/objectSettings[\\/]Broker__c.objectSettings-meta.xml$/);
        expect(result[7].output).to.match(/myPS.permissionset-meta.xml$/);
      });

      it('will write a singular child type', async () => {
        const component = MD_FORMAT_PS_ONE_CHILD;
        const xf = new DecomposedPermissionSetTransformer(regAcc);
        const result = await xf.toSourceFormat({ component });
        expect(result).to.have.length(2);
        result.map((l) => {
          expect(l.output).to.include(join('main', 'default', 'permissionsets'));
        });
        expect(result[0].output).to.match(/objectSettings[\\/]Case.objectSettings-meta.xml$/);
        expect(result[1].output).to.match(/myPS.permissionset-meta.xml$/);
      });

      it('merge component in defaultDir', async () => {
        const component = MD_FORMAT_PS;
        const xf = new DecomposedPermissionSetTransformer(regAcc);
        const result = await xf.toSourceFormat({
          component,
          mergeSet: new ComponentSet([ONLY_PS_PARENT], regAcc),
        });
        expect(result).to.have.length(8);
        expect(result[7].output).to.equal(ONLY_PS_PARENT.xml!);
      });
    });
  });

  describe('deterministic output', () => {
    const type = regAcc.getTypeByName('PermissionSet');
    const entries: Record<string, string[]> = {
      classAccesses: [
        '<apexClass>B</apexClass><enabled>true</enabled>',
        '<apexClass>A</apexClass><enabled>true</enabled>',
      ],
      userPermissions: ['<enabled>true</enabled><name>Z</name>', '<enabled>true</enabled><name>A</name>'],
      // fieldPermissions and objectPermissions for the same objects, interleaved, to exercise the objectSettings grouping
      fieldPermissions: [
        '<editable>true</editable><field>Zed__c.F2__c</field><readable>true</readable>',
        '<editable>true</editable><field>Account.F1__c</field><readable>true</readable>',
        '<editable>true</editable><field>Zed__c.F1__c</field><readable>true</readable>',
      ],
      objectPermissions: [
        '<allowCreate>true</allowCreate><object>Zed__c</object>',
        '<allowCreate>true</allowCreate><object>Account</object>',
      ],
      tabSettings: [
        '<tab>Zed__c</tab><visibility>Visible</visibility>',
        '<tab>Account</tab><visibility>Visible</visibility>',
      ],
    };

    const buildXml = (order: string[], reverseEntries: boolean): string =>
      `<?xml version="1.0" encoding="UTF-8"?>
<PermissionSet xmlns="http://soap.sforce.com/2006/04/metadata">
${order
  .flatMap((tag) => (reverseEntries ? [...entries[tag]].reverse() : entries[tag]).map((e) => `<${tag}>${e}</${tag}>`))
  .join('\n')}
<label>myPS</label>
</PermissionSet>`;

    const convert = async (xml: string): Promise<Record<string, string>> => {
      const component = new SourceComponent(
        { name: 'myPS', type, xml: join('permissionsets', 'myPS.permissionset') },
        new VirtualTreeContainer([
          { dirPath: 'permissionsets', children: [{ name: 'myPS.permissionset', data: Buffer.from(xml) }] },
        ])
      );
      const writeInfos = await new DecomposedPermissionSetTransformer(regAcc).toSourceFormat({ component });
      const entriesOut = await Promise.all(
        writeInfos.map(async (wi) => [wi.output, (await stream2buffer(wi.source!)).toString()] as const)
      );
      const out: Record<string, string> = Object.fromEntries(entriesOut);
      return out;
    };

    it('produces byte-identical files and ordering regardless of the order of the incoming xml', async () => {
      const tags = Object.keys(entries);
      const baseline = await convert(buildXml(tags, false));
      const shuffled = await convert(buildXml([...tags].reverse(), true));
      expect(Object.keys(shuffled)).to.deep.equal(Object.keys(baseline));
      expect(shuffled).to.deep.equal(baseline);
    });

    it('sorts children inside a file and objectSettings files by name', async () => {
      const out = await convert(buildXml(Object.keys(entries), true));
      const classAccess = out[Object.keys(out).find((k) => k.endsWith('myPS.classAccess-meta.xml'))!];
      expect(classAccess.indexOf('<apexClass>A</apexClass>')).to.be.lessThan(
        classAccess.indexOf('<apexClass>B</apexClass>')
      );
      const objectFiles = Object.keys(out).filter((k) => k.includes('objectSettings'));
      expect(objectFiles.map((f) => f.split(/[\\/]/).pop())).to.deep.equal([
        'Account.objectSettings-meta.xml',
        'Zed__c.objectSettings-meta.xml',
      ]);
      const zed = out[objectFiles[1]];
      expect(zed.indexOf('Zed__c.F1__c')).to.be.lessThan(zed.indexOf('Zed__c.F2__c'));
    });
  });

  describe('toMetadataFormat', () => {
    it('decomposed PS 2 combined to md-format', async () => {
      const component = SOURCE_FORMAT_PS;
      const xf = new DecomposedPermissionSetTransformer(regAcc);
      const result = await xf.toMetadataFormat(component);
      expect(result).to.deep.equal([]);
      expect(xf.context.decomposedPermissionSet.permissionSetType).to.equal(regAcc.getTypeByName('PermissionSet'));
    });
  });
});
