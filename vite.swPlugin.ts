/*
 * Tells the service worker (public/sw.js) which files make up this release, so that it can keep them on the phone.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';

export interface Release {
  id: string;
  /** Kept at install: the page and everything the technician portal needs. */
  precache: string[];
  /** Every built file. Others of these are kept when first used. */
  assets: string[];
}

interface Built {
  type: 'chunk' | 'asset';
  fileName: string;
  isEntry?: boolean;
  facadeModuleId?: string | null;
  imports?: string[];
  dynamicImports?: string[];
  viteMetadata?: { importedCss: Set<string>; importedAssets: Set<string> };
}

const PLACEHOLDER = /^const RELEASE = .*$/m;
const PAGE_FILES = ['/', '/favicon.svg', '/manifest.webmanifest'];

export function releaseFiles(bundle: Record<string, Built>): Omit<Release, 'id'> {
  const built = Object.values(bundle);
  const portal = built.find((file) => file.facadeModuleId?.replace(/\\/g, '/').endsWith('/TechnicianPortal.tsx'));
  if (!portal) throw new Error('sw-release: the technician portal chunk was not found');

  const needed = new Set<string>();
  const walk = (name: string) => {
    const file = bundle[name];
    if (!file || needed.has(name)) return;
    needed.add(name);
    file.viteMetadata?.importedCss.forEach((css) => needed.add(css));
    file.viteMetadata?.importedAssets.forEach((asset) => needed.add(asset));
    file.imports?.forEach(walk);
    // The entry's screens that load later are the office's.
    if (!file.isEntry) file.dynamicImports?.forEach(walk);
  };
  built.filter((file) => file.isEntry).forEach((file) => walk(file.fileName));
  walk(portal.fileName);

  return {
    precache: [...PAGE_FILES, ...[...needed].sort().map((name) => `/${name}`)],
    assets: built.map((file) => `/${file.fileName}`).filter((name) => name.startsWith('/assets/')).sort(),
  };
}

export function fillServiceWorker(source: string, release: Release): string {
  if (!PLACEHOLDER.test(source)) throw new Error('sw-release: sw.js has no RELEASE line');
  return source.replace(PLACEHOLDER, () => `const RELEASE = ${JSON.stringify(release)};`);
}

export function swRelease(): Plugin {
  let outDir = '';
  let files: Omit<Release, 'id'>;
  return {
    name: 'sw-release',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    generateBundle(_options, bundle) {
      files = releaseFiles(bundle as unknown as Record<string, Built>);
    },
    closeBundle() {
      if (!files) return;
      const read = (name: string) => readFileSync(path.join(outDir, name), 'utf8');
      const id = createHash('sha256')
        .update([read('index.html'), read('favicon.svg'), read('manifest.webmanifest'), files.assets.join()].join('\n'))
        .digest('hex')
        .slice(0, 12);
      writeFileSync(path.join(outDir, 'sw.js'), fillServiceWorker(read('sw.js'), { id, ...files }));
    },
  };
}
