// Work references: what every MCP tool accepts (docs/MCP.md, "Tool contract").
// A reference is a work key, an OpenAlex W-id, a DOI, an arXiv ID or a
// TheBrain thought ID. It resolves through the library's meta files first,
// then through the brain: a thought ID by the ID itself, an identifier by the
// URL attachment that carries it (`by-location`, which doesn't lag the way
// TheBrain's search does). Never by name or title.

import { type StatusTag, parseBlock, pubkbBlockOf, statusOf } from './brain.ts';
import { normalizeArxiv, normalizeDoi, normalizeHal, normalizeOpenAlexId, parseWorkRef } from './ids.ts';
import { isWorkKey, listMetaKeys, readMeta, type WorkMeta } from './meta.ts';
import type { OpenAlexCache } from './openalex-cache.ts';
import type { Attachment, TheBrainClient } from './thebrain.ts';
import { publicWorkUrls } from './urls.ts';

export class WorkRefError extends Error {
  override name = 'WorkRefError';
}

export interface BrainAccess {
  client: TheBrainClient;
  brainId: string;
}

export type Status = 'verified' | 'resolved' | 'unresolved';

export type ParsedRef =
  | { kind: 'thought'; id: string }
  | { kind: 'key'; key: string }
  | { kind: 'openalex'; id: string }
  | { kind: 'doi'; doi: string }
  | { kind: 'arxiv'; id: string }
  | { kind: 'hal'; id: string };

/** A work's identifiers, as the library and the brain record them. */
export type WorkIds = { openalex?: string; doi?: string; arxiv?: string; hal?: string };

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Reads a work reference, or undefined when it isn't one (a title, say). */
export function parseReference(ref: string): ParsedRef | undefined {
  const r = ref.trim();
  if (GUID.test(r)) return { kind: 'thought', id: r.toLowerCase() };
  if (isWorkKey(r.toUpperCase()) && r.toUpperCase().startsWith('PKB-')) return { kind: 'key', key: r.toUpperCase() };
  const w = parseWorkRef(r);
  if (!w) {
    const hal = normalizeHal(r);
    return hal ? { kind: 'hal', id: hal } : undefined;
  }
  return w.kind === 'openalex' ? { kind: 'openalex', id: w.id } : w.kind === 'doi' ? { kind: 'doi', doi: w.doi } : { kind: 'arxiv', id: w.id };
}

/** What the brain shows of a thought: its tags, link counts, URLs and the identifiers in its note's pubkb block. */
export interface ThoughtView {
  thoughtId: string;
  name?: string;
  type?: string;
  typeId?: string;
  status?: StatusTag;
  tags: string[];
  year?: number;
  parents: number;
  children: number;
  jumps: number;
  urls: { name: string; url: string }[];
  ids: WorkIds;
  aliases: string[];
}

export async function viewThought(b: BrainAccess, id: string): Promise<ThoughtView | undefined> {
  const thought = await b.client.getThought(b.brainId, id);
  if (!thought) return undefined;
  const g = await b.client.getGraph(b.brainId, id);
  const block = parseBlock(pubkbBlockOf(await b.client.getNoteMarkdown(b.brainId, id)) ?? '');
  const fromUrls = idsFromUrls(g.attachments);
  const tags = (g.tags ?? []).map((t) => t.name ?? '').filter(Boolean).sort();
  const yearTag = tags.find((t) => /^\d{4}$/.test(t));
  const year = Number(block.year ?? yearTag);
  return {
    thoughtId: thought.id,
    ...(thought.name ? { name: thought.name } : {}),
    ...(g.type?.name ? { type: g.type.name } : {}),
    ...(g.type?.id ? { typeId: g.type.id } : {}),
    ...(statusOf(g) ? { status: statusOf(g) } : {}),
    tags,
    ...(Number.isInteger(year) && year > 0 ? { year } : {}),
    parents: g.parents?.length ?? 0,
    children: g.children?.length ?? 0,
    jumps: g.jumps?.length ?? 0,
    urls: (g.attachments ?? []).filter((a) => a.type === 3 && a.location).map((a) => ({ name: a.name ?? '', url: a.location! })),
    ids: {
      ...pick('openalex', (block.openalex && normalizeOpenAlexId(block.openalex, 'W')) || fromUrls.openalex),
      ...pick('doi', (block.doi && normalizeDoi(block.doi)) || fromUrls.doi),
      ...pick('arxiv', (block.arxiv && normalizeArxiv(block.arxiv)) || fromUrls.arxiv),
      ...pick('hal', (block.hal && normalizeHal(block.hal)) || fromUrls.hal),
    },
    aliases: block.aliases ? block.aliases.split(/[,\s]+/).filter(Boolean) : [],
  };
}

/** A work, as found in the library or the brain. */
export interface ResolvedWork {
  /** The library's key, when the library has the work (a stub has none). */
  key?: string;
  thoughtId?: string;
  status?: Status;
  title?: string;
  year?: number;
  ids: WorkIds;
  aliases: string[];
  /** Where it was found: the library (a meta file) or the brain only (a stub). */
  in: 'library' | 'brain';
  /** How the reference matched. */
  resolvedBy: string;
  meta?: WorkMeta;
  thought?: ThoughtView;
}

export interface ResolveContext {
  libraryDir: string;
  /** Without it, only the library is searched. */
  brain?: BrainAccess;
  /** Maps a DOI or arXiv ID to a W-id from the OpenAlex cache, at no cost. */
  openalexCache?: OpenAlexCache;
}

/** Every meta file in the library. Reading them all is cheap at this library's size, and never stale. */
export async function readAllMeta(libraryDir: string): Promise<WorkMeta[]> {
  const out: WorkMeta[] = [];
  for (const key of await listMetaKeys(libraryDir)) {
    const m = await readMeta(libraryDir, key).catch(() => undefined);
    if (m) out.push(m);
  }
  return out;
}

/**
 * Resolves a work reference: the library first, then the brain. Throws
 * WorkRefError when nothing matches, when the reference isn't one, or when
 * two works match (pubkb doesn't guess which one is meant).
 */
export async function resolveWork(ref: string, ctx: ResolveContext): Promise<ResolvedWork> {
  const parsed = parseReference(ref);
  if (!parsed) {
    throw new WorkRefError(`"${ref}" isn't a work key, W-id, DOI, arXiv ID or thought ID. To search by title, use pubkb_find.`);
  }
  const metas = await readAllMeta(ctx.libraryDir);

  // The library, by what the reference names.
  const viaCache =
    parsed.kind === 'doi' || parsed.kind === 'arxiv'
      ? await ctx.openalexCache?.readId(parsed.kind, parsed.kind === 'doi' ? parsed.doi : parsed.id).catch(() => undefined)
      : undefined;
  const hits = metas.filter((m) => libraryMatch(m, parsed) || (viaCache !== undefined && libraryMatch(m, { kind: 'openalex', id: viaCache })));
  if (hits.length > 1) throw new WorkRefError(`${ref} matches several works in the library: ${hits.map((m) => m.key).join(', ')}.`);
  if (hits[0]) return fromMeta(hits[0], ctx, describe(parsed, 'library', hits[0], viaCache));

  // The brain.
  if (!ctx.brain) throw new WorkRefError(`${ref} isn't in the library, and the brain isn't configured (THEBRAIN_API_URL and THEBRAIN_API_KEY in .env).`);
  let thoughtId: string | undefined;
  let by: string;
  if (parsed.kind === 'thought') {
    thoughtId = parsed.id;
    by = 'thought ID';
  } else if (parsed.kind === 'key') {
    throw new WorkRefError(`No work in the library has the key ${parsed.key}.`);
  } else {
    const urls = identityUrls(parsed, viaCache);
    const found = await thoughtsByUrls(ctx.brain, urls);
    if (found.ids.length > 1) {
      throw new WorkRefError(`Several thoughts carry ${found.url}: ${found.ids.join(', ')}. Merge them in TheBrain.`);
    }
    thoughtId = found.ids[0];
    by = `${found.url} on the thought`;
  }
  const view = thoughtId ? await viewThought(ctx.brain, thoughtId) : undefined;
  if (!view) throw new WorkRefError(`No work in the library or the brain matches ${ref}.`);
  if (view.type !== 'Publication') {
    throw new WorkRefError(`Thought ${view.thoughtId} (${view.name ?? 'no name'}) is ${view.type ? `a ${view.type}` : 'untyped'}, not a Publication.`);
  }
  // A thought the library has, whose meta file doesn't record its ID yet.
  const meta = metas.filter((m) =>
    (['openalex', 'doi', 'arxiv', 'hal'] as const).some((k) => {
      const v = view.ids[k];
      return v !== undefined && libraryMatch(m, k === 'doi' ? { kind: k, doi: v } : { kind: k, id: v });
    }),
  );
  if (meta.length === 1) return { ...(await fromMeta(meta[0]!, ctx, `${by}, then its identifiers in the library`)), thoughtId: view.thoughtId, thought: view };
  return {
    thoughtId: view.thoughtId,
    ...(view.status ? { status: view.status.toLowerCase() as Status } : {}),
    ...(view.name ? { title: view.name } : {}),
    ...(view.year ? { year: view.year } : {}),
    ids: view.ids,
    aliases: view.aliases,
    in: 'brain',
    resolvedBy: by,
    thought: view,
  };
}

async function fromMeta(m: WorkMeta, ctx: ResolveContext, resolvedBy: string): Promise<ResolvedWork> {
  let thoughtId = m.brain?.thoughtId;
  // Not synced yet: the thought may still be findable by the work's identifiers.
  if (!thoughtId && ctx.brain) {
    const pub = publicWorkUrls(m.ids);
    const urls = [...[m.key, ...(m.aliases ?? [])].filter((k) => k.startsWith('W')).map((k) => `https://openalex.org/${k}`), pub.doi, pub.arxiv, pub.hal];
    const found = await thoughtsByUrls(ctx.brain, urls.filter((u): u is string => Boolean(u))).catch(() => ({ ids: [] as string[] }));
    if (found.ids.length === 1) thoughtId = found.ids[0];
  }
  return {
    key: m.key,
    ...(thoughtId ? { thoughtId } : {}),
    status: m.status ?? 'verified',
    ...(m.title ? { title: m.title } : {}),
    ...(m.year ? { year: m.year } : {}),
    ids: { ...m.ids },
    aliases: m.aliases ?? [],
    in: 'library',
    resolvedBy,
    meta: m,
  };
}

function libraryMatch(m: WorkMeta, r: ParsedRef): boolean {
  switch (r.kind) {
    case 'key':
    case 'openalex': {
      const k = r.kind === 'key' ? r.key : r.id;
      return m.key === k || (m.aliases ?? []).includes(k) || m.ids?.openalex === k;
    }
    case 'doi':
      return m.ids?.doi === r.doi;
    case 'arxiv':
      return m.ids?.arxiv === r.id;
    case 'hal':
      return m.ids?.hal === r.id;
    case 'thought':
      return m.brain?.thoughtId?.toLowerCase() === r.id;
  }
}

function describe(r: ParsedRef, where: string, m: WorkMeta, viaCache?: string): string {
  if (r.kind === 'thought') return `thought ID in the ${where}'s meta file`;
  if ((r.kind === 'key' || r.kind === 'openalex') && m.key !== (r.kind === 'key' ? r.key : r.id)) return `alias of ${m.key}`;
  if (r.kind === 'key' || r.kind === 'openalex') return 'work key';
  if (viaCache && !libraryMatch(m, r)) return `${r.kind} → ${viaCache} (OpenAlex cache)`;
  return r.kind === 'doi' ? 'DOI in the meta file' : r.kind === 'hal' ? 'HAL ID in the meta file' : 'arXiv ID in the meta file';
}

function identityUrls(r: ParsedRef, viaCache?: string): string[] {
  const urls: string[] = [];
  if (r.kind === 'openalex') urls.push(`https://openalex.org/${r.id}`);
  if (r.kind === 'doi') urls.push(publicWorkUrls({ doi: r.doi }).doi!);
  if (r.kind === 'arxiv') urls.push(publicWorkUrls({ arxiv: r.id }).arxiv!);
  if (r.kind === 'hal') urls.push(publicWorkUrls({ hal: r.id }).hal!);
  if (viaCache) urls.push(`https://openalex.org/${viaCache}`);
  return urls;
}

/** The thoughts carrying the first of these URLs that any thought carries. */
export async function thoughtsByUrls(b: BrainAccess, urls: string[]): Promise<{ url?: string; ids: string[] }> {
  for (const url of urls) {
    const ids = [...new Set((await b.client.findByUrl(b.brainId, url)).map((a) => a.sourceId))];
    if (ids.length) return { url, ids };
  }
  return { ids: [] };
}

/** A work's identifiers, read back from its URL attachments. */
export function idsFromUrls(attachments: Attachment[] | undefined): WorkIds {
  const ids: WorkIds = {};
  for (const a of attachments ?? []) {
    if (a.type !== 3 || !a.location) continue;
    const loc = /^https?:\/\//i.test(a.location) ? a.location : `https://${a.location}`;
    let u: URL;
    try {
      u = new URL(loc);
    } catch {
      continue;
    }
    const host = u.host.toLowerCase();
    const p = decodeURIComponent(u.pathname.replace(/^\//, ''));
    if (host === 'openalex.org' && !ids.openalex) ids.openalex = normalizeOpenAlexId(p, 'W');
    else if ((host === 'doi.org' || host === 'dx.doi.org') && !ids.doi) ids.doi = normalizeDoi(p);
    else if (/(^|\.)arxiv\.org$/.test(host) && !ids.arxiv) ids.arxiv = normalizeArxiv(loc);
    else if (/(^|\.)(hal\.science|archives-ouvertes\.fr)$/.test(host) && !ids.hal) ids.hal = normalizeHal(loc);
  }
  for (const k of Object.keys(ids) as (keyof typeof ids)[]) if (!ids[k]) delete ids[k];
  return ids;
}

function pick<K extends string>(k: K, v: string | undefined): Partial<Record<K, string>> {
  return v ? ({ [k]: v } as Record<K, string>) : {};
}
