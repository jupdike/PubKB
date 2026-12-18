// The pubkb MCP tools (docs/MCP.md), as plain functions over src/core/.
// src/mcp.ts wires them to the protocol. Each returns JSON with `key` and
// `thoughtId` when they're known, and what it cost: OpenAlex calls and
// dollars, arXiv calls, TheBrain reads and writes.
//
// The write tools run one at a time, so two quick calls can't both decide a
// thought is missing and each make one. They never delete anything but a
// Status tag that a higher one replaces (CLAUDE.md, rule 10).

import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ArxivClient } from './core/arxiv.ts';
import { BrainWriter, statusOf } from './core/brain.ts';
import { CHART_ATTACHMENT, CHART_PAGE_PATH, CHART_PATH, citationChart, GraphvizError } from './core/chart.ts';
import { type Config, localBaseUrl } from './core/config.ts';
import { isUnreachable, unreachableReason } from './core/http.ts';
import { likelySameWork, normalizeDoi, normalizeOpenAlexId, normalizeOrcid, normalizeTitle, type WorkFacts } from './core/ids.ts';
import { type AddAuthorsResult, addAuthors } from './core/authors.ts';
import type { OrcidClient } from './core/surnames.ts';
import { authorCandidates, CandidateError } from './core/author-candidates.ts';
import { setAbstract, type SetAbstractResult } from './core/abstract.ts';
import { markGarbled, type MarkGarbledResult } from './core/garbled.ts';
import { ingest, type NewWork, titleOf } from './core/ingest.ts';
import { byCitations, frontierCandidates, frontierPool, rankFrontier, stubOf } from './core/fanout.ts';
import { fileAsReprint, type ReprintResult } from './core/reprint.ts';
import { libraryPaths } from './core/library.ts';
import { type PdfVersion, readMeta, type Transcribed, type WorkMeta } from './core/meta.ts';
import type { OpenAccessLocation, OpenAlexClient } from './core/openalex.ts';
import { isPreprintOnly, shortId, type Work, workFacts } from './core/openalex.ts';
import type { TheBrainClient } from './core/thebrain.ts';
import { localWorkUrls, publicWorkUrls } from './core/urls.ts';
import {
  type BrainAccess,
  parseReference,
  readAllMeta,
  type ResolvedWork,
  resolveWork,
  type Status,
  thoughtsByUrls,
  viewThought,
  WorkRefError,
} from './core/works.ts';

/** A mistake in the call, or a refusal: the message is for the agent, and nothing was changed. */
export class ToolError extends Error {
  override name = 'ToolError';
}

export interface ToolContext {
  config: Pick<Config, 'libraryDir' | 'port' | 'publicAbstracts' | 'textExtraction' | 'brainId'>;
  openalex: OpenAlexClient;
  arxiv: ArxivClient;
  /** For authors' surnames. Without one, they're guessed. */
  orcid?: OrcidClient;
  /** The local API client, or why there isn't one. */
  thebrain: TheBrainClient | string;
}

/** What pubkb_get and pubkb_read_text say about a text layer the human marked garbled. */
export const GARBLED_NOTE =
  "The human marked this PDF's text layer garbled (a poor OCR layer, say): don't trust or quote the text. Read the pages from pdfPath instead.";

export const READ_TEXT_DEFAULT = 20_000;
export const READ_TEXT_MAX = 100_000;
export const FRONTIER_DEFAULT = 20;
export const FRONTIER_MAX = 100;
/** New stubs one expansion makes by default, and at most. */
export const EXPAND_DEFAULT = 10;
export const EXPAND_MAX = 50;
const SEARCH_NOTE =
  "TheBrain's search lags its writes by up to 15 s, so a stub made just now may be missing here. Its DOI, arXiv ID or W-id finds it at once.";

/** A reference's status: a Status tag, or `absent` when neither the library nor the brain has the work. */
export type RefStatus = Status | 'absent';

interface Usage {
  openalex: { apiCalls: number; cacheHits: number; spentUsd: number };
  arxiv: { apiCalls: number; cacheHits: number };
  thebrain?: { reads: number; writes: number };
}

export class PubkbTools {
  readonly #ctx: ToolContext;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(ctx: ToolContext) {
    this.#ctx = ctx;
  }

  // ---- Read ------------------------------------------------------------------

  async find(a: { query: string; status?: Status; year?: number; limit?: number }) {
    return this.#metered(async () => {
      const limit = a.limit ?? 20;
      const query = a.query.trim();
      if (!query) throw new ToolError('query is empty.');
      let matches: Match[] = [];
      let note: string | undefined;
      let brainError: string | undefined;

      if (parseReference(query)) {
        // An identifier: the library, then the brain's URL attachments. Exact, and no lag.
        try {
          matches = [matchOf(await this.#resolve(query), 'identifier')];
        } catch (err) {
          if (!(err instanceof WorkRefError)) throw err;
          note = err.message;
        }
      } else {
        // A title: the library's meta files, then TheBrain's search for stubs.
        const q = normalizeTitle(query);
        const words = q.split(' ').filter(Boolean);
        const ranked: { rank: number; m: WorkMeta }[] = [];
        for (const m of await readAllMeta(this.#ctx.config.libraryDir)) {
          const t = normalizeTitle(m.title ?? '');
          const tw = new Set(t.split(' '));
          const rank = t === q ? 0 : t.includes(q) ? 1 : words.every((w) => tw.has(w)) ? 2 : -1;
          if (rank >= 0) ranked.push({ rank, m });
        }
        ranked.sort((x, y) => x.rank - y.rank || (x.m.title ?? '').localeCompare(y.m.title ?? ''));
        matches = ranked.map(({ rank, m }) => ({
          key: m.key,
          ...(m.brain?.thoughtId ? { thoughtId: m.brain.thoughtId } : {}),
          status: m.status ?? 'verified',
          ...(m.title ? { title: m.title } : {}),
          ...(m.year ? { year: m.year } : {}),
          ids: { ...m.ids },
          in: 'library' as const,
          matchedBy: rank === 0 ? 'title (exact)' : rank === 1 ? 'title (contains the query)' : 'title (all its words)',
        }));
        const b = this.#brain();
        if (b) {
          try {
            const pubType = (await b.client.getTypes(b.brainId)).find((t) => t.name?.trim().toLowerCase() === 'publication');
            const known = new Set(matches.map((m) => m.thoughtId).filter(Boolean));
            const hits = (await b.client.searchNames(b.brainId, query, 50)).filter((t) => pubType && t.typeId === pubType.id && !known.has(t.id));
            for (const t of hits.slice(0, limit)) {
              const w = await this.#resolve(t.id).catch(() => undefined);
              if (w && !(w.key && matches.some((m) => m.key === w.key))) matches.push(matchOf(w, 'title (TheBrain search)'));
            }
          } catch (err) {
            brainError = brainMessage(err);
          }
        }
        note = SEARCH_NOTE;
      }

      const filtered = matches.filter((m) => (!a.status || m.status === a.status) && (!a.year || m.year === a.year));
      return {
        query,
        matches: filtered.slice(0, limit),
        ...(filtered.length > limit ? { more: filtered.length - limit } : {}),
        ...(note ? { note } : {}),
        ...(brainError ? { brainError } : {}),
      };
    });
  }

  async get(a: { work: string }) {
    return this.#metered(async () => {
      const w = await this.#resolve(a.work);
      const b = this.#brain();
      let brain: object | undefined;
      if (w.thoughtId && b) {
        try {
          const v = w.thought ?? (await viewThought(b, w.thoughtId));
          brain = v
            ? { name: v.name, type: v.type, tags: v.tags, parents: v.parents, children: v.children, jumps: v.jumps, urls: v.urls }
            : { error: `thought ${w.thoughtId} isn't in the brain any more. Run pubkb sync ${w.key ?? ''}`.trim() };
        } catch (err) {
          brain = { error: brainMessage(err) };
        }
      } else if (!w.thoughtId) brain = { error: b ? 'no thought yet: run pubkb sync' : this.#brainUnavailable() };
      const pub = Object.fromEntries(Object.entries(publicWorkUrls(w.ids)).filter(([, v]) => v));
      return {
        ...head(w),
        status: w.status,
        title: w.title,
        year: w.year,
        ids: w.ids,
        aliases: w.aliases,
        in: w.in,
        resolvedBy: w.resolvedBy,
        urls: { ...(w.meta ? { local: this.#localUrls(w.meta) } : {}), public: pub },
        ...(w.meta ? { pdfPath: await this.#pdfPath(w.meta) } : {}),
        ...(w.meta?.text?.garbled ? { garbled: w.meta.text.garbled, note: GARBLED_NOTE } : {}),
        brain,
        ...(w.meta ? { meta: w.meta } : {}),
      };
    });
  }

  async readAbstract(a: { work: string }) {
    return this.#metered(async () => {
      const w = await this.#resolve(a.work);
      const file = w.meta?.abstract?.file;
      if (file) {
        const markdown = (await readFile(path.join(this.#ctx.config.libraryDir, 'data', file), 'utf8')).trim();
        const { source, public: isPublic, clippedBy, transcribed } = w.meta!.abstract!;
        return { ...head(w), source, public: isPublic ?? false, ...(clippedBy ? { clippedBy } : {}), ...(transcribed ? { transcribed } : {}), markdown };
      }
      if (w.ids.arxiv) {
        const entry = await this.#ctx.arxiv.getEntry(w.ids.arxiv);
        if (entry?.summary) {
          return {
            ...head(w),
            source: 'arxiv',
            public: true,
            markdown: entry.summary,
            note: `From the arXiv API (cached in data/cache/arxiv/): ${w.meta ? 'no abstract was clipped from the PDF' : 'the library has no PDF of this work'}.`,
          };
        }
      }
      throw new ToolError(
        w.meta
          ? w.meta.text?.status === 'unavailable'
            ? `${w.key} has no abstract: its PDF has no text layer to clip one from, and it has no arXiv ID. Read its pages from pdfPath (pubkb_read_text gives it).`
            : `${w.key} has no abstract: none could be clipped from its PDF, and it has no arXiv ID. Read the text with pubkb_read_text.`
          : `The library has no PDF of ${a.work}, and it has no arXiv ID, so pubkb has no abstract for it.`,
      );
    });
  }

  async readText(a: { work: string; offset?: number; limit?: number }) {
    return this.#metered(async () => {
      const w = await this.#resolve(a.work);
      if (!w.meta) throw new ToolError(`The library has no PDF of ${a.work} (it's a ${w.status ?? 'stub'} thought), so there's no text. pubkb_add lists open-access copies.`);
      const pdfPath = await this.#pdfPath(w.meta);
      if (w.meta.text?.status !== 'ok' || !w.meta.text.file) {
        return {
          ...head(w),
          status: 'unavailable',
          text: null,
          pdfPath,
          note:
            'The PDF has no usable text layer (scanned, or fonts pdftotext cannot decode). Read its pages from pdfPath. To file the ' +
            'abstract printed there, transcribe it exactly as printed and pass it to pubkb_set_abstract with transcribed: pages.',
        };
      }
      const text = await readFile(path.join(this.#ctx.config.libraryDir, 'data', w.meta.text.file), 'utf8');
      const offset = a.offset ?? 0;
      const limit = a.limit ?? READ_TEXT_DEFAULT;
      const end = Math.min(text.length, offset + limit);
      const pageAt = (i: number) => (text.slice(0, i).match(/\f/g)?.length ?? 0) + 1;
      const garbled = w.meta.text.garbled;
      return {
        ...head(w),
        ...(garbled ? { garbled, note: GARBLED_NOTE } : {}),
        offset,
        length: text.length,
        nextOffset: end < text.length ? end : null,
        ...(offset < text.length ? { pages: { from: pageAt(offset), to: pageAt(Math.max(offset, end - 1)), of: w.meta.pdf?.pages ?? pageAt(text.length) } } : {}),
        text: text.slice(offset, end),
        pdfPath,
      };
    });
  }

  async references(a: { work: string; status?: RefStatus }) {
    return this.#metered(async () => {
      const w = await this.#resolve(a.work);
      const refs = await this.#referencesOf(w, a.work);
      const { items, brainError } = await this.#statuses(refs);
      // Titles for works the library doesn't have: the cache, then one filter per 100 ($0.0001).
      const untitled = items.filter((i) => !i.title).map((i) => i.openalex);
      if (untitled.length) {
        const { works } = await this.#ctx.openalex.getWorks(untitled);
        for (const i of items) if (!i.title && works.get(i.openalex)) Object.assign(i, describeWork(works.get(i.openalex)!), { openalex: i.openalex });
      }
      const shown = a.status ? items.filter((i) => i.status === a.status) : items;
      return { ...head(w), count: refs.length, references: shown, ...(brainError ? { brainError } : {}) };
    });
  }

  async citedBy(a: { work: string; scope: 'brain' | 'openalex'; limit: number }) {
    return this.#metered(async () => {
      const w = await this.#resolve(a.work);
      if (a.scope === 'brain') {
        const b = this.#brain();
        if (!b) throw new ToolError(this.#brainUnavailable());
        if (!w.thoughtId) throw new ToolError(`${a.work} has no thought in the brain yet. Run pubkb sync ${w.key ?? ''}`.trim());
        const g = await b.client.getGraph(b.brainId, w.thoughtId);
        const pubType = (await b.client.getTypes(b.brainId)).find((t) => t.name?.trim().toLowerCase() === 'publication');
        // Cites: the cited work is the parent, so the works citing it are its Publication children.
        const children = (g.children ?? []).filter((c) => pubType && c.typeId === pubType.id);
        const byThought = new Map((await readAllMeta(this.#ctx.config.libraryDir)).flatMap((m) => (m.brain?.thoughtId ? [[m.brain.thoughtId, m]] : [])));
        const citedBy = [];
        for (const c of children.slice(0, a.limit)) {
          const m = byThought.get(c.id);
          const status = m ? (m.status ?? 'verified') : statusOf(await b.client.getGraph(b.brainId, c.id))?.toLowerCase();
          citedBy.push({ thoughtId: c.id, ...(m ? { key: m.key } : {}), title: m?.title ?? c.name, ...(m?.year ? { year: m.year } : {}), status });
        }
        return { ...head(w), scope: 'brain', count: children.length, citedBy };
      }
      const id = w.ids.openalex ?? (w.key?.startsWith('W') ? w.key : undefined);
      if (!id) throw new ToolError(`${a.work} has no OpenAlex ID.`);
      const { count, works } = await this.#ctx.openalex.getCitingWorks(id, { limit: a.limit });
      const { items, brainError } = await this.#statuses(works.map((x) => shortId(x.id)));
      const citedBy = items.map((i, n) => ({ ...describeWork(works[n]!), ...i, citedByCount: works[n]!.cited_by_count ?? 0 }));
      return { ...head(w), scope: 'openalex', count, returned: citedBy.length, citedBy, ...(brainError ? { brainError } : {}) };
    });
  }

  /**
   * What to read next: works the library's Verified works cite but the library doesn't have, ranked
   * by how many of them cite each. Read-only, and it needs no stubs: a work counts whether or not the
   * brain has a thought for it.
   */
  /**
   * Draws the citation chart when the library has changed (or `refresh`), and attaches the URL of its
   * page in `pubkb serve` to the Publication type thought, once. The URL always serves the current chart.
   */
  async chart(a: { attach?: boolean; refresh?: boolean }) {
    return this.#metered(async () => {
      let chart;
      try {
        chart = await citationChart(this.#ctx.config.libraryDir, { refresh: a.refresh, brainId: this.#ctx.config.brainId });
      } catch (err) {
        if (err instanceof GraphvizError) throw new ToolError(err.message);
        throw err;
      }
      const base = localBaseUrl(this.#ctx.config);
      const url = base + CHART_PAGE_PATH;
      let attachment: { thoughtId: string; result: 'added' | 'present' | 'elsewhere' | 'moved' } | { error: string } | undefined;
      if (a.attach !== false) {
        const w = this.#writerOrReason();
        if (typeof w === 'string') attachment = { error: w };
        else {
          try {
            const type = (await w.typeIds()).Publication;
            // An attachment of the bare SVG (as pubkb_chart first attached it) is moved to the page, in place.
            const same = (x: string | null | undefined, u: string) => Boolean(x) && x!.replace(/^https?:\/\//i, '').replace(/\/$/, '').toLowerCase() === u.replace(/^https?:\/\//i, '').replace(/\/$/, '').toLowerCase();
            const urls = ((await w.client.getGraph(w.brainId, type)).attachments ?? []).filter((x) => x.type === 3);
            const old = urls.find((x) => same(x.location, base + CHART_PATH));
            if (old && !urls.some((x) => same(x.location, url))) {
              await w.client.setUrl(w.brainId, old.id, url);
              attachment = { thoughtId: type, result: 'moved' };
            } else attachment = { thoughtId: type, result: await w.client.addUrl(w.brainId, type, url, CHART_ATTACHMENT) };
          } catch (err) {
            attachment = { error: (err as Error).message };
          }
        }
      }
      return {
        url,
        svg: base + CHART_PATH,
        file: chart.file,
        drawn: chart.drawn,
        renderedAt: chart.renderedAt,
        stats: chart.stats,
        ...(attachment ? { attachment } : {}),
        note:
          'pubkb serve draws the chart again whenever a meta file changes, so the attachment never needs replacing. ' +
          'Hover a dot for its first author, year, title, key and citation count, and its dashed citations.',
      };
    });
  }

  async frontier(a: { n?: number; near?: string }) {
    return this.#metered(async () => {
      const n = a.n ?? FRONTIER_DEFAULT;
      const metas = await readAllMeta(this.#ctx.config.libraryDir);
      let near: ResolvedWork | undefined;
      let nearRefs: string[] | undefined;
      if (a.near) {
        near = await this.#resolve(a.near);
        nearRefs = await this.#referencesOf(near, a.near);
      }
      const cands = frontierCandidates(metas, nearRefs);
      // Ties at the cut are broken by OpenAlex's citation counts: records for every candidate that
      // could make the top n (the cache first, then $0.0001 per 100).
      const pool = frontierPool(cands, n);
      const { works } = pool.length ? await this.#ctx.openalex.getWorks(pool.map((c) => c.openalex)) : { works: new Map<string, Work>() };
      const top = rankFrontier(pool, works).slice(0, n);
      const { items, brainError } = await this.#statuses(top.map((c) => c.openalex));
      const frontier = top.map((c, i) => {
        const w = works.get(c.openalex);
        const { status, thoughtId } = items[i]!;
        return {
          ...(w ? describeWork(w) : { openalex: c.openalex }),
          score: c.score,
          citedBy: c.citedBy,
          ...(w?.cited_by_count !== undefined ? { citedByCount: w.cited_by_count } : {}),
          ...(status ? { status } : {}),
          ...(thoughtId ? { thoughtId } : {}),
          openAccess: w ? stubOf(w).openAccess : [],
          ...(w ? {} : { note: 'OpenAlex has no record of this W-id (merged or withdrawn).' }),
        };
      });
      return {
        ...(near ? { near: summary(near) } : {}),
        candidates: cands.length,
        frontier,
        note: "Ranked by how many Verified works cite each one. pubkb doesn't download PDFs: fetch one yourself, put it in the inbox, and run pubkb_ingest.",
        ...(brainError ? { brainError } : {}),
      };
    });
  }

  /**
   * OpenAlex's candidates for a person: the author of a work OpenAlex didn't identify, or a name. For
   * the human to choose from; it decides nothing and writes nothing.
   */
  async authorCandidates(a: { work?: string; position?: number; name?: string; limit?: number; topWorks?: number }) {
    return this.#metered(async () => {
      let r;
      try {
        r = await authorCandidates({ libraryDir: this.#ctx.config.libraryDir, openalex: this.#ctx.openalex, brain: this.#brain() }, a);
      } catch (err) {
        if (err instanceof CandidateError) throw new ToolError(err.message);
        throw err;
      }
      const unavailable = this.#brain() ? undefined : this.#brainUnavailable();
      return { ...r, ...(unavailable && !r.brainError ? { brainError: `Person thoughts weren't checked: ${unavailable}` } : {}) };
    });
  }

  // ---- Write (one at a time) ----------------------------------------------------

  /**
   * Stubs for the works this one cites, linked as its parents (Cites). A preview unless `write` is
   * true: every stub is a paper the human may have to go and find, so nothing is written by default.
   */
  async expandReferences(a: { work: string; limit?: number; only?: string[]; write?: boolean }) {
    const run = () =>
      this.#metered(async () => {
        const w = await this.#resolve(a.work);
        const refs = await this.#referencesOf(w, a.work);
        const { works } = refs.length ? await this.#ctx.openalex.getWorks(refs) : { works: new Map<string, Work>() };
        return this.#expand(w, 'references', byCitations(refs, works), works, { ...a, limit: a.limit ?? EXPAND_DEFAULT }, { count: refs.length });
      });
    return a.write ? this.#serial(run) : run();
  }

  /**
   * Stubs for the most cited works citing this one (one OpenAlex filter call), linked as its
   * children (Cites). A preview unless `write` is true.
   */
  async expandCitedBy(a: { work: string; limit: number; only?: string[]; write?: boolean }) {
    const run = () =>
      this.#metered(async () => {
        const w = await this.#resolve(a.work);
        const id = w.ids.openalex ?? (w.key?.startsWith('W') ? w.key : undefined);
        if (!id) throw new ToolError(`${a.work} has no OpenAlex ID, so OpenAlex can't say what cites it.`);
        const { count, works: list } = await this.#ctx.openalex.getCitingWorks(id, { limit: a.limit });
        const works = new Map(list.map((x) => [shortId(x.id), x]));
        return this.#expand(w, 'citedBy', list.map((x) => shortId(x.id)), works, a, { count, returned: list.length });
      });
    return a.write ? this.#serial(run) : run();
  }

  async ingest(a: { path?: string; id?: string; reprintOf?: string; new?: boolean; year?: number; title?: string; hal?: string; version?: string; authors?: string[] }) {
    return this.#serial(() =>
      this.#metered(async () => {
        const lib = this.#ctx.config.libraryDir;
        const target = a.path ? (path.isAbsolute(a.path) ? a.path : path.join(lib, a.path)) : undefined;
        const writer = this.#writerOrReason();
        const extras = (['year', 'title', 'hal', 'version', 'authors'] as const).filter((k) => a[k] !== undefined);
        if (!a.new && extras.length) {
          throw new ToolError(`${extras.join(', ')} only go with new: true.${a.authors ? ' To add authors to a work already filed: pubkb_add_authors.' : ''}`);
        }
        if (a.new && !a.path) throw new ToolError('new files one PDF: give its path.');
        const newWork: NewWork | undefined = a.new
          ? {
              year: a.year ?? NaN,
              ...(a.title !== undefined ? { title: a.title } : {}),
              ...(a.hal ? { hal: a.hal } : {}),
              ...(a.version ? { version: a.version as PdfVersion } : {}),
              ...(a.authors?.length ? { authors: a.authors } : {}),
            }
          : undefined;
        let results;
        try {
          results = await ingest(
            target,
            { ...this.#ctx.config, openalex: this.#ctx.openalex, arxiv: this.#ctx.arxiv, orcid: this.#ctx.orcid, brain: typeof writer === 'string' ? undefined : writer },
            { id: a.id, reprintOf: a.reprintOf, ...(newWork ? { newWork } : {}) },
          );
        } catch (err) {
          if (isUnreachable(err)) throw err;
          throw new ToolError(
            (err as Error).message
              .replace('--id names one work', 'id names one work')
              .replace(/--(new|year|title|hal|version|id|reprint-of)\b/g, (_, f: string) => (f === 'reprint-of' ? 'reprintOf' : f)),
          );
        }
        return {
          results: results.map((r) => ({ ...r, ...('brain' in r && r.brain && 'thoughtId' in r.brain ? { thoughtId: r.brain.thoughtId } : {}) })),
          ...(results.length === 0 ? { note: `No PDFs in ${target ?? 'the inbox'}.` } : {}),
          ...(typeof writer === 'string' ? { brain: `not written: ${writer}. Run pubkb sync once it's fixed.` } : {}),
        };
      }),
    );
  }

  async addAuthors(a: { work: string; authors: string[] }) {
    return this.#serial(() =>
      this.#metered(async () => {
        const w = await this.#resolve(a.work);
        if (!w.key) throw new ToolError(`${a.work} isn't in the library. Only a PKB- work takes authors on the human's word.`);
        const writer = this.#writerOrReason();
        let r: AddAuthorsResult;
        try {
          r = await addAuthors(
            { ...this.#ctx.config, openalex: this.#ctx.openalex, arxiv: this.#ctx.arxiv, orcid: this.#ctx.orcid, brain: typeof writer === 'string' ? undefined : writer },
            w.key,
            a.authors ?? [],
          );
        } catch (err) {
          if (isUnreachable(err)) throw err;
          throw new ToolError((err as Error).message);
        }
        return {
          ...r,
          ...(r.brain && 'thoughtId' in r.brain ? { thoughtId: r.brain.thoughtId } : {}),
          ...(typeof writer === 'string' ? { brain: `not written: ${writer}. Run pubkb sync once it's fixed.` } : {}),
        };
      }),
    );
  }

  async setAbstract(a: { work: string; text?: string; replace?: boolean; transcribed?: Transcribed }) {
    return this.#serial(() =>
      this.#metered(async () => {
        const w = await this.#resolve(a.work);
        if (!w.key) throw new ToolError(`${a.work} isn't in the library (a stub has no PDF), so it has no abstract to set.`);
        const writer = this.#writerOrReason();
        let r: SetAbstractResult;
        try {
          r = await setAbstract(
            { ...this.#ctx.config, openalex: this.#ctx.openalex, arxiv: this.#ctx.arxiv, orcid: this.#ctx.orcid, brain: typeof writer === 'string' ? undefined : writer },
            w.key,
            {
              ...(a.text !== undefined ? { text: a.text } : {}),
              ...(a.replace ? { replace: true } : {}),
              ...(a.transcribed ? { transcribed: a.transcribed } : {}),
            },
          );
        } catch (err) {
          if (isUnreachable(err)) throw err;
          throw new ToolError((err as Error).message);
        }
        return {
          ...r,
          ...(r.brain && 'thoughtId' in r.brain ? { thoughtId: r.brain.thoughtId } : {}),
          ...(typeof writer === 'string' ? { brain: `not written: ${writer}. Run pubkb sync once it's fixed.` } : {}),
        };
      }),
    );
  }

  /** Only on the human's word: never on the agent's own reading of the text. Writes the meta file, not the brain. */
  async markGarbled(a: { work: string; note?: string; clear?: boolean }) {
    return this.#serial(() =>
      this.#metered(async () => {
        const w = await this.#resolve(a.work);
        if (!w.key) throw new ToolError(`${a.work} isn't in the library (a stub has no PDF), so it has no text layer to mark.`);
        let r: MarkGarbledResult;
        try {
          r = await markGarbled(this.#ctx.config.libraryDir, w.key, { by: 'agent', ...(a.note ? { note: a.note } : {}), ...(a.clear ? { clear: true } : {}) });
        } catch (err) {
          throw new ToolError((err as Error).message);
        }
        return { ...r, ...(w.thoughtId ? { thoughtId: w.thoughtId } : {}) };
      }),
    );
  }

  async markReprint(a: { work: string; original: string }) {
    return this.#serial(() =>
      this.#metered(async () => {
        const writer = this.#writerOrReason();
        let r: ReprintResult;
        try {
          r = await fileAsReprint(
            { ...this.#ctx.config, openalex: this.#ctx.openalex, arxiv: this.#ctx.arxiv, orcid: this.#ctx.orcid, brain: typeof writer === 'string' ? undefined : writer },
            a.work,
            a.original,
          );
        } catch (err) {
          if (isUnreachable(err)) throw err;
          throw new ToolError((err as Error).message);
        }
        return {
          ...r,
          ...(r.brain && 'thoughtId' in r.brain ? { thoughtId: r.brain.thoughtId } : {}),
          ...(typeof writer === 'string' ? { brain: `not written: ${writer}. Run pubkb sync once it's fixed.` } : {}),
        };
      }),
    );
  }

  async add(a: { identifier: string }) {
    return this.#serial(() =>
      this.#metered(async () => {
        const identifier = a.identifier.trim();
        const ref = parseReference(identifier);
        if (!ref) {
          // A title: candidates only. Nothing is created until the agent (or the human) picks one.
          const results = await this.#ctx.openalex.searchWorksByTitle(identifier, { limit: 10 });
          const { items } = await this.#statuses(results.map((w) => shortId(w.id)));
          return {
            result: 'candidates',
            candidates: results.map((w, n) => ({ ...describeWork(w), ...items[n], authors: (w.authorships ?? []).slice(0, 3).map((x) => x.author.display_name ?? x.raw_author_name ?? '') })),
            note: 'Nothing was created. Call pubkb_add again with the W-id or DOI of the one you mean.',
          };
        }
        if (ref.kind === 'thought' || ref.kind === 'key') return { result: 'exists', ...summary(await this.#resolve(identifier)) };

        const inLibrary = await this.#libraryOnly(identifier);
        if (inLibrary) return { result: 'exists', ...summary(inLibrary) };

        const writer = this.#writerOrReason();
        if (typeof writer === 'string') throw new ToolError(`pubkb_add writes to the brain, which isn't available: ${writer}.`);
        const work = await this.#ctx.openalex.getWork(identifier);
        if (!work) throw new ToolError(`OpenAlex doesn't know ${identifier}. pubkb_add makes stubs from OpenAlex records only.`);
        const version = await this.#ctx.openalex.findPublishedVersion(work);
        if (version.kind === 'ambiguous') {
          return {
            result: 'candidates',
            reason: 'OpenAlex has several published versions of this preprint. Nothing was created; call pubkb_add with the W-id of the one you mean.',
            candidates: [version.preprint, ...version.candidates].map((x) => ({ ...describeWork(x), note: x === version.preprint ? 'the preprint' : 'a published version' })),
          };
        }
        const keyWork = version.kind === 'found' ? version.published : version.kind === 'published' ? version.work : version.preprint;
        const preprint = version.kind === 'found' || version.kind === 'preprint-only' ? version.preprint : undefined;
        const key = version.key;
        const aliases = version.aliases.filter((x) => x !== key);
        for (const k of [key, ...aliases]) {
          const known = await this.#libraryOnly(k);
          if (known) return { result: 'exists', ...summary(known) };
        }

        const { spec, openAccess } = stubOf(keyWork, { preprint, key, aliases });
        const { title, ids, year } = spec;
        const stub = await writer.addStub(spec);
        return {
          result: stub.created ? 'created' : 'exists',
          thoughtId: stub.thoughtId,
          status: stub.status?.toLowerCase(),
          title,
          ...(year ? { year } : {}),
          ids,
          aliases,
          openAccess,
          note: openAccess.length
            ? "pubkb doesn't download PDFs. Fetch one of these yourself, put it in the inbox, and run pubkb_ingest: the stub becomes Verified."
            : 'OpenAlex knows no open-access copy.',
          brain: { changes: stub.changes, warnings: stub.warnings },
        };
      }),
    );
  }

  async linkSameWork(a: { a: string; b: string; replaceCites?: boolean }) {
    return this.#serial(() =>
      this.#metered(async () => {
        const writer = this.#writerOrReason();
        if (typeof writer === 'string') throw new ToolError(writer);
        const [wa, wb] = [await this.#resolve(a.a), await this.#resolve(a.b)];
        for (const [w, r] of [[wa, a.a], [wb, a.b]] as const) {
          if (!w.thoughtId) throw new ToolError(`${r} has no thought in the brain yet. Run pubkb sync ${w.key ?? ''}`.trim());
        }
        const r = await writer.linkSameWork(wa.thoughtId!, wb.thoughtId!, { replaceCites: a.replaceCites === true });
        return { ...r, a: summary(wa), b: summary(wb) };
      }),
    );
  }

  async verifyPerson(a: { person: string; orcid: string }) {
    return this.#serial(() =>
      this.#metered(async () => {
        const orcid = normalizeOrcid(a.orcid);
        if (!orcid) throw new ToolError(`${a.orcid} isn't a valid ORCID iD (0000-0000-0000-0000, with its check digit).`);
        const writer = this.#writerOrReason();
        if (typeof writer === 'string') throw new ToolError(writer);
        const b = this.#brain()!;

        // The person: by thought ID, or by the OpenAlex author URL attached to it. Never by name (rule 7).
        const ref = a.person.trim();
        let id: string;
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)) id = ref.toLowerCase();
        else {
          const author = normalizeOpenAlexId(ref, 'A');
          if (!author) throw new ToolError(`Give the Person's thought ID or OpenAlex author ID (A…). A name doesn't identify a person.`);
          const found = await thoughtsByUrls(b, [`https://openalex.org/${author}`]);
          if (found.ids.length > 1) throw new ToolError(`Several thoughts carry https://openalex.org/${author}: ${found.ids.join(', ')}. Merge them in TheBrain.`);
          if (!found.ids[0]) throw new ToolError(`No thought in the brain carries https://openalex.org/${author}.`);
          id = found.ids[0];
        }
        const g = await b.client.getGraph(b.brainId, id).catch((err) => {
          if (isUnreachable(err)) throw err;
          throw new ToolError(`No thought ${id} in the brain.`);
        });

        // What OpenAlex says about each of the person's author IDs (free lookups, cached).
        const authors = [...new Set((g.attachments ?? []).flatMap((x) => (x.location && /openalex\.org\//i.test(x.location) ? [normalizeOpenAlexId(x.location.replace(/^(?!https?:)/, 'https://'), 'A')] : [])))].filter(
          (x): x is string => Boolean(x),
        );
        const openalex: Record<string, string | null> = {};
        const warnings: string[] = [];
        for (const au of authors) {
          try {
            const rec = await this.#ctx.openalex.getAuthor(au);
            openalex[au] = rec?.orcid ? (normalizeOrcid(rec.orcid) ?? null) : null;
          } catch (err) {
            warnings.push(`OpenAlex lookup of ${au} failed (${(err as Error).message}); its ORCID wasn't checked.`);
          }
        }
        const disagree = Object.entries(openalex).filter(([, o]) => o && o !== orcid);
        const base = { thoughtId: id, name: g.activeThought.name, orcid, openalex };
        if (disagree.length) {
          return {
            ...base,
            result: 'refused',
            reason: `OpenAlex lists a different ORCID for ${disagree.map(([au, o]) => `${au} (${o})`).join(', ')}. Nothing was changed; check which is right.`,
            changes: [],
          };
        }
        const r = await writer.verifyPerson(id, orcid);
        return { ...base, ...r, ...(warnings.length ? { warnings } : {}) };
      }),
    );
  }

  /** Merges Person thoughts that are one person, on the human's word (BrainWriter.mergePersons). */
  async mergePersons(a: { keep: string; others?: string[]; ids?: string[] }) {
    return this.#serial(() =>
      this.#metered(async () => {
        const writer = this.#writerOrReason();
        if (typeof writer === 'string') throw new ToolError(writer);
        return writer.mergePersons(a.keep, a.others ?? [], a.ids ?? []);
      }),
    );
  }

  // ---- Helpers -------------------------------------------------------------------

  /** The W-ids a work cites: its meta file's, or a stub's OpenAlex record's (a free lookup). */
  async #referencesOf(w: ResolvedWork, ref: string): Promise<string[]> {
    let refs: string[];
    if (w.meta) refs = w.meta.references ?? [];
    else if (w.ids.openalex) refs = ((await this.#ctx.openalex.getWorkById(w.ids.openalex))?.referenced_works ?? []).map(shortId);
    else throw new ToolError(`${ref} has no OpenAlex ID, so pubkb doesn't know its references.`);
    const self = new Set([w.key, ...w.aliases, w.ids.openalex]);
    return [...new Set(refs)].filter((r) => !self.has(r));
  }

  /**
   * One expansion: for each W-id (in order), the work in the library, a thought the brain has, or a
   * new Resolved stub (at most `limit` of them), and with `write` a Cites link to the work expanded.
   * References are parents of the work, citing works its children. Only links between the work and
   * these: never between the stubs themselves.
   */
  async #expand(
    w: ResolvedWork,
    direction: 'references' | 'citedBy',
    ordered: string[],
    works: Map<string, Work>,
    o: { work: string; limit: number; only?: string[]; write?: boolean },
    extra: object,
  ) {
    let ids = ordered;
    if (o.only) {
      const wanted = new Set<string>();
      for (const x of o.only) {
        const id = normalizeOpenAlexId(x, 'W');
        if (!id) throw new ToolError(`only takes OpenAlex W-ids: ${x} isn't one.`);
        wanted.add(id);
      }
      const unknown = [...wanted].filter((x) => !ordered.includes(x));
      if (unknown.length) {
        throw new ToolError(
          direction === 'references'
            ? `${o.work} doesn't cite ${unknown.join(', ')} (by its ${w.meta ? 'meta file' : 'OpenAlex record'}).`
            : `${unknown.join(', ')} ${unknown.length > 1 ? "aren't" : "isn't"} among the ${ordered.length} most cited works citing ${o.work} in OpenAlex. Raise limit to look further.`,
        );
      }
      ids = ordered.filter((x) => wanted.has(x));
    }
    const write = Boolean(o.write);
    let writer: BrainWriter | undefined;
    if (write) {
      const wr = this.#writerOrReason();
      if (typeof wr === 'string') throw new ToolError(`Expanding writes to the brain, which isn't available: ${wr}.`);
      if (!w.thoughtId) throw new ToolError(`${o.work} has no thought in the brain yet. Run pubkb sync ${w.key ?? ''}`.trim());
      writer = wr;
    }
    const { items, brainError } = await this.#statuses(ids);
    if (write && brainError) throw new ToolError(`Nothing was written: ${brainError}`);

    const rows: ExpandRow[] = [];
    const warnings = new Set<string>();
    // The expanded work's title and authors: its meta file, or its OpenAlex record (cached, free).
    const record = !w.meta && w.ids.openalex ? await this.#ctx.openalex.getWorkById(w.ids.openalex).catch(() => undefined) : undefined;
    const self: WorkFacts = w.meta ? { title: w.meta.title, authors: w.meta.authors } : record ? workFacts(record) : { title: w.title };
    // limit counts every work outside the library, stubs already in the brain included, so the same
    // call twice covers the same works: the second run makes nothing (CLAUDE.md, rule 5).
    let taken = 0;
    for (const [i, id] of ids.entries()) {
      const item = items[i]!;
      const work = works.get(id);
      const row: ExpandRow = { ...(work ? describeWork(work) : { openalex: id }), ...(work?.cited_by_count !== undefined ? { citedByCount: work.cited_by_count } : {}), outcome: 'missing' };
      let thoughtId: string | undefined;
      if (item.key) {
        Object.assign(row, { outcome: 'in-library', key: item.key, status: item.status });
        thoughtId = item.thoughtId;
        if (!thoughtId && write) row.reason = `no thought yet: run pubkb sync ${item.key}`;
      } else if (item.warning) {
        Object.assign(row, { outcome: 'ambiguous', reason: `${item.warning}. Merge them in TheBrain.` });
      } else if (!item.thoughtId && !work) {
        row.reason = 'OpenAlex has no record of this W-id (merged or withdrawn).';
      } else if (taken >= o.limit) {
        row.outcome = 'over-limit';
        if (item.thoughtId) Object.assign(row, { status: item.status });
      } else if (item.thoughtId) {
        taken++;
        Object.assign(row, { outcome: 'exists', status: item.status });
        thoughtId = item.thoughtId;
      } else if (work) {
        taken++;
        const { spec, openAccess } = stubOf(work);
        row.openAccess = openAccess;
        // No published-version search per stub ($0.001 each): a preprint record keeps its own W-id.
        if (isPreprintOnly(work)) row.preprint = true;
        row.outcome = 'would-create';
        if (writer) {
          const stub = await writer.addStub(spec);
          thoughtId = stub.thoughtId;
          Object.assign(row, { outcome: stub.created ? 'created' : 'exists', ...(stub.status ? { status: stub.status.toLowerCase() } : {}) });
          for (const x of stub.warnings) warnings.add(x);
        }
      }
      if (thoughtId) row.thoughtId = thoughtId;
      const other: WorkFacts | undefined = work
        ? workFacts(work)
        : item.key
          ? await readMeta(this.#ctx.config.libraryDir, item.key).then((m) => ({ title: m.title, authors: m.authors }), () => undefined)
          : undefined;
      if (other && likelySameWork(self, other)) {
        row.sameWork = true;
        row.reason = 'the same title and a shared author: most likely another record of this work, so no Cites link. If it is, pubkb_link_same_work.';
      }
      if (writer && thoughtId && row.sameWork) row.link = 'skipped';
      else if (writer && thoughtId) {
        const [cited, citing] = direction === 'references' ? [thoughtId, w.thoughtId!] : [w.thoughtId!, thoughtId];
        const l = await writer.linkCites(cited, citing);
        row.link = l.typed ? 'typed' : l.result;
        if (l.reason) row.reason = l.reason;
        for (const x of l.warnings ?? []) warnings.add(x);
      }
      rows.push(row);
    }

    const tally: Record<string, number> = {};
    for (const r of rows) tally[r.outcome] = (tally[r.outcome] ?? 0) + 1;
    const notes: string[] = [];
    if (!write) {
      notes.push(
        tally['would-create']
          ? `Preview: nothing was written. ${tally['would-create']} new stub${tally['would-create'] > 1 ? 's' : ''} would be made. To make them, call again with write: true; pass only: [W-ids] to make just the ones you pick.`
          : 'Preview: nothing was written, and no new stub would be made.',
      );
    }
    if (tally['over-limit']) notes.push(`${tally['over-limit']} more past the limit, which counts stubs already in the brain: raise limit (at most ${EXPAND_MAX}), or name them in only.`);
    if (rows.some((r) => r.preprint)) notes.push("A preprint record is stubbed under its own W-id (no published-version search). Its PDF, when ingested, still finds the stub by its arXiv and OpenAlex URLs.");
    return {
      ...head(w),
      title: w.title,
      direction,
      write,
      ...extra,
      limit: o.limit,
      tally,
      works: rows,
      note: notes.join(' '),
      ...(warnings.size ? { warnings: [...warnings] } : {}),
      ...(brainError ? { brainError } : {}),
    };
  }

  #brain(): BrainAccess | undefined {
    const c = this.#ctx.thebrain;
    return typeof c === 'string' ? undefined : { client: c, brainId: this.#ctx.config.brainId };
  }

  #brainUnavailable(): string {
    return typeof this.#ctx.thebrain === 'string' ? this.#ctx.thebrain : '';
  }

  /** A fresh writer for each call: its library index and caches must not outlive the call. */
  #writerOrReason(): BrainWriter | string {
    const c = this.#ctx.thebrain;
    if (typeof c === 'string') return c;
    return new BrainWriter({ client: c, brainId: this.#ctx.config.brainId, libraryDir: this.#ctx.config.libraryDir, config: this.#ctx.config, openalex: this.#ctx.openalex });
  }

  #resolve(ref: string): Promise<ResolvedWork> {
    return resolveWork(ref, { libraryDir: this.#ctx.config.libraryDir, brain: this.#brain(), openalexCache: this.#ctx.openalex.cache });
  }

  async #libraryOnly(ref: string): Promise<ResolvedWork | undefined> {
    try {
      const w = await resolveWork(ref, { libraryDir: this.#ctx.config.libraryDir, openalexCache: this.#ctx.openalex.cache });
      return w.in === 'library' ? w : undefined;
    } catch (err) {
      if (err instanceof WorkRefError) return undefined;
      throw err;
    }
  }

  /** The status of each W-id: Verified from the library, a stub's tag from the brain, or absent. */
  async #statuses(ids: string[]): Promise<{ items: RefItem[]; brainError?: string }> {
    const byId = new Map<string, WorkMeta>();
    for (const m of await readAllMeta(this.#ctx.config.libraryDir)) {
      for (const k of [m.key, ...(m.aliases ?? []), m.ids?.openalex]) if (k) byId.set(k, m);
    }
    const b = this.#brain();
    let brainError = b ? undefined : this.#brainUnavailable();
    const items: RefItem[] = [];
    for (const id of ids) {
      const m = byId.get(id);
      if (m) {
        items.push({ openalex: id, key: m.key, ...(m.brain?.thoughtId ? { thoughtId: m.brain.thoughtId } : {}), status: m.status ?? 'verified', ...(m.title ? { title: m.title } : {}), ...(m.year ? { year: m.year } : {}) });
        continue;
      }
      if (b && !brainError) {
        try {
          const found = await thoughtsByUrls(b, [`https://openalex.org/${id}`]);
          if (found.ids.length === 1) {
            const g = await b.client.getGraph(b.brainId, found.ids[0]!);
            items.push({ openalex: id, thoughtId: found.ids[0]!, status: (statusOf(g)?.toLowerCase() as Status | undefined) ?? 'unresolved', ...(g.activeThought.name ? { title: g.activeThought.name } : {}) });
            continue;
          }
          if (found.ids.length > 1) {
            items.push({ openalex: id, status: 'absent', warning: `several thoughts carry it: ${found.ids.join(', ')}` });
            continue;
          }
        } catch (err) {
          brainError = brainMessage(err);
        }
      }
      items.push({ openalex: id, status: brainError ? undefined : 'absent' });
    }
    return { items, ...(brainError ? { brainError } : {}) };
  }

  #localUrls(m: WorkMeta): Record<string, string> {
    const local = localWorkUrls(this.#ctx.config, m.key);
    return {
      page: local.page,
      ...(m.pdf?.file ? { pdf: local.pdf } : {}),
      ...(m.abstract?.file ? { abstract: local.abstract } : {}),
      ...(m.text?.status === 'ok' ? { text: local.text } : {}),
      meta: local.meta,
    };
  }

  async #pdfPath(m: WorkMeta): Promise<string | null> {
    const p = libraryPaths(this.#ctx.config.libraryDir).pdf(m.key);
    return (await stat(p).then((s) => s.isFile(), () => false)) ? p : null;
  }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** Runs a tool and adds what it cost. Calls running at once share the counters, so their figures can mix. */
  async #metered<T extends object>(task: () => Promise<T>): Promise<T & { usage: Usage }> {
    const o = { ...this.#ctx.openalex.usage };
    const x = { ...this.#ctx.arxiv.usage };
    const c = typeof this.#ctx.thebrain === 'string' ? undefined : { ...this.#ctx.thebrain.usage };
    const result = await task();
    const ou = this.#ctx.openalex.usage;
    const usage: Usage = {
      openalex: { apiCalls: ou.apiCalls - o.apiCalls, cacheHits: ou.cacheHits - o.cacheHits, spentUsd: round(ou.spentUsd - o.spentUsd) },
      arxiv: { apiCalls: this.#ctx.arxiv.usage.apiCalls - x.apiCalls, cacheHits: this.#ctx.arxiv.usage.cacheHits - x.cacheHits },
    };
    if (c && typeof this.#ctx.thebrain !== 'string') {
      usage.thebrain = { reads: this.#ctx.thebrain.usage.reads - c.reads, writes: this.#ctx.thebrain.usage.writes - c.writes };
    }
    return { ...result, usage };
  }
}

// ---- Shapes ----------------------------------------------------------------------

interface Match {
  key?: string;
  thoughtId?: string;
  status?: Status;
  title?: string;
  year?: number;
  ids: ResolvedWork['ids'];
  in: 'library' | 'brain';
  matchedBy: string;
}

/** One work of an expansion, and what happened to it (or, in a preview, would). */
interface ExpandRow {
  openalex: string;
  title?: string;
  year?: number;
  doi?: string;
  citedByCount?: number;
  outcome: 'in-library' | 'exists' | 'would-create' | 'created' | 'over-limit' | 'ambiguous' | 'missing';
  key?: string;
  thoughtId?: string;
  status?: RefStatus;
  /** A preprint record, stubbed under its own W-id. */
  preprint?: boolean;
  openAccess?: OpenAccessLocation[];
  /** Another record of the work expanded (same title, a shared author): no Cites link is made with it. */
  sameWork?: boolean;
  /** With write: the Cites link between this work and the one expanded. */
  link?: 'linked' | 'exists' | 'typed' | 'refused' | 'skipped';
  reason?: string;
}

interface RefItem {
  openalex: string;
  key?: string;
  thoughtId?: string;
  status?: RefStatus;
  title?: string;
  year?: number;
  warning?: string;
}

function head(w: ResolvedWork): { key?: string; thoughtId?: string } {
  return { ...(w.key ? { key: w.key } : {}), ...(w.thoughtId ? { thoughtId: w.thoughtId } : {}) };
}

function summary(w: ResolvedWork) {
  return { ...head(w), status: w.status, title: w.title, ...(w.year ? { year: w.year } : {}), ids: w.ids, in: w.in };
}

function matchOf(w: ResolvedWork, matchedBy: string): Match {
  return { ...head(w), ...(w.status ? { status: w.status } : {}), ...(w.title ? { title: w.title } : {}), ...(w.year ? { year: w.year } : {}), ids: w.ids, in: w.in, matchedBy };
}

function describeWork(w: Work): { openalex: string; title: string; year?: number; doi?: string } {
  const doi = w.doi ? normalizeDoi(w.doi) : undefined;
  return { openalex: shortId(w.id), title: titleOf(w), ...(w.publication_year ? { year: w.publication_year } : {}), ...(doi ? { doi } : {}) };
}

/** An error from the brain, said plainly when TheBrain isn't there at all. */
export function brainMessage(err: unknown): string {
  return isUnreachable(err) ? `can't reach TheBrain (${unreachableReason(err)}). Is it running with the local API on?` : (err as Error).message;
}

function round(usd: number): number {
  return Math.round(usd * 1e6) / 1e6;
}

