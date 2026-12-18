// Authors of a PKB- work, on the human's word (DATA-MODEL.md, "New works"). OpenAlex doesn't have the
// work, so it can't list its authors, but it usually has the people: the human names each by an OpenAlex
// author ID or an ORCID, never by name (CLAUDE.md, rules 6 and 7), and pubkb looks each one up (a free
// singleton lookup, cached) for the name and the other ID. Authors are only ever added, after the ones
// the work already has: nothing is removed or reordered.

import { normalizeHal, normalizeOpenAlexId, normalizeOrcid } from './ids.ts';
import { withSurnames } from './surnames.ts';
import type { BrainOutcome, IngestContext } from './ingest.ts';
import { AliasIndex, isWorkKey, listMetaKeys, readMeta, type WorkMeta, writeMeta } from './meta.ts';
import { type OpenAlexClient, shortId } from './openalex.ts';

export type MetaAuthor = NonNullable<WorkMeta['authors']>[number];

/** What the meta file records about where a PKB- work's authors came from. */
export const AUTHORS_FROM = "the human's word (OpenAlex author IDs or ORCIDs)";

/**
 * Looks up each author the human named (an OpenAlex author ID or an ORCID) and returns them in the
 * order given, numbered from `firstPosition`. Throws, having written nothing, when a reference isn't an
 * author ID or an ORCID, when OpenAlex doesn't know it, or when two references name one person.
 */
export async function resolveAuthors(openalex: OpenAlexClient, refs: string[], firstPosition = 1): Promise<MetaAuthor[]> {
  const out: MetaAuthor[] = [];
  for (const ref of refs) {
    const a = normalizeOpenAlexId(ref, 'A');
    const orcid = a ? undefined : normalizeOrcid(ref);
    if (!a && !orcid) {
      throw new Error(`${ref} isn't an OpenAlex author ID (A…) or an ORCID iD. A name doesn't identify a person.`);
    }
    const record = await openalex.getAuthor(a ?? orcid!);
    if (!record) throw new Error(`OpenAlex doesn't know the author ${a ?? orcid}. Nothing was changed.`);
    const openalexId = shortId(record.id);
    const recordOrcid = record.orcid ? normalizeOrcid(record.orcid) : undefined;
    if (orcid && recordOrcid && recordOrcid !== orcid) {
      throw new Error(`OpenAlex's author for ${orcid} (${openalexId}) lists another ORCID, ${recordOrcid}. Nothing was changed; check which is right.`);
    }
    const author: MetaAuthor = {
      position: firstPosition + out.length,
      name: record.display_name ?? '',
      openalex: openalexId,
      ...((recordOrcid ?? orcid) ? { orcid: recordOrcid ?? orcid } : {}),
    };
    const twin = out.find((x) => samePerson(x, author));
    if (twin) throw new Error(`${ref} and an earlier author both name ${twin.name || twin.openalex}. Name each person once.`);
    out.push(author);
  }
  return out;
}

/** Two authors are one person when they share an OpenAlex author ID or an ORCID. Never by name. */
export function samePerson(a: MetaAuthor, b: MetaAuthor): boolean {
  return Boolean((a.openalex && a.openalex === b.openalex) || (a.orcid && a.orcid === b.orcid));
}

export type AddAuthorsResult =
  | { result: 'added'; key: string; title?: string; added: MetaAuthor[]; authors: MetaAuthor[]; brain?: BrainOutcome }
  /** Every person named is already among the work's authors: the library is unchanged. */
  | { result: 'unchanged'; key: string; title?: string; authors: MetaAuthor[]; brain?: BrainOutcome };

/**
 * Adds authors, on the human's word, to a PKB- work in the library (`workRef`: its key, an alias, or its
 * HAL ID), after the ones it has, then writes it to the brain: Person thoughts and `Authored` links. A
 * person it already lists is skipped. Works keyed by OpenAlex get their authors from OpenAlex, so they're
 * refused.
 */
export async function addAuthors(ctx: IngestContext, workRef: string, refs: string[]): Promise<AddAuthorsResult> {
  if (!refs.length) throw new Error('Name at least one author, by OpenAlex author ID (A…) or ORCID.');
  const key = await libraryKey(ctx.libraryDir, workRef);
  if (!key.startsWith('PKB-')) {
    throw new Error(`${key} is an OpenAlex work, so its authors come from OpenAlex. Only a PKB- work takes authors on the human's word.`);
  }
  const meta = await readMeta(ctx.libraryDir, key);
  const existing = [...(meta.authors ?? [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const last = existing.reduce((m, a) => Math.max(m, a.position ?? 0), 0);
  const named = await resolveAuthors(ctx.openalex, refs, last + 1);
  const added: MetaAuthor[] = [];
  for (const a of named) {
    if (existing.some((x) => samePerson(x, a))) continue;
    added.push({ ...a, position: last + added.length + 1 });
  }

  let result: AddAuthorsResult;
  if (added.length) {
    // Surnames for the new authors only: the ones already listed keep theirs.
    const named = (await withSurnames(added, ctx.orcid)).authors;
    const authors = [...existing, ...named];
    await writeMeta(ctx.libraryDir, { ...meta, authors, authorsFrom: AUTHORS_FROM });
    result = { result: 'added', key, ...(meta.title ? { title: meta.title } : {}), added: named, authors };
  } else {
    result = { result: 'unchanged', key, ...(meta.title ? { title: meta.title } : {}), authors: existing };
  }
  if (ctx.brain) {
    try {
      result.brain = await ctx.brain.syncWork(key);
    } catch (err) {
      result.brain = { error: (err as Error).message };
    }
  }
  return result;
}

/** The library key a reference names: a work key or alias, or a HAL ID the library files. */
async function libraryKey(libraryDir: string, ref: string): Promise<string> {
  const trimmed = ref.trim();
  if (isWorkKey(trimmed)) {
    const r = await new AliasIndex(libraryDir).resolve(trimmed);
    if (r.kind !== 'unknown') return r.key;
  }
  const hal = normalizeHal(trimmed);
  if (hal) {
    for (const key of await listMetaKeys(libraryDir)) {
      const m = await readMeta(libraryDir, key).catch(() => undefined);
      if (m?.ids?.hal === hal) return key;
    }
  }
  throw new Error(`The library has no work ${ref}. Name a PKB- work by its key or HAL ID.`);
}
