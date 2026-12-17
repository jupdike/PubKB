// Author candidates: OpenAlex's people who might be an author OpenAlex didn't identify (an authorship
// whose author.id is null), or anyone named, for the human to choose from. Read-only: it writes nothing
// to the brain or the library, and it never decides who a person is (CLAUDE.md, rules 6 and 7). A name
// finds candidates; only the human's choice of an OpenAlex author ID or ORCID identifies one.
//
// Costs: one author search ($0.001); with top works, one filter call per candidate ($0.0001 each); with
// identified co-authors, one filter call for the works the candidates share with them ($0.0001). All of
// them are cached by request. The work's record is a singleton lookup (free, cached).

import { isUnreachable, unreachableReason } from './http.ts';
import { normalizeOrcid, parseWorkRef } from './ids.ts';
import type { WorkMeta } from './meta.ts';
import { type Author, type OpenAlexClient, shortId, type Work } from './openalex.ts';
import { titleOf } from './ingest.ts';
import { type BrainAccess, readAllMeta, type ResolvedWork, resolveWork, thoughtsByUrls, WorkRefError } from './works.ts';

export const CANDIDATES_DEFAULT = 10;
export const CANDIDATES_MAX = 25;
export const TOP_WORKS_DEFAULT = 3;
export const TOP_WORKS_MAX = 5;
/** OpenAlex ORs at most 100 values in one filter. */
const MAX_OR = 100;
/** Works read when looking for shared co-authors: OpenAlex's largest page. */
const SHARED_PAGE = 200;
/** Joint works shown for each shared co-author. */
const SHARED_EXAMPLES = 3;

export const CANDIDATES_NOTE =
  "Candidates only: pubkb hasn't decided who this person is, and wrote nothing. A name never identifies a person. " +
  'Show them to the human; only the human picks one, by OpenAlex author ID or ORCID. Then: pubkb_add_authors for a PKB- work, ' +
  'pubkb_verify_person to record a confirmed ORCID. A work keyed by OpenAlex has no tool to add an author yet: link the Person by hand in TheBrain.';

/** A mistake in the call (no work, no name, a position the work doesn't have): nothing was looked up. */
export class CandidateError extends Error {
  override name = 'CandidateError';
}

export interface AuthorCandidatesInput {
  /** A work reference: its unidentified author is the one looked for, and its identified authors are the co-authors. */
  work?: string;
  /** 1-based: which of the work's authors. */
  position?: number;
  /** The name to search for. Default: the name the work gives the author at `position`. */
  name?: string;
  limit?: number;
  topWorks?: number;
}

export interface AuthorCandidatesContext {
  libraryDir: string;
  openalex: OpenAlexClient;
  /** Without it, candidates aren't checked against the brain's Person thoughts. */
  brain?: BrainAccess;
}

/** One author of the work, as its OpenAlex record (or, without one, its meta file) lists them. */
export interface WorkAuthor {
  position: number;
  name: string;
  /** The name as the source printed it, when it differs from `name`. */
  rawName?: string;
  openalex?: string;
  orcid?: string;
}

interface WorkRow {
  openalex: string;
  title: string;
  year?: number;
  citedByCount?: number;
}

export interface AuthorCandidate {
  openalex: string;
  name: string;
  alternativeNames?: string[];
  orcid?: string;
  worksCount?: number;
  citedByCount?: number;
  /** OpenAlex's last known institutions. */
  institutions: { openalex: string; name?: string; ror?: string; country?: string }[];
  /** The candidate's most cited works. */
  topWorks?: WorkRow[];
  /** The work's identified authors this candidate has written with, and some of their joint works. */
  sharedCoauthors?: { openalex: string; name: string; works: number; examples: WorkRow[] }[];
  /** The candidate is already one of the work's authors, at this position. */
  onWork?: number;
  /** Person thoughts in the brain carrying this author ID or ORCID. Empty: none. Absent: the brain wasn't checked. */
  persons?: { thoughtId: string; name?: string; by: ('openalex' | 'orcid')[] }[];
  /** Library works that list this author (by author ID or ORCID). */
  library: string[];
}

export interface AuthorCandidatesResult {
  work?: { key?: string; thoughtId?: string; openalex?: string; title?: string; year?: number; authors: WorkAuthor[] };
  /** The name searched for, and the author of the work it came from. */
  searched: { name: string; position?: number };
  /** OpenAlex's total for the search, which may be more than were returned. */
  count: number;
  candidates: AuthorCandidate[];
  note: string;
  warnings?: string[];
  brainError?: string;
}

/** Lists OpenAlex's candidates for a person. Read-only. Throws CandidateError for a call that can't be answered. */
export async function authorCandidates(ctx: AuthorCandidatesContext, input: AuthorCandidatesInput): Promise<AuthorCandidatesResult> {
  const limit = input.limit ?? CANDIDATES_DEFAULT;
  const topWorks = input.topWorks ?? TOP_WORKS_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1 || limit > CANDIDATES_MAX) throw new CandidateError(`limit must be an integer from 1 to ${CANDIDATES_MAX}.`);
  if (!Number.isInteger(topWorks) || topWorks < 0 || topWorks > TOP_WORKS_MAX) throw new CandidateError(`topWorks must be an integer from 0 to ${TOP_WORKS_MAX}.`);
  const work = input.work?.trim() || undefined;
  const givenName = input.name?.trim() || undefined;
  if (!work && !givenName) throw new CandidateError('Give a work (and the author position), or a name.');
  if (input.position !== undefined && !work) throw new CandidateError('position goes with work: it says which of the work\'s authors.');

  const warnings: string[] = [];
  let brainError: string | undefined;

  // The work and its authors.
  let found: Awaited<ReturnType<typeof findWork>> | undefined;
  if (work) {
    found = await findWork(ctx, work);
    if (found.brainError) brainError = found.brainError;
  }
  const authors = found?.authors ?? [];

  // Whom to look for.
  let target: WorkAuthor | undefined;
  if (work && input.position !== undefined) {
    if (!Number.isInteger(input.position) || input.position < 1 || input.position > authors.length) {
      throw new CandidateError(`${work} has ${authors.length} author${authors.length === 1 ? '' : 's'}${authors.length ? `: ${listAuthors(authors)}` : ''}. position must be from 1 to ${authors.length}.`);
    }
    target = authors[input.position - 1];
  } else if (work && !givenName) {
    const unknown = authors.filter((a) => !a.openalex);
    if (unknown.length === 1) target = unknown[0];
    else if (unknown.length === 0) {
      throw new CandidateError(
        authors.length
          ? `Every author of ${work} has an OpenAlex author ID: ${listAuthors(authors)}. Give position or name to look further.`
          : `${work} lists no authors. Give a name.`,
      );
    } else {
      throw new CandidateError(`${work} has ${unknown.length} authors without an OpenAlex author ID: ${listAuthors(unknown)}. Give position.`);
    }
  }
  if (target?.openalex && !givenName) warnings.push(`OpenAlex already names author ${target.position} of the work: ${target.openalex}.`);
  const searchName = givenName ?? target?.rawName ?? target?.name ?? '';
  if (!searchName) throw new CandidateError(`Author ${target?.position} of ${work} has no name to search for. Give a name.`);

  // The work's identified co-authors (not the person looked for).
  const coauthors = new Map<string, string>();
  for (const a of authors) if (a.openalex && a.position !== target?.position) coauthors.set(a.openalex, a.name || a.openalex);

  // OpenAlex's candidates.
  const { count, authors: results } = await ctx.openalex.searchAuthorsByName(searchName, { limit });
  const candidates: AuthorCandidate[] = results.map((a) => describeAuthor(a, authors));

  if (topWorks > 0) {
    for (const c of candidates) {
      const { works } = await ctx.openalex.filterWorks([`author.id:${c.openalex}`], { perPage: topWorks, sort: 'cited_by_count:desc' });
      c.topWorks = works.map(workRow);
    }
  }

  // Works joining a candidate and one of the work's co-authors: one filter call for all of them.
  if (coauthors.size && candidates.length) {
    let coIds = [...coauthors.keys()];
    if (coIds.length > MAX_OR) {
      warnings.push(`The work has ${coIds.length} identified co-authors; only the first ${MAX_OR} were checked for joint works.`);
      coIds = coIds.slice(0, MAX_OR);
    }
    const self = new Set([found?.record ? shortId(found.record.id) : undefined, found?.resolved?.key, ...(found?.resolved?.aliases ?? [])].filter(Boolean));
    const { count: joint, works } = await ctx.openalex.filterWorks(
      [`author.id:${candidates.map((c) => c.openalex).join('|')}`, `authorships.author.id:${coIds.join('|')}`],
      { perPage: SHARED_PAGE, sort: 'publication_year:desc' },
    );
    if (joint > works.length) warnings.push(`OpenAlex has ${joint} works joining the candidates and the work's co-authors; the ${works.length} most recent were read, so shared co-authors may be undercounted.`);
    for (const c of candidates) {
      const shared = new Map<string, WorkRow[]>();
      for (const w of works) {
        if (self.has(shortId(w.id))) continue;
        const ids = new Set((w.authorships ?? []).flatMap((x) => (x.author.id ? [shortId(x.author.id)] : [])));
        if (!ids.has(c.openalex)) continue;
        for (const co of coIds) if (co !== c.openalex && ids.has(co)) shared.set(co, [...(shared.get(co) ?? []), workRow(w)]);
      }
      c.sharedCoauthors = [...shared].map(([co, rows]) => ({ openalex: co, name: coauthors.get(co)!, works: rows.length, examples: rows.slice(0, SHARED_EXAMPLES) }));
    }
  }

  // The library's works listing each candidate.
  const metas = await readAllMeta(ctx.libraryDir);
  for (const c of candidates) c.library = metas.filter((m) => listsAuthor(m, c)).map((m) => m.key);

  // Person thoughts already carrying a candidate's author ID or ORCID.
  if (ctx.brain && !brainError) {
    try {
      for (const c of candidates) c.persons = await personsOf(ctx.brain, c);
    } catch (err) {
      // The candidates stand without the brain: say why it wasn't checked.
      brainError = isUnreachable(err) ? `can't reach TheBrain (${unreachableReason(err)}). Is it running with the local API on?` : (err as Error).message;
      for (const c of candidates) delete c.persons;
    }
  }

  const r = found?.resolved;
  const rec = found?.record;
  return {
    ...(found
      ? {
          work: {
            ...(r?.key ? { key: r.key } : {}),
            ...(r?.thoughtId ? { thoughtId: r.thoughtId } : {}),
            ...(rec ? { openalex: shortId(rec.id) } : r?.ids.openalex ? { openalex: r.ids.openalex } : {}),
            ...((r?.title ?? (rec ? titleOf(rec) : undefined)) ? { title: r?.title ?? titleOf(rec!) } : {}),
            ...((r?.year ?? rec?.publication_year) ? { year: (r?.year ?? rec?.publication_year)! } : {}),
            authors,
          },
        }
      : {}),
    searched: { name: searchName, ...(target ? { position: target.position } : {}) },
    count,
    candidates,
    note: candidates.length ? CANDIDATES_NOTE : `OpenAlex has no author named like "${searchName}". Try another spelling of the name.`,
    ...(warnings.length ? { warnings } : {}),
    ...(brainError ? { brainError } : {}),
  };
}

/**
 * The work a reference names: the library, then the brain, then (for a W-id, DOI or arXiv ID neither
 * has) OpenAlex itself. Its authors come from its OpenAlex record (a free lookup, cached), or, for a
 * PKB- work, from its meta file.
 */
async function findWork(
  ctx: AuthorCandidatesContext,
  ref: string,
): Promise<{ resolved?: ResolvedWork; record?: Work; authors: WorkAuthor[]; brainError?: string }> {
  let resolved: ResolvedWork | undefined;
  let brainError: string | undefined;
  try {
    resolved = await resolveWork(ref, { libraryDir: ctx.libraryDir, brain: ctx.brain, openalexCache: ctx.openalex.cache });
  } catch (err) {
    const unreachable = isUnreachable(err);
    if (!(err instanceof WorkRefError) && !unreachable) throw err;
    if (!parseWorkRef(ref)) throw err;
    if (unreachable) brainError = `can't reach TheBrain (${unreachableReason(err)}). Is it running with the local API on?`;
    // Not in the library or the brain: OpenAlex's record will do, since nothing is written.
    const record = await ctx.openalex.getWork(ref);
    if (!record) throw err instanceof WorkRefError ? new CandidateError(`${err.message} OpenAlex doesn't know it either.`) : err;
    return { record, authors: authorsOfRecord(record), ...(brainError ? { brainError } : {}) };
  }
  const wid = resolved.ids.openalex ?? (resolved.key?.startsWith('W') ? resolved.key : undefined);
  const record = wid ? await ctx.openalex.getWorkById(wid) : undefined;
  const authors = record ? authorsOfRecord(record) : authorsOfMeta(resolved.meta);
  return { resolved, ...(record ? { record } : {}), authors };
}

function authorsOfRecord(w: Work): WorkAuthor[] {
  return (w.authorships ?? []).map((a, i) => {
    const name = a.author.display_name ?? a.raw_author_name ?? '';
    const raw = a.raw_author_name ?? undefined;
    const orcid = a.author.orcid ? normalizeOrcid(a.author.orcid) : undefined;
    return {
      position: i + 1,
      name,
      ...(raw && raw !== name ? { rawName: raw } : {}),
      ...(a.author.id ? { openalex: shortId(a.author.id) } : {}),
      ...(orcid ? { orcid } : {}),
    };
  });
}

function authorsOfMeta(m: WorkMeta | undefined): WorkAuthor[] {
  return [...(m?.authors ?? [])]
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((a, i) => ({ position: a.position ?? i + 1, name: a.name, ...(a.openalex ? { openalex: a.openalex } : {}), ...(a.orcid ? { orcid: a.orcid } : {}) }));
}

function describeAuthor(a: Author, workAuthors: WorkAuthor[]): AuthorCandidate {
  const id = shortId(a.id);
  const name = a.display_name ?? '';
  const orcid = a.orcid ? normalizeOrcid(a.orcid) : undefined;
  const alternatives = (a.display_name_alternatives ?? []).filter((n) => n && n !== name).slice(0, 5);
  const onWork = workAuthors.find((w) => w.openalex === id || (orcid && w.orcid === orcid));
  return {
    openalex: id,
    name,
    ...(alternatives.length ? { alternativeNames: alternatives } : {}),
    ...(orcid ? { orcid } : {}),
    ...(a.works_count !== undefined ? { worksCount: a.works_count } : {}),
    ...(a.cited_by_count !== undefined ? { citedByCount: a.cited_by_count } : {}),
    institutions: (a.last_known_institutions ?? []).map((x) => ({
      openalex: shortId(x.id),
      ...(x.display_name ? { name: x.display_name } : {}),
      ...(x.ror ? { ror: shortId(x.ror) } : {}),
      ...(x.country_code ? { country: x.country_code } : {}),
    })),
    ...(onWork ? { onWork: onWork.position } : {}),
    library: [],
  };
}

function workRow(w: Work): WorkRow {
  return {
    openalex: shortId(w.id),
    title: titleOf(w),
    ...(w.publication_year ? { year: w.publication_year } : {}),
    ...(w.cited_by_count !== undefined ? { citedByCount: w.cited_by_count } : {}),
  };
}

function listsAuthor(m: WorkMeta, c: AuthorCandidate): boolean {
  return (m.authors ?? []).some((a) => a.openalex === c.openalex || (c.orcid && a.orcid === c.orcid));
}

/** Thoughts carrying the candidate's OpenAlex author URL or ORCID URL: how pubkb finds a Person (never by name). */
async function personsOf(b: BrainAccess, c: AuthorCandidate): Promise<NonNullable<AuthorCandidate['persons']>> {
  const byThought = new Map<string, ('openalex' | 'orcid')[]>();
  const probes: ['openalex' | 'orcid', string][] = [['openalex', `https://openalex.org/${c.openalex}`]];
  if (c.orcid) probes.push(['orcid', `https://orcid.org/${c.orcid}`]);
  for (const [by, url] of probes) {
    for (const id of (await thoughtsByUrls(b, [url])).ids) byThought.set(id, [...(byThought.get(id) ?? []), by]);
  }
  const out: NonNullable<AuthorCandidate['persons']> = [];
  for (const [thoughtId, by] of byThought) {
    const t = await b.client.getThought(b.brainId, thoughtId);
    out.push({ thoughtId, ...(t?.name ? { name: t.name } : {}), by });
  }
  return out;
}

function listAuthors(authors: WorkAuthor[]): string {
  return authors.map((a) => `${a.position}. ${a.rawName ?? a.name}${a.openalex ? ` (${a.openalex})` : ''}`).join('; ');
}
