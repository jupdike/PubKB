// Fan-out (PLAN.md, phase 6): stubs for a work's references and for the works
// citing it, and the frontier of works the library cites but doesn't have.
// Expanding previews by default: nothing is written to the brain unless the
// caller asks, because every stub is another PDF for the human to go and find.

import type { StubSpec } from './brain.ts';
import { normalizeDoi } from './ids.ts';
import type { WorkMeta } from './meta.ts';
import { titleOf, workArxivId } from './ingest.ts';
import { type OpenAccessLocation, openAccessLocations, shortId, type Work, workFacts } from './openalex.ts';
import { publicWorkUrls } from './urls.ts';

/**
 * What a Resolved stub is made from: the record its key names (`keyWork`), and a separate preprint
 * record when there is one. Also the open-access locations of both, best first, with arXiv's
 * abstract page added when no location already points there.
 */
export function stubOf(keyWork: Work, o: { preprint?: Work; key?: string; aliases?: string[] } = {}): { spec: StubSpec; openAccess: OpenAccessLocation[] } {
  const key = o.key ?? shortId(keyWork.id);
  const doi = keyWork.doi ? normalizeDoi(keyWork.doi) : undefined;
  const arxiv = workArxivId(keyWork) ?? (o.preprint ? workArxivId(o.preprint) : undefined);
  const years = [keyWork.publication_year, o.preprint?.publication_year].filter((y): y is number => typeof y === 'number');
  const year = years.length ? Math.min(...years) : undefined;
  const spec: StubSpec = {
    title: titleOf(keyWork),
    ids: { openalex: key, ...(doi ? { doi } : {}), ...(arxiv ? { arxiv } : {}) },
    aliases: (o.aliases ?? []).filter((x) => x !== key),
    ...(year ? { year } : {}),
    references: (keyWork.referenced_works ?? []).map(shortId),
    authors: workFacts(keyWork).authors,
  };
  const openAccess = openAccessLocations(keyWork, o.preprint);
  const abs = publicWorkUrls({ arxiv }).arxiv;
  if (abs && !openAccess.some((l) => l.url.replace(/v\d+$/, '') === abs)) openAccess.push({ url: abs, source: 'arXiv' });
  return { spec, openAccess };
}

/** A work the library cites but doesn't have, and the library works that cite it. */
export interface FrontierCandidate {
  openalex: string;
  /** How many Verified works cite it. */
  score: number;
  /** Their keys. */
  citedBy: string[];
}

/**
 * Every W-id cited by a Verified work that the library doesn't have (as a key, an alias or an
 * OpenAlex ID), with how many Verified works cite it, highest first, then by W-id. With `near`,
 * only the W-ids in it. Reads meta files only: no OpenAlex, no brain.
 */
export function frontierCandidates(metas: WorkMeta[], near?: Iterable<string>): FrontierCandidate[] {
  const inLibrary = new Set(metas.flatMap((m) => [m.key, ...(m.aliases ?? []), ...(m.ids?.openalex ? [m.ids.openalex] : [])]));
  const keep = near ? new Set(near) : undefined;
  const citing = new Map<string, string[]>();
  for (const m of metas) {
    if ((m.status ?? 'verified') !== 'verified') continue;
    for (const ref of new Set(m.references ?? [])) {
      if (inLibrary.has(ref) || (keep && !keep.has(ref))) continue;
      citing.set(ref, [...(citing.get(ref) ?? []), m.key]);
    }
  }
  return [...citing]
    .map(([openalex, citedBy]) => ({ openalex, score: citedBy.length, citedBy: citedBy.sort() }))
    .sort((a, b) => b.score - a.score || byWorkId(a.openalex, b.openalex));
}

/**
 * Orders candidates for the frontier: score, then OpenAlex's cited_by_count, then the older work
 * first (more likely to be foundational), then W-id. A work OpenAlex has no record of sorts last
 * among its score.
 */
export function rankFrontier(cands: FrontierCandidate[], works: Map<string, Work>): FrontierCandidate[] {
  const cited = (c: FrontierCandidate) => works.get(c.openalex)?.cited_by_count ?? -1;
  const year = (c: FrontierCandidate) => works.get(c.openalex)?.publication_year ?? Number.MAX_SAFE_INTEGER;
  return [...cands].sort((a, b) => b.score - a.score || cited(b) - cited(a) || year(a) - year(b) || byWorkId(a.openalex, b.openalex));
}

/** The candidates that could make the top n once ties are broken: every one scoring at least the nth's score. */
export function frontierPool(cands: FrontierCandidate[], n: number): FrontierCandidate[] {
  if (cands.length <= n) return cands;
  const floor = cands[n - 1]!.score;
  return cands.filter((c) => c.score >= floor);
}

/** Orders references for expansion: most cited first (OpenAlex's count), then W-id; works with no record last. */
export function byCitations(ids: string[], works: Map<string, Work>): string[] {
  const cited = (id: string) => works.get(id)?.cited_by_count ?? -1;
  return [...ids].sort((a, b) => cited(b) - cited(a) || byWorkId(a, b));
}

function byWorkId(a: string, b: string): number {
  return Number(a.slice(1)) - Number(b.slice(1)) || a.localeCompare(b);
}
