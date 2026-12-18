// Authors' surnames (DATA-MODEL.md, "Surnames"): ORCID's family name when the author has an ORCID
// whose record shows one, else a guess from the display name, marked as a guess. A display name
// alone can't tell "Simon Peyton Jones" (family name "Peyton Jones") from "Robert Endre Tarjan"
// (family name "Tarjan"); ORCID records the split.
//
// ORCID's public API needs no key. Every answer is cached in data/cache/orcid/<orcid>.json and read
// before any call; requests are spaced out and sent one at a time.

import path from 'node:path';
import { readJsonIfExists, writeJsonAtomic } from './fsutil.ts';
import { type FetchFn, getJson, HttpError } from './http.ts';
import { listMetaKeys, readMeta, type WorkMeta, writeMeta } from './meta.ts';

export type SurnameFrom = 'orcid' | 'guess';
type Author = NonNullable<WorkMeta['authors']>[number];

const ORCID_API = 'https://pub.orcid.org/v3.0/';
const TIMEOUT_MS = 10_000;
/** ORCID allows 24 requests a second to anonymous clients; pubkb stays far below that. */
const MIN_INTERVAL_MS = 200;

/** Particles that start a family name: "Peter van Emde Boas", "Ugo Dal Lago". Compared in lower case. */
const PARTICLES = new Set([
  'af', 'al', 'bin', 'da', 'dal', 'das', 'de', 'del', 'della', 'der', 'des', 'di', 'do', 'dos', 'du',
  'ibn', 'la', 'le', 'st', 'st.', 'ten', 'ter', 'van', 'von', 'zu',
]);
const SUFFIX = /^(jr|sr|ii|iii|iv)\.?$/i;

/**
 * A surname guessed from a display name: from the first particle after the given name to the end
 * ("van Emde Boas", "Dal Lago"), else the last word, a "Jr." or "III" set aside. "Family, Given" gives
 * what's before the comma. Undefined for an empty name.
 */
export function guessSurname(name: string): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes(',')) return trimmed.split(',')[0]!.trim() || undefined;
  const words = trimmed.split(/\s+/);
  while (words.length > 1 && SUFFIX.test(words[words.length - 1]!)) words.pop();
  if (words.length === 1) return words[0];
  const particle = words.findIndex((w, i) => i > 0 && i < words.length - 1 && PARTICLES.has(w.toLowerCase()));
  return particle > 0 ? words.slice(particle).join(' ') : words[words.length - 1];
}

/**
 * ORCID's family name, spelled as the display name spells it when the name contains it, letter case and
 * accents aside: some records are typed in lower case ("asperti") or without accents ("Simon" for
 * Janoš Šimon). ORCID still decides where the surname starts and ends.
 */
export function spelledAsName(family: string, name: string): string {
  const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const want = family.trim().split(/\s+/).map(fold).join(' ');
  const words = name.trim().split(/[\s,]+/).filter(Boolean);
  const n = want.split(' ').length;
  for (let i = 0; i + n <= words.length; i++) {
    const run = words.slice(i, i + n);
    if (run.map(fold).join(' ') === want) return run.join(' ');
  }
  return family.trim();
}

/** A cached ORCID answer: the public name, or the HTTP status when there was no record to read. */
interface CachedName {
  request: string;
  fetchedAt: string;
  status: number;
  given?: string;
  family?: string;
}

/** The name parts of ORCID's personal-details answer that pubkb reads. */
interface PersonalDetails {
  name?: { 'given-names'?: { value?: string } | null; 'family-name'?: { value?: string } | null } | null;
}

export interface OrcidClientOptions {
  cacheDir: string;
  fetch?: FetchFn;
  now?: () => Date;
  minIntervalMs?: number;
}

export class OrcidClient {
  readonly cacheDir: string;
  readonly #fetch: FetchFn;
  readonly #now: () => Date;
  readonly #interval: number;
  #last = 0;
  /** Requests sent to ORCID (cache hits don't count). */
  requests = 0;

  constructor(o: OrcidClientOptions) {
    this.cacheDir = o.cacheDir;
    this.#fetch = o.fetch ?? fetch;
    this.#now = o.now ?? (() => new Date());
    this.#interval = o.minIntervalMs ?? MIN_INTERVAL_MS;
  }

  /**
   * The family and given names ORCID shows for this iD, from the cache when it has them. Undefined
   * fields: the record keeps them private, or there's no record (a 404, or a deprecated or locked
   * iD). Throws when ORCID can't be reached or answers with another error; nothing is cached then.
   */
  async name(orcid: string): Promise<{ given?: string; family?: string }> {
    const file = path.join(this.cacheDir, `${orcid}.json`);
    const cached = await readJsonIfExists<CachedName>(file);
    if (cached) return pick(cached);

    const wait = this.#last + this.#interval - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.#last = Date.now();
    this.requests++;
    const request = `${ORCID_API}${orcid}/personal-details`;
    let entry: CachedName;
    try {
      const body = await getJson<PersonalDetails>(this.#fetch, request, {}, TIMEOUT_MS);
      entry = {
        request,
        fetchedAt: this.#now().toISOString(),
        status: 200,
        ...clean('given', body.name?.['given-names']?.value),
        ...clean('family', body.name?.['family-name']?.value),
      };
    } catch (err) {
      // No record to read: remembered, so it isn't asked again.
      if (!(err instanceof HttpError && [404, 409, 410].includes(err.status))) throw err;
      entry = { request, fetchedAt: this.#now().toISOString(), status: err.status };
    }
    await writeJsonAtomic(file, entry, { mkdirs: true });
    return pick(entry);
  }
}

function clean(field: 'given' | 'family', value: string | undefined): Record<string, string> {
  const v = value?.trim();
  return v ? { [field]: v } : {};
}

function pick(c: CachedName): { given?: string; family?: string } {
  return { ...(c.given ? { given: c.given } : {}), ...(c.family ? { family: c.family } : {}) };
}

export interface SurnamesOutcome {
  authors: Author[];
  /** Authors whose surname or its source changed. */
  changed: number;
  /** ORCID lookups that failed (unreachable, say): those authors keep what they had, or get a guess. */
  warnings: string[];
}

/**
 * Gives every author a surname: ORCID's family name when there's an ORCID and its record shows one,
 * else a guess. `prior`: the same work's authors as the meta file had them, so a surname ORCID gave
 * survives a rewrite when ORCID can't be asked (no client, or unreachable). Matched by ORCID or
 * OpenAlex author ID, never by name. Without a client, no request is made.
 */
export async function withSurnames(authors: Author[] | undefined, orcid: OrcidClient | undefined, prior: Author[] = []): Promise<SurnamesOutcome> {
  const out: Author[] = [];
  const warnings: string[] = [];
  let changed = 0;
  for (const a of authors ?? []) {
    const before = prior.find((p) => (a.orcid && p.orcid === a.orcid) || (a.openalex && p.openalex === a.openalex));
    let surname: string | undefined;
    let from: SurnameFrom | undefined;
    let asked = false;
    if (a.orcid && orcid) {
      try {
        const n = await orcid.name(a.orcid);
        asked = true;
        if (n.family) [surname, from] = [spelledAsName(n.family, a.name), 'orcid'];
      } catch (err) {
        warnings.push(`${a.name}: couldn't ask ORCID for ${a.orcid} (${(err as Error).message})`);
      }
    }
    if (!surname && !asked) {
      // ORCID wasn't asked: keep a surname it gave earlier.
      const kept = a.surnameFrom === 'orcid' ? a : before?.surnameFrom === 'orcid' ? before : undefined;
      if (kept?.surname) [surname, from] = [kept.surname, 'orcid'];
    }
    if (!surname) {
      const g = guessSurname(a.name);
      if (g) [surname, from] = [g, 'guess'];
    }
    if (surname !== a.surname || from !== a.surnameFrom) changed++;
    const { surname: _s, surnameFrom: _f, ...rest } = a;
    out.push(surname ? { ...rest, surname, surnameFrom: from } : rest);
  }
  return { authors: out, changed, warnings };
}

/**
 * A person's name as it sorts by surname: the given names in parentheses, then the surname and anything
 * after it ("(Simon) Peyton Jones", "(Guy L.) Steele Jr."). "Family, Given" becomes "(Given) Family".
 * Undefined when the name can't be split there: no surname, the surname isn't in the name, or nothing
 * comes before it (one word, or the surname first already). A name already in this form is returned
 * as it is.
 */
export function sortableName(name: string, surname: string | undefined): string | undefined {
  const n = name.trim();
  if (!surname || !n) return undefined;
  if (/^\(.+\)\s+\S/.test(n)) return n;
  const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const comma = /^([^,]+),\s*(.+)$/.exec(n);
  if (comma) return fold(comma[1]!.trim()) === fold(surname.trim()) ? `(${comma[2]!.trim()}) ${comma[1]!.trim()}` : undefined;
  const words = n.split(/\s+/);
  const want = surname.trim().split(/\s+/).map(fold);
  // The last place the surname appears, so a given name equal to it ("Lee Lee") stays a given name.
  for (let i = words.length - want.length; i > 0; i--) {
    if (want.every((w, j) => fold(words[i + j]!) === w)) return `(${words.slice(0, i).join(' ')}) ${words.slice(i).join(' ')}`;
  }
  return undefined;
}

/** "Peyton Jones" for one author, "Peyton Jones et al." for more: the first author by position. */
export function firstAuthorLabel(authors: Author[] | undefined): string | undefined {
  const sorted = [...(authors ?? [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const first = sorted[0];
  if (!first) return undefined;
  const who = first.surname || guessSurname(first.name) || first.name;
  return sorted.length > 1 ? `${who} et al.` : who;
}

export interface LibrarySurnamesResult {
  works: number;
  /** Works whose meta file was rewritten. */
  worksChanged: number;
  authors: { total: number; orcid: number; guess: number; none: number };
  /** Requests sent to ORCID; the rest came from the cache. */
  orcidRequests: number;
  /**
   * Person thoughts, when the brain was written: blocks given the surname, thoughts renamed to sort by it,
   * and names left as they were because the human chose them.
   */
  persons?: { updated: number; unchanged: number; none: number; ambiguous: string[]; renamed: { from: string; to: string }[]; kept: string[] };
  warnings: string[];
}

/** What `librarySurnames` needs from the brain: BrainWriter.setPersonSurname. */
export interface SurnameBrain {
  setPersonSurname(
    a: Author,
    names: string[],
  ): Promise<{ result: 'updated' | 'unchanged' | 'none' | 'ambiguous'; ids?: string[]; renamed?: { from: string; to: string }; kept?: string }>;
}

/**
 * `pubkb surnames`: gives every author in the library a surname (ORCID's, else a guess), rewriting
 * only the meta files that change. With `brain`, then writes each person's surname into their Person
 * thought's block, once per person (by ORCID or OpenAlex author ID): a block that already has it
 * isn't written. A Person still named as the library names the person is renamed to sort by surname,
 * "(Simon) Peyton Jones"; a name the human chose is left alone. Run again, it changes nothing.
 */
export async function librarySurnames(libraryDir: string, orcid: OrcidClient | undefined, brain?: SurnameBrain): Promise<LibrarySurnamesResult> {
  const keys = await listMetaKeys(libraryDir);
  const result: LibrarySurnamesResult = {
    works: keys.length,
    worksChanged: 0,
    authors: { total: 0, orcid: 0, guess: 0, none: 0 },
    orcidRequests: 0,
    warnings: [],
  };
  const before = orcid?.requests ?? 0;
  const people = new Map<string, Author>();
  const names = new Map<string, Set<string>>(); // every display name the library has for each person
  for (const key of keys) {
    const meta = await readMeta(libraryDir, key);
    if (!meta.authors?.length) continue;
    const s = await withSurnames(meta.authors, orcid, meta.authors);
    result.warnings.push(...s.warnings.map((w) => `${key}: ${w}`));
    if (s.changed) {
      await writeMeta(libraryDir, { ...meta, authors: s.authors });
      result.worksChanged++;
    }
    for (const a of s.authors) {
      result.authors.total++;
      result.authors[a.surnameFrom ?? 'none']++;
      const id = a.orcid ?? a.openalex;
      // One entry per person; ORCID's surname wins over a guess from another work's spelling of the name.
      if (id && (!people.has(id) || (a.surnameFrom === 'orcid' && people.get(id)!.surnameFrom !== 'orcid'))) people.set(id, a);
      if (id) names.set(id, (names.get(id) ?? new Set()).add(a.name));
    }
  }
  result.orcidRequests = (orcid?.requests ?? 0) - before;
  if (brain) {
    const persons: NonNullable<LibrarySurnamesResult['persons']> = { updated: 0, unchanged: 0, none: 0, ambiguous: [], renamed: [], kept: [] };
    for (const [id, a] of people) {
      const r = await brain.setPersonSurname(a, [...names.get(id)!]);
      if (r.result === 'ambiguous') persons.ambiguous.push(`${a.name} (${a.orcid ?? a.openalex}): ${r.ids?.join(', ')}`);
      else persons[r.result]++;
      if (r.renamed) persons.renamed.push(r.renamed);
      if (r.kept) persons.kept.push(r.kept);
    }
    result.persons = persons;
  }
  return result;
}
