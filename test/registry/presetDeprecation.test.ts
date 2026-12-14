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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'chai';
import sinon from 'sinon';
import { Lifecycle } from '@salesforce/core';
import { getEffectiveRegistry, resetDeprecatedPresetWarnings } from '../../src/registry/variants';
import { presetMap, deprecatedPresetNames } from '../../src/registry/presets/presetMap';

const makeProject = (sourceBehaviorOptions: string[]): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdr-preset-'));
  fs.writeFileSync(
    path.join(dir, 'sfdx-project.json'),
    JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceBehaviorOptions })
  );
  return dir;
};

describe('GA presets and deprecated Beta2 names', () => {
  let warnStub: sinon.SinonStub;
  const dirs: string[] = [];

  beforeEach(() => {
    // the warn-once state is process-wide; earlier tests/snapshots may already have loaded a Beta2 name
    resetDeprecatedPresetWarnings();
    warnStub = sinon.stub(Lifecycle.prototype, 'emitWarning').resolves();
  });
  afterEach(() => {
    sinon.restore();
    dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
  });

  it('GA names resolve to the same registry as the Beta2 names', () => {
    expect(presetMap.get('decomposePermissionSet')).to.equal(presetMap.get('decomposePermissionSetBeta2'));
    expect(presetMap.get('decomposeCustomLabels')).to.equal(presetMap.get('decomposeCustomLabelsBeta2'));
  });

  it('every deprecated name maps to an existing GA preset', () => {
    deprecatedPresetNames.forEach((ga, old) => {
      expect(presetMap.has(old), old).to.be.true;
      expect(presetMap.has(ga), ga).to.be.true;
    });
  });

  it('GA names do not warn', () => {
    const dir = makeProject(['decomposePermissionSet', 'decomposeCustomLabels']);
    dirs.push(dir);
    const reg = getEffectiveRegistry({ projectDir: dir });
    expect(reg.types.customlabels.strategies?.transformer).to.equal('decomposedLabels');
    expect(warnStub.called).to.be.false;
  });

  it('deprecated Beta2 names still apply the preset, and warn with the replacement name', () => {
    const dir = makeProject(['decomposePermissionSetBeta2', 'decomposeCustomLabelsBeta2']);
    dirs.push(dir);
    const reg = getEffectiveRegistry({ projectDir: dir });
    expect(reg.types.permissionset.strategies?.transformer).to.equal('decomposedPermissionSet');
    const messages = warnStub.getCalls().map((c) => String(c.args[0]));
    expect(messages.some((m) => m.includes('decomposePermissionSetBeta2') && m.includes('decomposePermissionSet"'))).to
      .be.true;
    expect(messages.some((m) => m.includes('decomposeCustomLabelsBeta2') && m.includes('decomposeCustomLabels"'))).to.be
      .true;
  });

  it('warns only once per deprecated name when the same Beta2 name is loaded repeatedly', () => {
    const dir = makeProject(['decomposePermissionSetBeta2']);
    dirs.push(dir);
    getEffectiveRegistry({ projectDir: dir });
    getEffectiveRegistry({ projectDir: dir });
    expect(warnStub.callCount).to.equal(1);
    expect(String(warnStub.firstCall.args[0])).to.include('decomposePermissionSetBeta2');
  });

  it('warns again for a deprecated name after the warning state is reset', () => {
    const dir = makeProject(['decomposeCustomLabelsBeta2']);
    dirs.push(dir);
    getEffectiveRegistry({ projectDir: dir });
    resetDeprecatedPresetWarnings();
    getEffectiveRegistry({ projectDir: dir });
    expect(warnStub.callCount).to.equal(2);
  });
});
