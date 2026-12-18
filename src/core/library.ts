// The library's folder layout (docs/DATA-MODEL.md, "On-disk layout").

import { constants } from 'node:fs';
import { access, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';

/** Every folder pubkb manages, relative to the library root. */
export const LIBRARY_DIRS = [
  'ingest',
  'ingest/review',
  'data/pdf',
  'data/text',
  'data/abstract',
  'data/meta',
  'data/cache/openalex',
  'data/cache/arxiv',
  'data/cache/orcid',
  'data/chart',
] as const;

export function libraryPaths(root: string) {
  const at = (...parts: string[]) => path.join(root, ...parts);
  return {
    root,
    ingest: at('ingest'),
    review: at('ingest', 'review'),
    pdf: (key: string) => at('data', 'pdf', `${key}.pdf`),
    text: (key: string) => at('data', 'text', `${key}.txt`),
    abstract: (key: string) => at('data', 'abstract', `${key}.md`),
    metaDir: at('data', 'meta'),
    meta: (key: string) => at('data', 'meta', `${key}.json`),
    openalexCache: at('data', 'cache', 'openalex'),
    arxivCache: at('data', 'cache', 'arxiv'),
    orcidCache: at('data', 'cache', 'orcid'),
    chart: (file: string) => at('data', 'chart', file),
  };
}

export interface EnsureResult {
  /** False when the library root itself is missing. Nothing is created then. */
  rootExists: boolean;
  writable: boolean;
  created: string[];
}

/**
 * Creates any missing library folders, but only inside a root that already
 * exists. A missing root usually means an unmounted drive or a typo, and
 * creating it would silently start a second, empty library.
 */
export async function ensureLibraryDirs(root: string): Promise<EnsureResult> {
  const rootStat = await stat(root).catch(() => null);
  if (!rootStat?.isDirectory()) return { rootExists: false, writable: false, created: [] };

  const writable = await access(root, constants.W_OK).then(
    () => true,
    () => false,
  );
  const created: string[] = [];
  if (!writable) return { rootExists: true, writable, created };

  for (const dir of LIBRARY_DIRS) {
    const made = await mkdir(path.join(root, dir), { recursive: true });
    if (made !== undefined) created.push(dir);
  }
  return { rootExists: true, writable, created };
}
