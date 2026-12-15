// arXiv API client: one paper's metadata (title, abstract, dates, DOI) by
// arXiv ID, with an on-disk cache in data/cache/arxiv/.
//
// API facts (https://info.arxiv.org/help/api/user-manual.html and
// https://info.arxiv.org/help/api/tou.html, checked December 2026):
// - GET https://export.arxiv.org/api/query?id_list=<id>. A versionless ID
//   returns the latest version. id_list handles versions properly;
//   search_query=id:… doesn't.
// - The answer is an Atom feed. Each <entry> has <id> (the abs URL, with
//   version), <title>, <summary> (the abstract), <published> (v1), <updated>
//   (this version), <author><name>, and optionally <arxiv:doi>,
//   <arxiv:journal_ref> and <arxiv:primary_category term="…">.
// - Errors come back as a feed with one entry whose <id> contains
//   "api/errors#"; don't rely on the HTTP status.
// - Terms of use: "no more than one request every three seconds, and limit
//   requests to a single connection at a time", across all of your machines.
//   Requests here run one at a time, at least 3 s apart.
// - Descriptive metadata, abstracts included, is CC0 1.0.
//
// Cache: <cacheDir>/<encodeURIComponent(id)>.json holding the request, when it
// was fetched, the raw Atom XML and the parsed entry (null when arXiv doesn't
// know the ID). Nothing expires; pass `refresh` to fetch again.

import path from 'node:path';
import { readJsonIfExists, writeJsonAtomic } from './fsutil.ts';
import { type FetchFn, HttpError } from './http.ts';
import { normalizeArxiv, normalizeDoi } from './ids.ts';

export const ARXIV_API_URL = 'https://export.arxiv.org/api/query';
const TIMEOUT_MS = 30_000;
export const ARXIV_INTERVAL_MS = 3_000;

export interface ArxivEntry {
  /** Versionless arXiv ID. */
  id: string;
  /** The version the API returned (the latest). */
  version?: number;
  title: string;
  /** The abstract, with arXiv's line wrapping removed. */
  summary: string;
  /** v1's submission time (ISO 8601). */
  published?: string;
  /** This version's time. */
  updated?: string;
  authors: string[];
  doi?: string;
  journalRef?: string;
  primaryCategory?: string;
}

interface CachedArxiv {
  request: string;
  fetchedAt: string;
  atom: string;
  entry: ArxivEntry | null;
}

export class ArxivError extends Error {
  override name = 'ArxivError';
}

export interface ArxivOptions {
  /** data/cache/arxiv/ in the library. */
  cacheDir: string;
  fetch?: FetchFn;
  /** Least time between requests. Default 3 s, as arXiv's terms require. */
  intervalMs?: number;
  /** Retries after a 429 or 5xx. Default 2. */
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class ArxivClient {
  readonly cacheDir: string;
  readonly usage = { apiCalls: 0, cacheHits: 0 };
  readonly #fetch: FetchFn;
  readonly #intervalMs: number;
  readonly #maxRetries: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  /** Requests run one after another: a single connection. */
  #queue: Promise<unknown> = Promise.resolve();
  #lastEnd = -Infinity;

  constructor(opts: ArxivOptions) {
    this.cacheDir = opts.cacheDir;
    this.#fetch = opts.fetch ?? fetch;
    this.#intervalMs = opts.intervalMs ?? ARXIV_INTERVAL_MS;
    this.#maxRetries = opts.maxRetries ?? 2;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#now = opts.now ?? Date.now;
  }

  /** A paper's metadata by arXiv ID (any form normalizeArxiv takes). Undefined if arXiv doesn't know it. */
  async getEntry(ref: string, opts: { refresh?: boolean } = {}): Promise<ArxivEntry | undefined> {
    const id = normalizeArxiv(ref);
    if (!id) throw new Error(`Not an arXiv ID: ${ref}`);
    const file = path.join(this.cacheDir, `${encodeURIComponent(id)}.json`);
    if (!opts.refresh) {
      const cached = await readJsonIfExists<CachedArxiv>(file);
      if (cached && 'entry' in cached) {
        this.usage.cacheHits++;
        return cached.entry ?? undefined;
      }
    }
    const request = `?id_list=${encodeURIComponent(id)}`;
    const atom = await this.#serial(() => this.#get(`${ARXIV_API_URL}${request}`));
    const entry = parseArxivFeed(atom, id);
    const record: CachedArxiv = { request, fetchedAt: new Date(this.#now()).toISOString(), atom, entry: entry ?? null };
    await writeJsonAtomic(file, record, { mkdirs: true });
    return entry;
  }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #get(url: string): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      const wait = this.#lastEnd + this.#intervalMs - this.#now();
      if (wait > 0) await this.#sleep(wait);
      this.usage.apiCalls++;
      let res: Response;
      let body: string;
      try {
        res = await this.#fetch(url, { headers: { Accept: 'application/atom+xml' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
        body = await res.text();
      } finally {
        this.#lastEnd = this.#now();
      }
      if (res.ok) return body;
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= this.#maxRetries) throw new HttpError(url, res.status, body);
      const after = Number(res.headers.get('retry-after'));
      await this.#sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 60) * 1000 : this.#intervalMs * 2 ** (attempt + 1));
    }
  }
}

/**
 * The entry for `id` in an arXiv Atom feed, or undefined when the feed has
 * none. Throws ArxivError on an error entry.
 */
export function parseArxivFeed(atom: string, id: string): ArxivEntry | undefined {
  for (const [, body] of atom.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/g)) {
    const entryId = text(body!, 'id') ?? '';
    if (/\/api\/errors/.test(entryId)) throw new ArxivError(`arXiv API error for ${id}: ${text(body!, 'summary') ?? entryId}`);
    const m = /arxiv\.org\/abs\/(.+?)(?:v(\d+))?$/.exec(entryId);
    if (!m || normalizeArxiv(m[1]!) !== id) continue;
    const title = clean(text(body!, 'title') ?? '');
    if (!title) continue;
    const authors = [...body!.matchAll(/<author\b[^>]*>([\s\S]*?)<\/author>/g)].map(([, a]) => clean(text(a!, 'name') ?? '')).filter(Boolean);
    const doi = normalizeDoi(clean(text(body!, 'arxiv:doi') ?? ''));
    const journalRef = clean(text(body!, 'arxiv:journal_ref') ?? '');
    const primaryCategory = /<arxiv:primary_category\b[^>]*\bterm="([^"]+)"/.exec(body!)?.[1];
    return {
      id,
      ...(m[2] ? { version: Number(m[2]) } : {}),
      title,
      summary: cleanAbstract(text(body!, 'summary') ?? ''),
      ...(text(body!, 'published') ? { published: text(body!, 'published')!.trim() } : {}),
      ...(text(body!, 'updated') ? { updated: text(body!, 'updated')!.trim() } : {}),
      authors,
      ...(doi ? { doi } : {}),
      ...(journalRef ? { journalRef } : {}),
      ...(primaryCategory ? { primaryCategory: decodeXml(primaryCategory) } : {}),
    };
  }
  return undefined;
}

function text(xml: string, tag: string): string | undefined {
  const escaped = tag.replace(':', '\\:');
  const m = new RegExp(`<${escaped}\\b[^>]*>([\\s\\S]*?)</${escaped}>`).exec(xml);
  return m ? decodeXml(m[1]!.replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1')) : undefined;
}

function clean(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** arXiv wraps abstracts at ~80 columns. Keep paragraph breaks, join the rest. */
export function cleanAbstract(value: string): string {
  return value
    .trim()
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n');
}

function decodeXml(value: string): string {
  return value.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/gi, (_, dec?: string, hex?: string, name?: string) => {
    if (dec) return String.fromCodePoint(Number(dec));
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[name!.toLowerCase()]!;
  });
}
