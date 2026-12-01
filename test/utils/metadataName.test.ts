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
import { expect } from 'chai';
import { getAtRoot, splitOnFirstDot } from '../../src/utils/metadataName';
import { dottedRegistry } from '../mock/dottedTypeRegistry';

describe('metadataName', () => {
  describe('splitOnFirstDot', () => {
    it('returns only a head when there is no dot', () => {
      expect(splitOnFirstDot('Customer_Profile__c')).to.deep.equal({ head: 'Customer_Profile__c' });
    });

    it('splits a two-segment name into head and tail', () => {
      expect(splitOnFirstDot('Customer_Profile__c.Email__c')).to.deep.equal({
        head: 'Customer_Profile__c',
        tail: 'Email__c',
      });
    });

    it('returns an empty tail for a trailing dot without throwing', () => {
      expect(splitOnFirstDot('Customer_Profile__c.')).to.deep.equal({ head: 'Customer_Profile__c', tail: '' });
    });
  });

  describe('getAtRoot', () => {
    it('reads an element under a root whose name contains a dot', () => {
      expect(getAtRoot({ 'CustomObject.X': { a: 1 } }, 'CustomObject.X', 'a')).to.equal(1);
    });

    it('returns the root contents when no element is given', () => {
      expect(getAtRoot({ 'CustomObject.X': { a: 1 } }, 'CustomObject.X')).to.deep.equal({ a: 1 });
    });

    it('does not walk a dotted root name as a nested path', () => {
      expect(getAtRoot({ A: { B: { c: 2 } } }, 'A.B')).to.equal(undefined);
    });
  });

  describe('test-only dotted registry', () => {
    it('resolves the dotted type name', () => {
      expect(dottedRegistry.getTypeByName('CustomObject.PilotAIGeneratedDescriptionEnrichment').id).to.equal(
        'customobject.pilotaigenerateddescriptionenrichment'
      );
    });
  });
});
