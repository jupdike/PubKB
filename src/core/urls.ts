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

/**
 * A thought's brain:// link, which opens it in TheBrain: the brain's and the thought's GUIDs in .NET byte
 * order, base64url, then the name in CamelCase, as the app writes them
 * (brain://api.thebrain.com/pkd8Jtz0qk2GMlHQqBVlFA/FwdNEpjpRk2Bj3i2Vah0LQ/DistillingAbstractMachines).
 */
export function thoughtLink(brainId: string, thoughtId: string, name = ''): string {
  const camel = name
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join('');
  return `brain://api.thebrain.com/${guid64(brainId)}/${guid64(thoughtId)}/${encodeURIComponent(camel)}`;
}

/** A GUID's 16 bytes as .NET's Guid.ToByteArray gives them (the first three groups little-endian), in base64url. */
function guid64(guid: string): string {
  const hex = guid.replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error(`Not a GUID: ${guid}`);
  const b = Buffer.from(hex, 'hex');
  const le = Buffer.concat([Buffer.from(b.subarray(0, 4)).reverse(), Buffer.from(b.subarray(4, 6)).reverse(), Buffer.from(b.subarray(6, 8)).reverse(), b.subarray(8)]);
  return le.toString('base64url');
}

/** Encodes each segment, keeping the slashes (DOIs and old arXiv IDs contain them). */
function encodePath(id: string): string {
  return id.split('/').map(encodeURIComponent).join('/');
}
