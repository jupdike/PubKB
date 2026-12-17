// OpenAlex client: lookups by ID, batched fetches, title and author searches,
// filtered work lists, the published version of a preprint, an on-disk cache
// and rate limiting.
//
// API facts (https://help.openalex.org/, checked December 2026):
// - The key goes in the Authorization header (OpenAlex also accepts
//   ?api_key=), which keeps it out of URLs, logs and cache keys. No mailto:
//   the polite pool is gone.
// - Costs per call: singleton GET free, list/filter $0.0001, search $0.001.
//   4xx and 5xx cost nothing. The cost of each call is in X-RateLimit-Cost-USD.
//   So: singletons first, filters for batches, search only when nothing else works.
// - A free key allows 30 requests a second and $1 a day. A 429's body has a
//   `reason`: requests_per_second, first_dollar, daily_budget, …
// - A merged ID answers 200 with the surviving work, whose `id` differs.
// - `/works/arxiv:<id>` and `/works/doi:<doi>` find the work holding that
//   identifier, which may be the published work when the preprint was merged
//   into it. OR filters take up to 100 values.
// - GET /rate-limit is free. A wrong key returns 401; a key that isn't
//   activated yet returns 403.

import { type FetchFn, getJson, HttpError } from './http.ts';
import {
  normalizeArxiv,
  normalizeDoi,
  normalizeOpenAlexId,
  normalizeOrcid,
  normalizeTitle,
  parseWorkRef,
  type WorkFacts,
} from './ids.ts';
import { type EntityKind, OpenAlexCache } from './openalex-cache.ts';

export const OPENALEX_BASE_URL = 'https://api.openalex.org/';
const TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------------------
// The parts of OpenAlex's objects pubkb reads. The cache keeps whole responses.

export interface DehydratedSource {
  id: string;
  display_name?: string | null;
  issn_l?: string | null;
  issn?: string[] | null;
  /** journal, conference, repository, ebook platform, book series, other, metadata */
  type?: string | null;
  is_preprint_repository?: boolean;
}

export interface Location {
  doi?: string | null;
  is_oa?: boolean;
  landing_page_url?: string | null;
  pdf_url?: string | null;
  source?: DehydratedSource | null;
  license?: string | null;
  version?: 'submittedVersion' | 'acceptedVersion' | 'publishedVersion' | null;
  is_accepted?: boolean;
  is_published?: boolean;
}

export interface Authorship {
  author_position?: 'first' | 'middle' | 'last';
  author: { id: string | null; display_name?: string | null; orcid?: string | null };
  institutions?: { id: string | null; display_name?: string | null; ror?: string | null; country_code?: string | null; type?: string | null }[];
  raw_author_name?: string | null;
  is_corresponding?: boolean;
}

export interface Work {
  id: string;
  doi?: string | null;
  ids?: { openalex?: string; doi?: string; arxiv?: string; mag?: string; pmid?: string; pmcid?: string };
  title?: string | null;
  display_name?: string | null;
  publication_year?: number | null;
  publication_date?: string | null;
  /** article, preprint, book-chapter, dissertation, … */
  type?: string | null;
  authorships?: Authorship[];
  /** List endpoints return at most 100 authorships; singletons return them all. */
  is_authors_truncated?: boolean;
  primary_location?: Location | null;
  locations?: Location[];
  best_oa_location?: Location | null;
  open_access?: { is_oa?: boolean; oa_status?: string; oa_url?: string | null };
  referenced_works?: string[];
  referenced_works_count?: number;
  cited_by_count?: number;
  indexed_in?: string[];
}

export interface Author {
  id: string;
  orcid?: string | null;
  display_name?: string | null;
  display_name_alternatives?: string[] | null;
  ids?: { openalex?: string; orcid?: string };
  works_count?: number;
  cited_by_count?: number;
  /** The institutions of the author's most recent year that names any. */
  last_known_institutions?: { id: string; display_name?: string; ror?: string | null; country_code?: string | null }[] | null;
}

export interface Source extends DehydratedSource {
  ids?: { openalex?: string; issn_l?: string; issn?: string[]; wikidata?: string };
  host_organization?: string | null;
  host_organization_name?: string | null;
}

interface ListResponse<T> {
  meta?: { count?: number; per_page?: number; cost_usd?: number; merged_ids?: { id: string; merge_into_id: string }[] };
  results: T[];
}

// ---------------------------------------------------------------------------

/** An error response from OpenAlex. `reason` is set on 429s (and some 5xx). */
export class OpenAlexError extends HttpError {
  override name = 'OpenAlexError';
  readonly reason?: string;
  constructor(url: string, status: number, body: string) {
    super(url, status, body);
    try {
      const reason = (JSON.parse(body) as { reason?: unknown }).reason;
      if (typeof reason === 'string') this.reason = reason;
    } catch {
      // Not JSON; no reason.
    }
  }
}

export class OpenAlexKeyMissingError extends Error {
  override name = 'OpenAlexKeyMissingError';
  constructor() {
    super('OPENALEX_API_KEY is not set, and the answer is not in the cache. (Free key: https://openalex.org/settings/api)');
  }
}

export interface OpenAlexOptions {
  /** Sent as a Bearer token. Without it only the cache answers. */
  apiKey?: string;
  /** data/cache/openalex/ in the library. */
  cacheDir: string;
  fetch?: FetchFn;
  /** Default 10, a third of the free key's 30. */
  requestsPerSecond?: number;
  /** Retries after a 429 or a 5xx. Default 3. */
  maxRetries?: number;
  /** Longest wait pubkb accepts before a retry. Longer waits throw. Default 60 s. */
  maxWaitMs?: number;
  /** For tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface Usage {
  /** Calls that reached the API, retries included. */
  apiCalls: number;
  /** Answers read from the cache. */
  cacheHits: number;
  /** What the API reported this client's calls cost. */
  spentUsd: number;
  /** The day's remaining budget, as of the last response that reported it. */
  remainingUsd?: number;
}

export interface LookupOptions {
  /** Skip the cache and fetch again. The answer still goes into the cache. */
  refresh?: boolean;
}

export interface BatchResult {
  /** Requested W-id → work. A merged ID maps to the surviving work. */
  works: Map<string, Work>;
  /** Requested W-ids OpenAlex doesn't know (deleted, or never existed). */
  missing: string[];
}

export type VersionResult =
  /** The work's record already includes a published version (or it was never a preprint). */
  | { kind: 'published'; key: string; aliases: string[]; work: Work }
  /** A separate published work was found. Key it to the published version; the preprint's W-id is an alias. */
  | { kind: 'found'; key: string; aliases: string[]; published: Work; preprint: Work }
  /** Only the preprint is known so far. */
  | { kind: 'preprint-only'; key: string; aliases: string[]; preprint: Work }
  /** Several works could be the published version. The human chooses (CLAUDE.md, hard rule 6). */
  | { kind: 'ambiguous'; key: string; aliases: string[]; preprint: Work; candidates: Work[] };

const BATCH_SIZE = 100;
/** OpenAlex's largest page. */
export const MAX_PER_PAGE = 200;

export interface OpenAccessLocation {
  /** The landing page (or the PDF's URL when there's no landing page). */
  url: string;
  pdfUrl?: string;
  source?: string;
  version?: string;
  license?: string;
  /** OpenAlex's best_oa_location. */
  best?: boolean;
}

/**
 * Where open-access copies of a work are, best first, for the human to fetch.
 * pubkb never downloads them (CLAUDE.md, rule 4).
 */
export function openAccessLocations(...works: (Work | undefined)[]): OpenAccessLocation[] {
  const out: OpenAccessLocation[] = [];
  const seen = new Set<string>();
  const add = (l: Location | null | undefined, best: boolean) => {
    const url = l?.landing_page_url ?? l?.pdf_url;
    if (!l || !url || seen.has(url)) return;
    seen.add(url);
    if (l.pdf_url) seen.add(l.pdf_url);
    out.push({
      url,
      ...(l.pdf_url && l.pdf_url !== url ? { pdfUrl: l.pdf_url } : {}),
      ...(l.source?.display_name ? { source: l.source.display_name } : {}),
      ...(l.version ? { version: l.version } : {}),
      ...(l.license ? { license: l.license } : {}),
      ...(best ? { best: true } : {}),
    });
  };
  for (const w of works) if (w) add(w.best_oa_location, true);
  for (const w of works) for (const l of w?.locations ?? []) if (l.is_oa) add(l, false);
  for (const w of works) add(w?.open_access?.oa_url ? { landing_page_url: w.open_access.oa_url } : undefined, false);
  return out;
}

export class OpenAlexClient {
  readonly cache: OpenAlexCache;
  readonly usage: Usage = { apiCalls: 0, cacheHits: 0, spentUsd: 0 };
  readonly #apiKey?: string;
  readonly #fetch: FetchFn;
  readonly #intervalMs: number;
  readonly #maxRetries: number;
  readonly #maxWaitMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  #nextSlot = 0;

  constructor(opts: OpenAlexOptions) {
    this.#apiKey = opts.apiKey;
    this.#fetch = opts.fetch ?? fetch;
    this.#intervalMs = 1000 / (opts.requestsPerSecond ?? 10);
    this.#maxRetries = opts.maxRetries ?? 3;
    this.#maxWaitMs = opts.maxWaitMs ?? 60_000;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#now = opts.now ?? Date.now;
    this.cache = new OpenAlexCache(opts.cacheDir, () => new Date(this.#now()));
  }

  // -- Works ----------------------------------------------------------------

  /** A work by W-id, DOI or arXiv ID (see parseWorkRef). Undefined if OpenAlex doesn't know it. */
  async getWork(ref: string, opts: LookupOptions = {}): Promise<Work | undefined> {
    const parsed = parseWorkRef(ref);
    if (!parsed) throw new Error(`Not a W-id, DOI or arXiv ID: ${ref}`);
    if (parsed.kind === 'openalex') return this.getWorkById(parsed.id, opts);
    if (parsed.kind === 'doi') return this.getWorkByDoi(parsed.doi, opts);
    return this.getWorkByArxiv(parsed.id, opts);
  }

  /** A work by W-id. If the ID was merged, the surviving work (whose `id` differs). */
  async getWorkById(id: string, opts: LookupOptions = {}): Promise<Work | undefined> {
    const w = normalizeOpenAlexId(id, 'W');
    if (!w) throw new Error(`Not an OpenAlex work ID: ${id}`);
    if (!opts.refresh) {
      const cached = (await this.cache.readEntity<Work>('works', w)) ?? (await this.#cachedVia<Work>('openalex', w));
      if (cached) return this.#hit(cached);
    }
    return this.#lookup<Work>('works', `/works/${w}`, 'openalex', w);
  }

  async getWorkByDoi(doi: string, opts: LookupOptions = {}): Promise<Work | undefined> {
    const d = normalizeDoi(doi);
    if (!d) throw new Error(`Not a DOI: ${doi}`);
    const arxiv = normalizeArxiv(d);
    if (arxiv) return this.getWorkByArxiv(arxiv, opts);
    if (!opts.refresh) {
      const cached = await this.#cachedVia<Work>('doi', d);
      if (cached) return this.#hit(cached);
    }
    return this.#lookup<Work>('works', `/works/doi:${encodePath(d)}`, 'doi', d);
  }

  /** A work by arXiv ID. The version is dropped: one work covers every version. */
  async getWorkByArxiv(arxivId: string, opts: LookupOptions = {}): Promise<Work | undefined> {
    const a = normalizeArxiv(arxivId);
    if (!a) throw new Error(`Not an arXiv ID: ${arxivId}`);
    if (!opts.refresh) {
      const cached = await this.#cachedVia<Work>('arxiv', a);
      if (cached) return this.#hit(cached);
    }
    return this.#lookup<Work>('works', `/works/arxiv:${encodePath(a)}`, 'arxiv', a);
  }

  /**
   * Many works by W-id, 100 to a request (list cost, not search cost). Works
   * already in the cache aren't fetched.
   */
  async getWorks(ids: Iterable<string>, opts: LookupOptions = {}): Promise<BatchResult> {
    const wanted = [...new Set([...ids].map((id) => normalizeOpenAlexId(id, 'W') ?? fail(`Not an OpenAlex work ID: ${id}`)))];
    const works = new Map<string, Work>();
    const toFetch: string[] = [];
    for (const w of wanted) {
      const cached = opts.refresh
        ? undefined
        : ((await this.cache.readEntity<Work>('works', w)) ?? (await this.#cachedVia<Work>('openalex', w)));
      if (cached) {
        works.set(w, this.#hit(cached));
      } else {
        toFetch.push(w);
      }
    }

    for (let i = 0; i < toFetch.length; i += BATCH_SIZE) {
      const chunk = toFetch.slice(i, i + BATCH_SIZE);
      const res = await this.#get<ListResponse<Work>>('/works', {
        filter: `ids.openalex:${chunk.join('|')}`,
        per_page: String(BATCH_SIZE),
      });
      if (!res) continue;
      const byId = new Map<string, Work>();
      for (const work of res.body.results) {
        const id = shortId(work.id);
        byId.set(id, work);
        await this.#storeWork(work, res.request);
      }
      for (const { id, merge_into_id } of res.body.meta?.merged_ids ?? []) {
        const from = shortId(id);
        const to = shortId(merge_into_id);
        await this.cache.writeId('openalex', from, to, true);
        const work = byId.get(to) ?? (await this.getWorkById(to));
        if (work) byId.set(from, work);
      }
      for (const w of chunk) {
        const work = byId.get(w);
        if (work) works.set(w, work);
      }
    }
    return { works, missing: wanted.filter((w) => !works.has(w)) };
  }

  /** The works a work cites, batched. */
  async getReferencedWorks(work: Work, opts: LookupOptions = {}): Promise<BatchResult> {
    return this.getWorks(work.referenced_works ?? [], opts);
  }

  /**
   * Works whose title matches, most relevant first. This is a search ($0.001,
   * ten times a filter), so look up by ID first. The answer is cached by
   * request. Only an exact match of normalized titles should count as the
   * same paper, and the human confirms it (CLAUDE.md, hard rule 6).
   */
  async searchWorksByTitle(
    title: string,
    opts: LookupOptions & { year?: number; excludePreprints?: boolean; minYear?: number; limit?: number } = {},
  ): Promise<Work[]> {
    const q = normalizeTitle(title);
    if (!q) return [];
    const filters = [`title.search:${q}`];
    if (opts.year !== undefined) filters.push(`publication_year:${opts.year - 1}-${opts.year + 1}`);
    if (opts.minYear !== undefined) filters.push(`publication_year:>${opts.minYear - 1}`);
    if (opts.excludePreprints) filters.push('type:!preprint');
    const params = { filter: filters.join(','), per_page: String(opts.limit ?? 10) };

    const request = requestKey('/works', params);
    if (!opts.refresh) {
      const cached = await this.cache.readQuery<ListResponse<Work>>(request);
      if (cached) return this.#hit(cached).results;
    }
    const res = await this.#get<ListResponse<Work>>('/works', params);
    if (!res) return [];
    await this.cache.writeQuery(res.request, res.body);
    for (const work of res.body.results) await this.#storeWork(work, res.request);
    return res.body.results;
  }

  /**
   * Works that cite this one, most cited first: one filter call ($0.0001), at
   * most 200 results, cached by request. `count` is OpenAlex's total, which
   * may be more than were returned.
   */
  async getCitingWorks(id: string, opts: LookupOptions & { limit: number }): Promise<{ count: number; works: Work[] }> {
    const w = normalizeOpenAlexId(id, 'W');
    if (!w) throw new Error(`Not an OpenAlex work ID: ${id}`);
    if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > MAX_PER_PAGE) {
      throw new Error(`limit must be an integer from 1 to ${MAX_PER_PAGE}.`);
    }
    const params = { filter: `cites:${w}`, per_page: String(opts.limit), sort: 'cited_by_count:desc' };
    const request = requestKey('/works', params);
    let body = opts.refresh ? undefined : await this.cache.readQuery<ListResponse<Work>>(request);
    if (body) this.#hit(body);
    else {
      const res = await this.#get<ListResponse<Work>>('/works', params);
      body = res?.body ?? { results: [] };
      if (res) {
        await this.cache.writeQuery(res.request, res.body);
        for (const work of res.body.results) await this.#storeWork(work, res.request);
      }
    }
    return { count: body.meta?.count ?? body.results.length, works: body.results };
  }

  /**
   * Applies the version policy (docs/DATA-MODEL.md, "Work keys"): one work key
   * per work, the published version's W-id, with the preprint's W-id as an
   * alias. OpenAlex usually merges a preprint into its published work, and then
   * there's nothing to find. When it keeps a preprint separate, the published
   * version is searched for by title: a match needs the same normalized title,
   * a shared author, and not to be a preprint itself.
   */
  async findPublishedVersion(work: Work, opts: LookupOptions = {}): Promise<VersionResult> {
    const id = shortId(work.id);
    if (!isPreprintOnly(work)) return { kind: 'published', key: id, aliases: [], work };

    const title = work.title ?? work.display_name ?? '';
    const results = await this.searchWorksByTitle(title, {
      refresh: opts.refresh,
      excludePreprints: true,
      minYear: work.publication_year ? work.publication_year - 1 : undefined,
    });
    const wanted = normalizeTitle(title);
    const candidates = results.filter(
      (c) =>
        shortId(c.id) !== id &&
        !isPreprintOnly(c) &&
        normalizeTitle(c.title ?? c.display_name ?? '') === wanted &&
        sharesAuthor(work, c),
    );
    if (candidates.length === 0) return { kind: 'preprint-only', key: id, aliases: [], preprint: work };
    if (candidates.length > 1) return { kind: 'ambiguous', key: id, aliases: [], preprint: work, candidates };
    // Search results may list only the first 100 authors; fetch the full record (free).
    const published = (await this.getWorkById(shortId(candidates[0]!.id))) ?? candidates[0]!;
    return { kind: 'found', key: shortId(published.id), aliases: [id], published, preprint: work };
  }

  // -- Authors and sources --------------------------------------------------

  /** An author by OpenAlex author ID (A…) or ORCID. */
  async getAuthor(ref: string, opts: LookupOptions = {}): Promise<Author | undefined> {
    const a = normalizeOpenAlexId(ref, 'A');
    if (a) {
      if (!opts.refresh) {
        const cached = (await this.cache.readEntity<Author>('authors', a)) ?? (await this.#cachedVia<Author>('openalex', a, 'authors'));
        if (cached) return this.#hit(cached);
      }
      return this.#lookup<Author>('authors', `/authors/${a}`, 'openalex', a);
    }
    const orcid = normalizeOrcid(ref);
    if (!orcid) throw new Error(`Not an OpenAlex author ID or ORCID: ${ref}`);
    if (!opts.refresh) {
      const cached = await this.#cachedVia<Author>('orcid', orcid, 'authors');
      if (cached) return this.#hit(cached);
    }
    return this.#lookup<Author>('authors', `/authors/orcid:${orcid}`, 'orcid', orcid);
  }

  /**
   * Authors whose name matches, as OpenAlex ranks them: a search ($0.001), over
   * display_name and display_name_alternatives, whose relevance is weighted by
   * citations, so a much-cited namesake can come first. Candidates only: a name
   * never identifies a person (CLAUDE.md, rules 6 and 7). The answer is cached
   * by request, and each author as an entity, so a later lookup by A-id is free.
   */
  async searchAuthorsByName(name: string, opts: LookupOptions & { limit?: number } = {}): Promise<{ count: number; authors: Author[] }> {
    const q = normalizeTitle(name);
    if (!q) return { count: 0, authors: [] };
    const params = { search: q, per_page: String(opts.limit ?? 10) };
    const request = requestKey('/authors', params);
    let body = opts.refresh ? undefined : await this.cache.readQuery<ListResponse<Author>>(request);
    if (body) this.#hit(body);
    else {
      const res = await this.#get<ListResponse<Author>>('/authors', params);
      body = res?.body ?? { results: [] };
      if (res) {
        await this.cache.writeQuery(res.request, res.body);
        for (const a of res.body.results) await this.#storeAuthor(a, res.request);
      }
    }
    return { count: body.meta?.count ?? body.results.length, authors: body.results };
  }

  /**
   * Works matching every filter (OpenAlex ANDs them; `|` ORs values within one,
   * up to 100): one filter call ($0.0001), cached by request. `count` is
   * OpenAlex's total, which may be more than were returned.
   */
  async filterWorks(filters: string[], opts: LookupOptions & { perPage: number; sort?: string }): Promise<{ count: number; works: Work[] }> {
    if (!Number.isInteger(opts.perPage) || opts.perPage < 1 || opts.perPage > MAX_PER_PAGE) {
      throw new Error(`perPage must be an integer from 1 to ${MAX_PER_PAGE}.`);
    }
    const params: Record<string, string> = { filter: filters.join(','), per_page: String(opts.perPage) };
    if (opts.sort) params.sort = opts.sort;
    const request = requestKey('/works', params);
    let body = opts.refresh ? undefined : await this.cache.readQuery<ListResponse<Work>>(request);
    if (body) this.#hit(body);
    else {
      const res = await this.#get<ListResponse<Work>>('/works', params);
      body = res?.body ?? { results: [] };
      if (res) {
        await this.cache.writeQuery(res.request, res.body);
        for (const work of res.body.results) await this.#storeWork(work, res.request);
      }
    }
    return { count: body.meta?.count ?? body.results.length, works: body.results };
  }

  /** A source (journal, conference, repository) by OpenAlex source ID (S…). */
  async getSource(ref: string, opts: LookupOptions = {}): Promise<Source | undefined> {
    const s = normalizeOpenAlexId(ref, 'S');
    if (!s) throw new Error(`Not an OpenAlex source ID: ${ref}`);
    if (!opts.refresh) {
      const cached = (await this.cache.readEntity<Source>('sources', s)) ?? (await this.#cachedVia<Source>('openalex', s, 'sources'));
      if (cached) return this.#hit(cached);
    }
    return this.#lookup<Source>('sources', `/sources/${s}`, 'openalex', s);
  }

  // -- Internals ------------------------------------------------------------

  #hit<T>(value: T): T {
    this.usage.cacheHits++;
    return value;
  }

  /** The cached entity an identifier points to, if both are in the cache. */
  async #cachedVia<T>(kind: 'doi' | 'arxiv' | 'orcid' | 'openalex', value: string, entity: EntityKind = 'works'): Promise<T | undefined> {
    const target = await this.cache.readId(kind, value);
    return target ? this.cache.readEntity<T>(entity, target) : undefined;
  }

  /** A singleton lookup (free). Caches the entity and the identifier it was looked up by. */
  async #lookup<T extends { id: string }>(
    entity: EntityKind,
    path: string,
    kind: 'doi' | 'arxiv' | 'orcid' | 'openalex',
    value: string,
  ): Promise<T | undefined> {
    const res = await this.#get<T>(path, {});
    if (!res) return undefined;
    const id = shortId(res.body.id);
    if (entity === 'works') await this.#storeWork(res.body as unknown as Work, res.request);
    else await this.cache.writeEntity(entity, id, res.request, res.body);
    if (kind !== 'openalex' || value !== id) await this.cache.writeId(kind, value, id, true);
    if (entity === 'authors') {
      const orcid = normalizeOrcid((res.body as unknown as Author).orcid ?? '');
      if (orcid) await this.cache.writeId('orcid', orcid, id, false);
    }
    return res.body;
  }

  /** Caches an author from a list response (lists return whole author objects) and indexes its ORCID. */
  async #storeAuthor(author: Author, request: string): Promise<void> {
    const id = shortId(author.id);
    await this.cache.writeEntity('authors', id, request, author);
    const orcid = normalizeOrcid(author.orcid ?? '');
    if (orcid) await this.cache.writeId('orcid', orcid, id, false);
  }

  /** Caches a work and indexes its DOIs and arXiv ID, so later lookups by them need no call. */
  async #storeWork(work: Work, request: string): Promise<void> {
    const id = shortId(work.id);
    // A list response may cut the author list short; don't let it replace a full record.
    if (!work.is_authors_truncated) await this.cache.writeEntity('works', id, request, work);
    else if (!(await this.cache.readEntity('works', id))) return;

    const dois = new Set<string>();
    for (const doi of [work.doi, work.ids?.doi, ...(work.locations ?? []).map((l) => l.doi)]) {
      const d = doi ? normalizeDoi(doi) : undefined;
      if (d) dois.add(d);
    }
    const arxivs = new Set<string>();
    if (work.ids?.arxiv) arxivs.add(normalizeArxiv(work.ids.arxiv) ?? '');
    for (const d of dois) {
      const a = normalizeArxiv(d);
      if (a) arxivs.add(a);
      else await this.cache.writeId('doi', d, id, false);
    }
    for (const a of arxivs) if (a) await this.cache.writeId('arxiv', a, id, false);
  }

  /**
   * One GET, rate-limited and retried. Returns undefined on 404. The request
   * key is the path and query: the API key travels in a header, never here.
   */
  async #get<T>(path: string, params: Record<string, string>): Promise<{ body: T; request: string } | undefined> {
    if (!this.#apiKey) throw new OpenAlexKeyMissingError();
    const request = requestKey(path, params);
    const url = new URL(request.slice(1), OPENALEX_BASE_URL).href;

    for (let attempt = 0; ; attempt++) {
      await this.#throttle();
      this.usage.apiCalls++;
      const res = await this.#fetch(url, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${this.#apiKey}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await res.text();
      this.#recordCost(res.headers);
      if (res.ok) return { body: JSON.parse(text) as T, request };
      if (res.status === 404) return undefined;

      const err = new OpenAlexError(url, res.status, text);
      const wait = this.#retryWait(res, err, attempt);
      if (wait === undefined) throw err;
      await this.#sleep(wait);
    }
  }

  /** How long to wait before retrying, or undefined to give up. */
  #retryWait(res: Response, err: OpenAlexError, attempt: number): number | undefined {
    if (attempt >= this.#maxRetries) return undefined;
    const retryable =
      (res.status === 429 && err.reason !== 'daily_budget' && err.reason !== 'not_enough_credits') ||
      ([500, 502, 503].includes(res.status)) ||
      (res.status === 504 && err.reason !== 'query_timeout');
    if (!retryable) return undefined;

    const header = Number(res.headers.get('retry-after'));
    let body: number | undefined;
    try {
      const v = (JSON.parse(err.body) as { retryAfter?: unknown }).retryAfter;
      if (typeof v === 'number') body = v;
    } catch {
      // Not JSON.
    }
    const seconds = Number.isFinite(header) && header > 0 ? header : body;
    const wait = seconds !== undefined ? Math.ceil(seconds * 1000) : 1000 * 2 ** attempt;
    return wait <= this.#maxWaitMs ? wait : undefined;
  }

  /** Spaces request starts at least 1/requestsPerSecond apart, across concurrent callers. */
  async #throttle(): Promise<void> {
    const now = this.#now();
    const slot = Math.max(now, this.#nextSlot);
    this.#nextSlot = slot + this.#intervalMs;
    if (slot > now) await this.#sleep(slot - now);
  }

  #recordCost(headers: Headers): void {
    const cost = Number(headers.get('x-ratelimit-cost-usd'));
    if (Number.isFinite(cost) && cost > 0) this.usage.spentUsd += cost;
    const remaining = headers.get('x-ratelimit-remaining-usd');
    if (remaining !== null && Number.isFinite(Number(remaining))) this.usage.remainingUsd = Number(remaining);
  }
}

/** A client for this library's cache, with the configured key. */
export function openAlexClient(
  config: { secrets: { openalexApiKey?: string } },
  cacheDir: string,
  opts: Omit<OpenAlexOptions, 'apiKey' | 'cacheDir'> = {},
): OpenAlexClient {
  return new OpenAlexClient({ ...opts, apiKey: config.secrets.openalexApiKey, cacheDir });
}

/** `https://openalex.org/W123` → `W123`. */
export function shortId(id: string): string {
  return id.slice(id.lastIndexOf('/') + 1);
}

/**
 * True when every version OpenAlex has of this work is a preprint: its type is
 * `preprint` and no location is a published version outside a repository.
 */
export function isPreprintOnly(work: Work): boolean {
  if (work.type !== 'preprint') return false;
  return !(work.locations ?? []).some((l) => l.is_published && l.source?.type !== 'repository');
}

/** A work's title and authors, for likelySameWork. */
export function workFacts(w: Work): WorkFacts {
  return {
    title: (w.title ?? w.display_name ?? '').replace(/<[^>]+>/g, ' '),
    authors: (w.authorships ?? []).map((a) => ({
      ...(a.author.id ? { openalex: shortId(a.author.id) } : {}),
      ...(a.author.display_name || a.raw_author_name ? { name: (a.author.display_name ?? a.raw_author_name)! } : {}),
    })),
  };
}

/** True when two works share an author: by OpenAlex author ID, or failing that by surname. */
export function sharesAuthor(a: Work, b: Work): boolean {
  const ids = new Set((a.authorships ?? []).map((x) => x.author.id).filter(Boolean));
  if ((b.authorships ?? []).some((x) => x.author.id && ids.has(x.author.id))) return true;
  // Author IDs can differ between two records of one paper; fall back to surnames.
  const surnames = new Set((a.authorships ?? []).map(surname).filter(Boolean));
  return (b.authorships ?? []).some((x) => {
    const s = surname(x);
    return s !== '' && surnames.has(s);
  });
}

function surname(a: Authorship): string {
  const words = normalizeTitle(a.author.display_name ?? a.raw_author_name ?? '').split(' ');
  return words.at(-1) ?? '';
}

/**
 * The path and sorted query of a request: the cache key, and never the API key.
 * Spaces become %20, not +, which OpenAlex filters read as AND. Filter
 * punctuation (: | , ! >) stays readable.
 */
function requestKey(path: string, params: Record<string, string>): string {
  const query = Object.entries(params)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeQuery(k)}=${encodeQuery(v)}`)
    .join('&');
  return query ? `${path}?${query}` : path;
}

function encodeQuery(value: string): string {
  return encodeURIComponent(value).replace(/%(3A|7C|2C|3E)/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** Encodes an identifier for a URL path, keeping its slashes (DOIs have them). */
function encodePath(value: string): string {
  return value.split('/').map(encodeURIComponent).join('/');
}

function fail(message: string): never {
  throw new Error(message);
}

export interface RateLimit {
  daily_budget_usd: number;
  daily_used_usd: number;
  daily_remaining_usd: number;
  resets_at: string;
  per_second_limits?: { all_requests?: number };
}

export async function getRateLimit(apiKey: string, fetchFn: FetchFn = fetch): Promise<RateLimit> {
  const body = await getJson<{ rate_limit?: RateLimit }>(
    fetchFn,
    new URL('rate-limit', OPENALEX_BASE_URL).href,
    { Authorization: `Bearer ${apiKey}` },
    TIMEOUT_MS,
  );
  if (!body.rate_limit) throw new Error('OpenAlex /rate-limit response had no rate_limit field.');
  return body.rate_limit;
}
