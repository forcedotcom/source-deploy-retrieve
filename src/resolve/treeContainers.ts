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
/* eslint-disable class-methods-use-this */
import type { Dirent } from 'node:fs';
import { join, dirname, basename, sep, posix } from 'node:path';
import { Readable } from 'node:stream';
import { statSync, existsSync, readdirSync, createReadStream, readFileSync } from 'graceful-fs';
import JSZip from 'jszip';
import { Messages } from '@salesforce/core/messages';
import { SfError } from '@salesforce/core/sfError';
import { isString } from '@salesforce/ts-types';
import { Global } from '@salesforce/core/global';
import { baseName, parseMetadataXml } from '../utils/path';
import type { SourcePath } from '../common/types';
import type { VirtualDirectory } from './types';

Messages.importMessagesDirectory(__dirname);
const messages = Messages.loadMessages('@salesforce/source-deploy-retrieve', 'sdr');

/**
 * A container for interacting with a file system. Operations such as component resolution,
 * conversion, and packaging perform I/O against `TreeContainer` abstractions.
 *
 * Extend this base class to implement a custom container.
 */
export abstract class TreeContainer {
  protected cwd?: string;

  /** specify a cwd to use instead of the real cwd.  Useful for tests and web environments where process.cwd is undefined */
  public constructor(cwd?: string) {
    this.cwd = cwd;
  }
  /**
   * Searches for a metadata component file in a container directory.
   *
   * @param fileType - The type of component file
   * @param name - The name of the file without a suffix
   * @param directory - The directory to search in
   * @returns The first path that meets the criteria, or `undefined` if none were found
   */
  public find(fileType: 'content' | 'metadataXml', name: string, directory: string): string | undefined {
    const fileName = this.readDirectory(directory).find((entry) => {
      const parsed = parseMetadataXml(this.getUpdatedFsPath(join(directory, entry)));
      const metaXmlCondition = fileType === 'metadataXml' ? !!parsed : !parsed;
      return baseName(entry) === name && metaXmlCondition;
    });
    if (fileName) {
      return this.getUpdatedFsPath(join(directory, fileName));
    }
  }

  /** if the container has cwd set, apply it to the path */
  protected getUpdatedFsPath(fsPath: SourcePath): string {
    return this.cwd && !fsPath.startsWith(this.cwd) ? join(this.cwd, fsPath) : fsPath;
  }

  /**
   * Whether or not a file path exists in the container.
   *
   * @param fsPath - File path to test
   * @returns `true` if the path exists
   */
  public abstract exists(fsPath: SourcePath): boolean;
  /**
   * Whether or not a file path is a directory in the container.
   *
   * @param fsPath - File path to test
   * @returns `true` if the path is to a directory
   */
  public abstract isDirectory(fsPath: SourcePath): boolean;
  /**
   * Reads the contents of a directory in the container.
   *
   * @param fsPath Path to directory
   * @returns An array of file and directory names in the directory
   */
  public abstract readDirectory(fsPath: SourcePath): string[];
  /**
   * Reads the contents of a file.
   *
   * @param fsPath
   * @returns A buffer of the file contents
   */
  public abstract readFile(fsPath: SourcePath): Promise<Buffer>;
  /**
   * Reads the contents of a file synchronously.
   *
   * @param fsPath
   * @returns A buffer of the file contents
   */
  public abstract readFileSync(fsPath: SourcePath): Buffer;
  /**
   * Creates a readable stream of a file's contents.
   *
   * @param fsPath - File path to create a readable stream from
   * @returns A readable stream
   */
  public abstract stream(fsPath: SourcePath): Readable;
}

type Listing = { names: string[]; entries: Dirent[]; isDir?: Map<string, boolean> };
const directoryCaches = new WeakMap<TreeContainer, Map<string, Listing>>();

/**
 * Run `fn` with directory reads of a NodeFSTreeContainer cached, so one synchronous resolve pass
 * reads each directory once. The cache is cleared when `fn` returns, so later calls see changes on disk.
 *
 * @internal
 */
export const withDirectoryCache = <T>(tree: TreeContainer, fn: () => T): T => {
  // other trees have no cache, and a nested call reuses the open one
  if (!(tree instanceof NodeFSTreeContainer) || directoryCaches.has(tree)) return fn();
  directoryCaches.set(tree, new Map());
  try {
    return fn();
  } finally {
    directoryCaches.delete(tree);
  }
};

const emptyIfMissing = <T>(read: () => T[]): T[] => {
  try {
    return read();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOTDIR' || code === 'ENOENT') return [];
    throw e;
  }
};

// keyed by the path as given: normalizing would merge paths that differ through symlinks, such as `link/..`
const readListing = (cache: Map<string, Listing>, fullPath: string): Listing => {
  let listing = cache.get(fullPath);
  if (!listing) {
    const entries = emptyIfMissing(() => readdirSync(fullPath, { withFileTypes: true }));
    listing = { names: entries.map((entry) => entry.name), entries };
    cache.set(fullPath, listing);
  }
  return listing;
};

const cachedIsDirectory = (cache: Map<string, Listing>, fullPath: string): boolean | undefined => {
  if (fullPath.endsWith('/') || fullPath.endsWith(sep)) return undefined;
  const listing = cache.get(dirname(fullPath));
  if (!listing) return undefined;
  // built on first lookup, so a resolve that only lists the folder pays nothing for it;
  // symlinks are left out, so isDirectory still follows them with stat
  listing.isDir ??= new Map(
    listing.entries.filter((entry) => !entry.isSymbolicLink()).map((entry) => [entry.name, entry.isDirectory()])
  );
  return listing.isDir.get(basename(fullPath));
};

/**
 * A {@link TreeContainer} that wraps the NodeJS `fs` module.
 */
export class NodeFSTreeContainer extends TreeContainer {
  public isDirectory(fsPath: SourcePath): boolean {
    const fullPath = this.getUpdatedFsPath(fsPath);
    const cache = directoryCaches.get(this);
    const cached = cache ? cachedIsDirectory(cache, fullPath) : undefined;
    if (cached !== undefined) return cached;
    // use stat instead of lstat to follow symlinks
    return statSync(fullPath).isDirectory();
  }

  public exists(fsPath: SourcePath): boolean {
    return existsSync(this.getUpdatedFsPath(fsPath));
  }

  public readDirectory(fsPath: SourcePath): string[] {
    const cache = directoryCaches.get(this);
    if (cache) return [...readListing(cache, this.getUpdatedFsPath(fsPath)).names];
    return emptyIfMissing(() => readdirSync(this.getUpdatedFsPath(fsPath)));
  }

  public readFile(fsPath: SourcePath): Promise<Buffer> {
    // significant enough performance increase using sync instead of fs.promise version
    return Promise.resolve(readFileSync(this.getUpdatedFsPath(fsPath)));
  }

  public readFileSync(fsPath: SourcePath): Buffer {
    return readFileSync(this.getUpdatedFsPath(fsPath));
  }

  public stream(fsPath: SourcePath): Readable {
    if (!this.exists(fsPath)) {
      throw new Error(`File not found: ${fsPath}`);
    }
    return createReadStream(this.getUpdatedFsPath(fsPath));
  }
}

/**
 * A {@link TreeContainer} that performs I/O without unzipping it to the disk first.
 */
export class ZipTreeContainer extends TreeContainer {
  private zip: JSZip;
  private zipKeyMap: Map<string, string> = new Map<string, string>();
  private dirChildren: Map<string, string[]> = new Map<string, string[]>();

  private constructor(zip: JSZip) {
    super();
    this.zip = zip;
    for (const key of Object.keys(this.zip.files)) {
      if (key.endsWith('/')) {
        const normalized = key.slice(0, -1);
        this.zipKeyMap.set(normalized, key);
        const dir = dirname(normalized);
        if (dir !== normalized) {
          let children = this.dirChildren.get(dir);
          if (!children) {
            children = [];
            this.dirChildren.set(dir, children);
          }
          children.push(basename(normalized));
        }
      } else {
        this.zipKeyMap.set(key, key);
        const dir = dirname(key);
        let children = this.dirChildren.get(dir);
        if (!children) {
          children = [];
          this.dirChildren.set(dir, children);
        }
        children.push(basename(key));
      }
    }
  }

  public static async create(buffer: Buffer): Promise<ZipTreeContainer> {
    const zip = await JSZip.loadAsync(buffer, { createFolders: true });
    return new ZipTreeContainer(zip);
  }

  public exists(fsPath: string): boolean {
    return !!this.match(fsPath);
  }

  public isDirectory(fsPath: string): boolean {
    const resolvedPath = this.match(fsPath);
    if (resolvedPath) {
      return this.ensureDirectory(resolvedPath);
    }
    throw new SfError(messages.getMessage('error_path_not_found', [fsPath]), 'LibraryError');
  }

  public readDirectory(fsPath: string): string[] {
    const resolvedPath = this.match(fsPath);
    if (resolvedPath && this.ensureDirectory(resolvedPath)) {
      const dirPath = resolvedPath.endsWith('/') ? resolvedPath.slice(0, -1) : resolvedPath;
      return this.dirChildren.get(dirPath) ?? [];
    }
    throw new SfError(messages.getMessage('error_expected_directory_path', [fsPath]), 'LibraryError');
  }

  public async readFile(fsPath: string): Promise<Buffer> {
    const resolvedPath = this.match(fsPath);
    if (resolvedPath) {
      const jsZipObj = this.zip.file(resolvedPath);
      if (jsZipObj?.dir === false) {
        return jsZipObj.async('nodebuffer');
      }
      throw new SfError(`Expected a file at path ${fsPath} but found a directory.`);
    }
    throw new SfError(messages.getMessage('error_expected_file_path', [fsPath]), 'LibraryError');
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public readFileSync(fsPath: string): Buffer {
    throw new Error('Method not implemented');
  }

  public stream(fsPath: string): Readable {
    const resolvedPath = this.match(fsPath);
    if (resolvedPath) {
      const jsZipObj = this.zip.file(resolvedPath);
      if (jsZipObj && !jsZipObj.dir) {
        // jszip does not behave well in web environments when retrieving multiple files.
        // it has a minified `browser` target which has a v3 ReadableStream, but the extensions are using polyfilles of v4.
        // Setting the highWaterMark to 1 seems to fix the issue.
        return new Readable(Global.isWeb ? { highWaterMark: 1 } : {}).wrap(jsZipObj.nodeStream());
      }
      throw new SfError(messages.getMessage('error_no_directory_stream', [this.constructor.name]), 'LibraryError');
    }
    throw new SfError(messages.getMessage('error_expected_file_path', [fsPath]), 'LibraryError');
  }

  // Finds a matching entry in the map of zip keys (that have trailing /'s removed).
  // Note that zip files always use forward slash separators, so the provided path
  // is converted to use posix forward slash separators before comparing.
  private match(fsPath: string): string | undefined {
    // "dot" has a special meaning as a directory name and always matches. Just return it.
    if (fsPath === '.') {
      return fsPath;
    }
    return this.zipKeyMap.get(posix.normalize(fsPath.replaceAll('\\', '/')));
  }

  private ensureDirectory(dirPath: string): boolean {
    if (dirPath) {
      // JSZip can have directory entries or only file entries (with virtual directory entries)
      const zipObj = this.zip.file(dirPath);
      return zipObj?.dir === true || !zipObj;
    }
    throw new SfError(messages.getMessage('error_path_not_found', [dirPath]), 'LibraryError');
  }
}

/**
 * A {@link TreeContainer} useful for mocking a file system.
 */
export class VirtualTreeContainer extends TreeContainer {
  private tree = new Map<SourcePath, Set<SourcePath>>();
  private fileContents = new Map<SourcePath, Buffer>();

  public constructor(virtualFs: VirtualDirectory[]) {
    super();
    this.populate(virtualFs);
  }

  /**
   * Designed for recreating virtual files from deleted files where the only information we have is the file's former location
   * Any use of MetadataResolver was trying to access the non-existent files and throwing
   *
   * @param paths full paths to files
   * @returns VirtualTreeContainer
   */
  public static fromFilePaths(paths: string[]): VirtualTreeContainer {
    const childrenByDir = new Map<string, Set<string>>();
    for (const filename of paths) {
      if (!isString(filename)) {
        continue;
      }
      const splits = filename.split(sep);
      for (let i = 0; i < splits.length - 1; i++) {
        // slice+join preserves the leading separator for absolute paths
        // e.g. ['', 'home'].join('/') === '/home'
        const dirPath = splits.slice(0, i + 1).join(sep);
        let childSet = childrenByDir.get(dirPath);
        if (!childSet) {
          childSet = new Set<string>();
          childrenByDir.set(dirPath, childSet);
        }
        childSet.add(splits[i + 1]);
      }
    }

    const virtualFs: VirtualDirectory[] = Array.from(childrenByDir.entries()).map(([dirPath, set]) => ({
      dirPath,
      children: Array.from(set),
    }));

    return new VirtualTreeContainer(virtualFs);
  }

  public isDirectory(fsPath: string): boolean {
    if (this.exists(fsPath)) {
      return this.tree.has(fsPath);
    }
    throw new SfError(messages.getMessage('error_path_not_found', [fsPath]), 'LibraryError');
  }

  public exists(fsPath: string): boolean {
    const files = this.tree.get(dirname(fsPath));
    const isFile = files?.has(fsPath);
    return this.tree.has(fsPath) || Boolean(isFile);
  }

  public readDirectory(fsPath: string): string[] {
    if (this.isDirectory(fsPath)) {
      return Array.from(this.tree.get(fsPath) ?? []).map((p) => basename(p));
    }
    throw new SfError(messages.getMessage('error_expected_directory_path', [fsPath]), 'LibraryError');
  }

  public readFile(fsPath: SourcePath): Promise<Buffer> {
    return Promise.resolve(this.readFileSync(fsPath));
  }

  public readFileSync(fsPath: SourcePath): Buffer {
    if (this.exists(fsPath)) {
      let data = this.fileContents.get(fsPath);
      if (!data) {
        data = Buffer.from('');
        this.fileContents.set(fsPath, data);
      }
      return data;
    }
    throw new SfError(messages.getMessage('error_path_not_found', [fsPath]), 'LibraryError');
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public stream(fsPath: string): Readable {
    throw new Error('Method not implemented');
  }

  private populate(virtualFs: VirtualDirectory[]): void {
    for (const dir of virtualFs) {
      const { dirPath, children } = dir;
      this.tree.set(dirPath, new Set());
      for (const child of children) {
        const childPath = isString(child) ? join(dirPath, child) : join(dirPath, child.name);

        const dirPathFromTree = this.tree.get(dirPath);
        if (!dirPathFromTree) {
          throw new SfError(`The directory at path ${dirPath} does not exist in the virtual file system.`);
        }
        dirPathFromTree.add(childPath);

        if (typeof child === 'object' && child.data) {
          this.fileContents.set(childPath, child.data);
        }
      }
    }
  }
}
