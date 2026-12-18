// Client for TheBrain's local API (the desktop app).
//
// Uses version 2 of the API (paths under <base>/v2/). The spec is in
// docs/api.bra.in-v2-docs.json (git-ignored; fetch it from https://api.bra.in).
// Checked against the running app: GET <base>/v2/brains/<id> with
// "Authorization: Bearer <key>" returns { id, name, homeThoughtId }. A wrong
// key and a brain the key can't open both return 401. An app too old to have
// version 2 returns 404.
//
// Link types (v2/link-types) need a paid plan: without one, any request that
// names a link type answers 403 with LinkTypesNeedPaidSubscription, which
// becomes LinkTypesUnavailable here.

import { type FetchFn, getJson, HttpError } from './http.ts';

export interface Brain {
  id: string;
  name: string;
  homeThoughtId: string;
}

export const ThoughtKind = { Normal: 1, Type: 2, Tag: 4 } as const;
/** From thought A to thought B: Child makes B a child of A, Parent makes B a parent of A. */
export const Relation = { Child: 1, Parent: 2, Jump: 3 } as const;
/**
 * A link's arrow. Checked against the running app: a link with no arrow of its own answers -1, an
 * arrow A → B answers 1 and B → A answers 3 (flags: 1 directed, 2 backward; 4 would be one-way). The
 * app stores every parent-child link with the parent as A (relation 1), whichever relation made it,
 * so A → B is parent → child. PATCH takes only `replace` for /direction, and refuses -1: an arrow
 * set on a link can't be cleared back to "use the type's" through the API.
 */
export const LinkDirection = { Unset: -1, None: 0, AToB: 1, BToA: 3 } as const;

export interface Thought {
  id: string;
  name?: string | null;
  kind: number;
  typeId?: string | null;
  label?: string | null;
  forgottenDateTime?: string | null;
}

export interface Link {
  id: string;
  thoughtIdA: string;
  thoughtIdB: string;
  relation: number;
  name?: string | null;
  typeId?: string | null;
  /** 1 ordinary, 2 type → instance, 3 type → subtype, 5 tag → tagged thought, 7 tag → subtag. */
  meaning?: number;
  /** The arrow (LinkDirection). A link type's direction is what its links show unless they set their own. */
  direction?: number;
  kind?: number;
}

/** One JSON Patch operation, as PATCH v2/links and v2/link-types take them. */
export interface PatchOp {
  op: 'add' | 'replace' | 'remove';
  path: string;
  value?: unknown;
}

/** The brain's plan has no link types (HTTP 403, LinkTypesNeedPaidSubscription). */
export class LinkTypesUnavailable extends Error {
  override name = 'LinkTypesUnavailable';
}

export interface Attachment {
  id: string;
  sourceId: string;
  sourceType?: number;
  name?: string | null;
  /** 3 is an external URL. */
  type: number;
  location?: string | null;
}

export const AttachmentType = { ExternalUrl: 3 } as const;

/** What TheBrainClient.addUrl did. */
export type AddUrlResult = 'added' | 'present' | 'elsewhere';

export interface ThoughtGraph {
  activeThought: Thought;
  parents?: Thought[];
  children?: Thought[];
  jumps?: Thought[];
  tags?: Thought[];
  type?: Thought | null;
  links?: Link[];
  attachments?: Attachment[];
}

const READ_TIMEOUT_MS = 5_000;
const WRITE_TIMEOUT_MS = 30_000;

export class TheBrainClient {
  readonly baseUrl: string;
  readonly #apiKey: string;
  readonly #fetch: FetchFn;
  /** Requests sent, by method: lets a caller (and the tests) see that a second sync wrote nothing. */
  readonly usage = { reads: 0, writes: 0 };

  constructor(baseUrl: string, apiKey: string, fetchFn: FetchFn = fetch) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.#apiKey = apiKey;
    this.#fetch = fetchFn;
  }

  getBrain(brainId: string): Promise<Brain> {
    return this.#get(`v2/brains/${enc(brainId)}`);
  }

  listBrains(): Promise<Brain[]> {
    return this.#get('v2/brains');
  }

  // ---- Thoughts ------------------------------------------------------------

  /** The thought, or undefined when the brain has no thought with that ID. */
  async getThought(brainId: string, id: string): Promise<Thought | undefined> {
    return notFoundAsUndefined(this.#get<Thought>(`v2/thoughts/${enc(brainId)}/${enc(id)}`));
  }

  getGraph(brainId: string, id: string): Promise<ThoughtGraph> {
    return this.#get(`v2/thoughts/${enc(brainId)}/${enc(id)}/graph`);
  }

  getTypes(brainId: string): Promise<Thought[]> {
    return this.#get(`v2/thoughts/${enc(brainId)}/types`);
  }

  getTags(brainId: string): Promise<Thought[]> {
    return this.#get(`v2/thoughts/${enc(brainId)}/tags`);
  }

  /**
   * Creates a thought and returns its ID. Without a source thought it is an
   * orphan. Creating a tag under the name of an existing tag (ignoring case)
   * returns that tag's ID and creates nothing.
   */
  async createThought(
    brainId: string,
    t: { name: string; kind: number; typeId?: string; sourceThoughtId?: string; relation?: number },
  ): Promise<string> {
    const r = await this.#send<{ id: string }>('POST', `v2/thoughts/${enc(brainId)}`, t);
    return r.id;
  }

  /**
   * Thoughts whose name matches. The app's search index lags its writes by up
   * to 15 s, so a thought made just now may be missing: never conclude from a
   * search that something doesn't exist. Find by ID or by identifier URL instead.
   */
  async searchNames(brainId: string, query: string, maxResults = 30): Promise<Thought[]> {
    const params = new URLSearchParams({ queryText: query, maxResults: String(maxResults), onlySearchThoughtNames: 'true' });
    const hits = await this.#get<{ sourceThought?: Thought | null; isFromOtherBrain?: boolean }[]>(`v2/search/${enc(brainId)}?${params}`);
    const seen = new Set<string>();
    return hits.flatMap((h) => {
      const t = h.sourceThought;
      if (!t || h.isFromOtherBrain || seen.has(t.id)) return [];
      seen.add(t.id);
      return [t];
    });
  }

  // ---- Links ---------------------------------------------------------------

  /** Renames a thought: the one rename pubkb makes is a Person's, to sort by surname (DATA-MODEL.md, "Surnames"). */
  async renameThought(brainId: string, id: string, name: string): Promise<void> {
    await this.#send('PATCH', `v2/thoughts/${enc(brainId)}/${enc(id)}`, [{ op: 'replace', path: '/name', value: name }], PATCH_TYPE);
  }

  async getLink(brainId: string, a: string, b: string): Promise<Link | undefined> {
    return notFoundAsUndefined(this.#get<Link>(`v2/links/${enc(brainId)}/${enc(a)}/${enc(b)}`));
  }

  /**
   * Links A to B (Relation.Child makes B a child of A). Two thoughts have at
   * most one link, and posting a pair that has one changes that link, so
   * callers check first.
   */
  async createLink(brainId: string, l: { thoughtIdA: string; thoughtIdB: string; relation: number; typeId?: string }): Promise<string> {
    const r = await this.#send<{ id: string }>('POST', `v2/links/${enc(brainId)}`, l);
    return r.id;
  }

  /**
   * Changes a link (pubkb sends only /typeId). Reads lag link writes by up to about 2 s: checked
   * against the running app, the graph and GET of the link both showed the old type for a moment.
   * So a read just after may still show the link untyped; setting the same type again is harmless.
   */
  async updateLink(brainId: string, linkId: string, ops: PatchOp[]): Promise<void> {
    await this.#send('PATCH', `v2/links/${enc(brainId)}/${enc(linkId)}`, ops, PATCH_TYPE);
  }

  /** Used for exactly one thing: taking pubkb's own Status or Version tag off a thought to change it (CLAUDE.md, rule 10). */
  async deleteLink(brainId: string, linkId: string): Promise<void> {
    await this.#send('DELETE', `v2/links/${enc(brainId)}/${enc(linkId)}`);
  }

  // ---- Link types ------------------------------------------------------------

  /** Each link type is described as a link: its id is the typeId links take. */
  getLinkTypes(brainId: string): Promise<Link[]> {
    return this.#get(`v2/link-types/${enc(brainId)}`);
  }

  /** The link type with this name (case and surrounding spaces ignored), created if the brain has none. */
  findOrCreateLinkType(brainId: string, name: string): Promise<{ id: string; name: string; created: boolean }> {
    return this.#send('POST', `v2/link-types/${enc(brainId)}`, { name });
  }

  async updateLinkType(brainId: string, linkTypeId: string, ops: PatchOp[]): Promise<void> {
    await this.#send('PATCH', `v2/link-types/${enc(brainId)}/${enc(linkTypeId)}`, ops, PATCH_TYPE);
  }

  // ---- Notes ---------------------------------------------------------------

  async getNoteMarkdown(brainId: string, thoughtId: string): Promise<string> {
    const r = await this.#get<{ markdown?: string | null }>(`v2/notes/${enc(brainId)}/${enc(thoughtId)}`);
    return r.markdown ?? '';
  }

  async setNoteMarkdown(brainId: string, thoughtId: string, markdown: string): Promise<void> {
    await this.#send('POST', `v2/notes/${enc(brainId)}/${enc(thoughtId)}/update`, { markdown });
  }

  // ---- Attachments ---------------------------------------------------------

  /** Attachments anywhere in the brain at this URL (scheme, trailing slash and host case ignored). */
  findByUrl(brainId: string, url: string): Promise<Attachment[]> {
    return this.#get(`v2/attachments/${enc(brainId)}/by-location?${new URLSearchParams({ location: url, type: '3' })}`);
  }

  /**
   * Adds a URL attachment: `added`, `present` when this thought already carries it, or `elsewhere`
   * when the API refused it because another thought does. Checked against the running app (Dec 2026):
   * the local API answers 409 `UrlAlreadyAttached` ("already attached to this thought") only for the
   * same thought, scheme ignored, and accepts a URL another thought carries, so `elsewhere` doesn't
   * happen there. TheBrain's MCP server does refuse that case; a 409 is checked by location, so either
   * answer is read right.
   */
  async addUrl(brainId: string, thoughtId: string, url: string, name: string): Promise<AddUrlResult> {
    try {
      await this.#send('POST', `v2/attachments/${enc(brainId)}/${enc(thoughtId)}/url?${new URLSearchParams({ url, name })}`);
      return 'added';
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 409)) throw err;
      const carriers = await this.findByUrl(brainId, url);
      return carriers.some((a) => a.sourceId === thoughtId) ? 'present' : 'elsewhere';
    }
  }

  /** Changes a URL attachment's address, in place. */
  async setUrl(brainId: string, attachmentId: string, url: string): Promise<void> {
    await this.#send('PATCH', `v2/attachments/${enc(brainId)}/${enc(attachmentId)}`, [{ op: 'replace', path: '/location', value: url }], PATCH_TYPE);
  }

  async addFile(brainId: string, thoughtId: string, fileName: string, content: string, type = 'text/markdown'): Promise<void> {
    const form = new FormData();
    form.append('file', new Blob([content], { type }), fileName);
    await this.#send('POST', `v2/attachments/${enc(brainId)}/${enc(thoughtId)}/file`, form);
  }

  // ---- Plumbing ------------------------------------------------------------

  async #get<T>(path: string): Promise<T> {
    this.usage.reads++;
    try {
      return await getJson<T>(this.#fetch, new URL(path, this.baseUrl).href, this.#auth(), READ_TIMEOUT_MS);
    } catch (err) {
      throw linkTypesError(err);
    }
  }

  async #send<T = unknown>(method: string, path: string, body?: unknown, contentType = 'application/json'): Promise<T> {
    this.usage.writes++;
    const url = new URL(path, this.baseUrl).href;
    const headers: Record<string, string> = { Accept: 'application/json', ...this.#auth() };
    let payload: BodyInit | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers['Content-Type'] = contentType;
      payload = JSON.stringify(body);
    }
    const res = await this.#fetch(url, { method, headers, body: payload, signal: AbortSignal.timeout(WRITE_TIMEOUT_MS) });
    const text = await res.text();
    if (!res.ok) throw linkTypesError(new HttpError(url, res.status, text));
    return (text ? JSON.parse(text) : undefined) as T;
  }

  #auth(): Record<string, string> {
    return { Authorization: `Bearer ${this.#apiKey}` };
  }
}

/** Ends the base URL with "/", and adds "api/" when it has no path at all. */
export function normalizeBaseUrl(url: string): string {
  const u = new URL(url);
  if (u.pathname === '/' || u.pathname === '') u.pathname = '/api/';
  if (!u.pathname.endsWith('/')) u.pathname += '/';
  return u.href;
}

const enc = encodeURIComponent;
const PATCH_TYPE = 'application/json-patch+json';

/** A 403 that says the plan has no link types, as LinkTypesUnavailable; anything else unchanged. */
function linkTypesError(err: unknown): unknown {
  if (err instanceof HttpError && err.status === 403 && /LinkTypesNeedPaidSubscription/.test(err.body ?? '')) {
    return new LinkTypesUnavailable("this brain's plan has no link types (TheBrain answered LinkTypesNeedPaidSubscription)");
  }
  return err;
}

async function notFoundAsUndefined<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return undefined;
    throw err;
  }
}
