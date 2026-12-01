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
import { JsonMap } from '@salesforce/ts-types';

/**
 * Split a metadata fullName on its first '.'.  Everything after the first '.' stays together in `tail`,
 * so a name is never cut or re-joined differently depending on how many segments it has.
 *
 * `Customer_Profile__c.Email__c` => `{ head: 'Customer_Profile__c', tail: 'Email__c' }`
 */
export const splitOnFirstDot = (name: string): { head: string; tail?: string } => {
  const index = name.indexOf('.');
  return index === -1 ? { head: name } : { head: name.substring(0, index), tail: name.substring(index + 1) };
};

/**
 * Read the contents of a parsed XML root element, optionally one of its child elements, by direct key access.
 * Unlike a dot path (`get(parsed, 'Root.child')`), a root name that itself contains a '.'
 * (ex: `CustomObject.PilotAIGeneratedDescriptionEnrichment`) is kept whole.
 */
export const getAtRoot = <T = unknown>(parsed: JsonMap, rootName: string, elementName?: string): T | undefined => {
  const root = parsed[rootName];
  if (elementName === undefined) {
    return root as T | undefined;
  }
  return root && typeof root === 'object' && !Array.isArray(root) ? (root[elementName] as T) : undefined;
};
