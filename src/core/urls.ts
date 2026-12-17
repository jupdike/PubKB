// URLs for a work: the local ones served by `pubkb serve`, and the public ones.
// Every local URL is built here from the configured port, never hard-coded.

import { type Config, localBaseUrl } from './config.ts';
import type { WorkMeta } from './meta.ts';

export const WORK_FILES = ['pdf', 'abstract', 'text', 'meta'] as const;
export type WorkFile = (typeof WORK_FILES)[number];

export function workPath(key: string, file?: WorkFile): string {
  return `/w/${encodeURIComponent(key)}${file ? `/${file}` : ''}`;
}

export function localWorkUrls(config: Pick<Config, 'port'>, key: string): Record<'page' | WorkFile, string> {
  const base = localBaseUrl(config);
  return {
    page: base + workPath(key),
    pdf: base + workPath(key, 'pdf'),
    abstract: base + workPath(key, 'abstract'),
    text: base + workPath(key, 'text'),
    meta: base + workPath(key, 'meta'),
  };
}

export function publicWorkUrls(ids: WorkMeta['ids'] = {}): { doi?: string; arxiv?: string; openalex?: string; hal?: string } {
  return {
    doi: ids.doi ? `https://doi.org/${encodePath(ids.doi)}` : undefined,
    arxiv: ids.arxiv ? `https://arxiv.org/abs/${encodePath(ids.arxiv)}` : undefined,
    openalex: ids.openalex ? `https://openalex.org/${encodeURIComponent(ids.openalex)}` : undefined,
    // Without a version, HAL serves the latest; OpenAlex lists HAL copies the same way.
    hal: ids.hal ? `https://hal.science/${encodeURIComponent(ids.hal)}` : undefined,
  };
}

/** Encodes each segment, keeping the slashes (DOIs and old arXiv IDs contain them). */
function encodePath(id: string): string {
  return id.split('/').map(encodeURIComponent).join('/');
}
