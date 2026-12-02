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
import * as path from 'node:path';
import {
  FORCE_APP,
  MDAPI_OUT,
  dirsAreIdentical,
  fileSnap,
  mdapiToSource,
  sourceToMdapi,
  zipSnap,
  expectMergeIsNoop,
} from '../../helper/conversions';

// we don't want failing tests outputting over each other
/* eslint-disable no-await-in-loop */

/**
 * Adversarial XML: guards against behavior changes when swapping the XML parser/builder (see forcedotcom/cli#2448).
 *
 * The expected snapshots lock in CURRENT behavior, including some quirks.  If a snapshot diff shows one of these changing
 * after a parser swap, decide deliberately whether the new behavior is acceptable (and tell users) rather than updating blindly:
 * - round-trips unchanged: entities (&amp; &lt; &#160; &#x2603; &#39; ...), unicode/emoji, CDATA content, numeric-looking text ("007", "1.0", "0x1F", "1e5")
 * - normalized: UTF-8 BOM dropped; CRLF => LF; `<tag/>` and `<tag></tag>` => `<tag></tag>`; CDATA reformatted onto its own indented line;
 * leading/trailing whitespace in text values trimmed (`  padded  ` => `padded`); literal `"` in text => `&quot;`
 * - comments: file-level comments (before the root element) are dropped; other comments are hoisted next to their parent element
 * (e.g. 3 comments inside <fields> all end up after <fullName>), so comment *position* is not preserved
 * - ordering: source format keeps the original element order; mdapi output is sorted alphabetically by fullName
 */
describe('xmlAdversarial', () => {
  const testDir = path.join('test', 'snapshot', 'sampleProjects', 'xmlAdversarial');
  let sourceFiles: string[];
  let mdFiles: string[];

  before(async () => {
    sourceFiles = await mdapiToSource(testDir);
    mdFiles = await sourceToMdapi(testDir);
  });

  it('verify source files', async () => {
    for (const file of sourceFiles) {
      await fileSnap(file, testDir);
    }
    await dirsAreIdentical(
      path.join(testDir, FORCE_APP),
      path.join(testDir, '__snapshots__', 'verify-source-files.expected', FORCE_APP)
    );
  });

  it('verify md files', async () => {
    for (const file of mdFiles) {
      await fileSnap(file, testDir);
    }
  });

  it('verify zip contents', async () => {
    await zipSnap(testDir);
  });

  it('retrieving unchanged metadata over existing source is a no-op', async () => {
    await expectMergeIsNoop(testDir);
  });

  after(async () => {
    await Promise.all([
      fs.promises.rm(path.join(testDir, FORCE_APP), { recursive: true, force: true }),
      fs.promises.rm(path.join(testDir, MDAPI_OUT), { recursive: true, force: true }),
    ]);
  });
});
