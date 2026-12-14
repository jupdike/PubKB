// The on-disk cache of OpenAlex responses, data/cache/openalex/. The client
// reads it before every API call (CLAUDE.md, hard rule 9).
//
//   works/W….json, authors/A….json, sources/S….json
//       One entity each, as the API returned it, with the request and the time.
//   ids/<kind>/<value>.json
//       Which entity an identifier names: a DOI, arXiv ID or ORCID, or an
//       OpenAlex ID that was merged into another. A DOI lookup after a W-id
//       lookup of the same work is answered here, without a call.
//   queries/<sha256>.json
//       List and search responses that aren't fetches by ID, keyed by request
//       (the path and query, which never hold the API key).
//
// Nothing expires on its own. Callers pass `refresh` to fetch again.

import { createHash } from 'node:crypto';
import path from 'node:path';
import { readJsonIfExists, writeJsonAtomic } from './fsutil.ts';

export type EntityKind = 'works' | 'authors' | 'sources';
export type IdKind = 'doi' | 'arxiv' | 'orcid' | 'openalex';

export interface CachedEntity<T> {
  request: string;
  fetchedAt: string;
  body: T;
}

interface IdEntry {
  kind: IdKind;
  value: string;
  openalex: string;
  /** True when the API answered a lookup by this ID; false when read off a work's fields. */
  looked_up: boolean;
}

/** File names longer than this are hashed instead. */
const MAX_NAME = 180;

export class OpenAlexCache {
  readonly dir: string;
  readonly #now: () => Date;

  constructor(dir: string, now: () => Date = () => new Date()) {
    this.dir = dir;
    this.#now = now;
  }

  async readEntity<T>(kind: EntityKind, id: string): Promise<T | undefined> {
    const entry = await readJsonIfExists<CachedEntity<T>>(this.#entityFile(kind, id));
    return entry?.body;
  }

  async writeEntity(kind: EntityKind, id: string, request: string, body: unknown): Promise<void> {
    const entry: CachedEntity<unknown> = { request, fetchedAt: this.#now().toISOString(), body };
    await writeJsonAtomic(this.#entityFile(kind, id), entry, { mkdirs: true });
  }

  /** The OpenAlex ID an identifier is known to name, if any. */
  async readId(kind: IdKind, value: string): Promise<string | undefined> {
    const entry = await readJsonIfExists<IdEntry>(this.#idFile(kind, value));
    return entry && entry.value === value ? entry.openalex : undefined;
  }

  /**
   * Records which entity an identifier names. `lookedUp` entries come from the
   * API answering a lookup by that very ID, so they replace anything there.
   * Others are read off a work's fields and never replace an existing entry.
   */
  async writeId(kind: IdKind, value: string, openalex: string, lookedUp: boolean): Promise<void> {
    const file = this.#idFile(kind, value);
    if (!lookedUp) {
      const existing = await readJsonIfExists<IdEntry>(file);
      if (existing?.value === value) return;
    }
    const entry: IdEntry = { kind, value, openalex, looked_up: lookedUp };
    await writeJsonAtomic(file, entry, { mkdirs: true });
  }

  async readQuery<T>(request: string): Promise<T | undefined> {
    const entry = await readJsonIfExists<CachedEntity<T>>(this.#queryFile(request));
    return entry && entry.request === request ? entry.body : undefined;
  }

  async writeQuery(request: string, body: unknown): Promise<void> {
    const entry: CachedEntity<unknown> = { request, fetchedAt: this.#now().toISOString(), body };
    await writeJsonAtomic(this.#queryFile(request), entry, { mkdirs: true });
  }

  #entityFile(kind: EntityKind, id: string): string {
    if (!/^[WAS]\d{1,15}$/.test(id)) throw new Error(`Not an OpenAlex ID: ${id}`);
    return path.join(this.dir, kind, `${id}.json`);
  }

  #idFile(kind: IdKind, value: string): string {
    const encoded = encodeURIComponent(value);
    const name = encoded.length <= MAX_NAME ? encoded : `sha256-${sha256(value)}`;
    return path.join(this.dir, 'ids', kind, `${name}.json`);
  }

  #queryFile(request: string): string {
    return path.join(this.dir, 'queries', `${sha256(request).slice(0, 32)}.json`);
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
