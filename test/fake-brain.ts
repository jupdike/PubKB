// An in-memory stand-in for TheBrain's local API (v2), covering the endpoints
// pubkb uses and the behavior the spec documents: creating a tag under an
// existing name answers that tag; a parent link to a type sets the type; two
// thoughts have at most one link; a URL already on a thought answers 409.

import { randomUUID } from 'node:crypto';
import { TheBrainClient } from '../src/core/thebrain.ts';
import { BRAIN_ID, fakeFetch, json } from './helpers.ts';

interface T {
  id: string;
  name: string;
  kind: number;
  typeId?: string;
}
interface L {
  id: string;
  thoughtIdA: string;
  thoughtIdB: string;
  relation: number;
  meaning: number;
}
interface A {
  id: string;
  sourceId: string;
  name: string | null;
  type: number;
  location?: string;
  content?: string;
}

export class FakeBrain {
  readonly thoughts = new Map<string, T>();
  readonly links: L[] = [];
  readonly notes = new Map<string, string>();
  readonly attachments: A[] = [];
  readonly fetch = fakeFetch((url, init) => this.#route(url, init));
  readonly client = new TheBrainClient('http://localhost:11522/api/', 'test-key', this.fetch);
  /**
   * Like the real app: the lists of types and tags lag the writes. While set, they show only
   * what existed at the last settle(). Reads by ID are always current.
   */
  staleLists = false;
  /** Like the real app's search index, which lags writes by up to 15 s: while set, search sees only what existed at the last settle(). */
  staleSearch = false;
  #settled = new Set<string>();

  settle(): void {
    this.#settled = new Set(this.thoughts.keys());
  }

  #listed(kind: number): T[] {
    return [...this.thoughts.values()].filter((t) => t.kind === kind && (!this.staleLists || this.#settled.has(t.id)));
  }

  /** Adds a thought directly, as the human would in the app. */
  add(t: Omit<T, 'id'> & { id?: string }): string {
    const id = t.id ?? randomUUID();
    this.thoughts.set(id, { ...t, id });
    return id;
  }

  byName(name: string, kind = 1): T[] {
    return [...this.thoughts.values()].filter((t) => t.name === name && t.kind === kind);
  }

  ofType(typeName: string): T[] {
    const type = this.byName(typeName, 2)[0];
    return type ? [...this.thoughts.values()].filter((t) => t.typeId === type.id) : [];
  }

  tagsOf(id: string): string[] {
    return this.links
      .filter((l) => l.meaning === 5 && l.thoughtIdA === id)
      .map((l) => this.thoughts.get(l.thoughtIdB)!.name)
      .sort();
  }

  parentsOf(id: string): T[] {
    return this.links
      .filter((l) => l.meaning === 1)
      .flatMap((l) => (l.relation === 1 && l.thoughtIdB === id ? [l.thoughtIdA] : l.relation === 2 && l.thoughtIdA === id ? [l.thoughtIdB] : []))
      .map((p) => this.thoughts.get(p)!);
  }

  urlsOf(id: string): string[] {
    return this.attachments.filter((a) => a.sourceId === id && a.type === 3).map((a) => `${a.name} ${a.location}`);
  }

  linkBetween(a: string, b: string): L | undefined {
    return this.links.find((l) => (l.thoughtIdA === a && l.thoughtIdB === b) || (l.thoughtIdA === b && l.thoughtIdB === a));
  }

  async #route(url: URL, init?: RequestInit): Promise<Response> {
    const method = init?.method ?? 'GET';
    const p = url.pathname.replace(/^\/api\/v2\//, '').split('/').map(decodeURIComponent);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const [area, brain, a, b] = p;
    if (brain !== BRAIN_ID && area !== 'brains') return json(401, 'wrong brain');
    const notFound = json(404, 'not found');

    if (area === 'brains') {
      if (!this.thoughts.has('home')) this.add({ id: 'home', name: 'Test Brain', kind: 1 });
      return json(200, { id: BRAIN_ID, name: 'Test Brain', homeThoughtId: 'home' });
    }

    if (area === 'search') {
      const words = url.searchParams.get('queryText')!.toLowerCase().split(/\s+/).filter(Boolean);
      const max = Number(url.searchParams.get('maxResults') ?? 30);
      const hits = [...this.thoughts.values()].filter(
        (t) => t.kind === 1 && (!this.staleSearch || this.#settled.has(t.id)) && words.every((w) => t.name.toLowerCase().includes(w)),
      );
      return json(200, hits.slice(0, max).map((t) => ({ sourceThought: t, searchResultType: 1, isFromOtherBrain: false, brainId: BRAIN_ID, name: t.name })));
    }

    if (area === 'thoughts') {
      if (method === 'POST' && !a) return json(200, { id: this.#create(body) });
      if (a === 'types') return json(200, this.#listed(2));
      if (a === 'tags') return json(200, this.#listed(4));
      const t = this.thoughts.get(a!);
      if (!t) return notFound;
      if (b === 'graph') return json(200, this.#graph(t));
      return json(200, t);
    }

    if (area === 'links') {
      if (method === 'POST') return json(200, { id: this.#link(body.thoughtIdA, body.thoughtIdB, body.relation) });
      if (method === 'DELETE') {
        const i = this.links.findIndex((l) => l.id === a);
        if (i < 0) return notFound;
        this.links.splice(i, 1);
        return new Response(null, { status: 200 });
      }
      const l = this.linkBetween(a!, b!);
      return l ? json(200, l) : notFound;
    }

    if (area === 'notes') {
      if (method === 'POST' && b === 'update') {
        this.notes.set(a!, body.markdown);
        return new Response(null, { status: 200 });
      }
      return json(200, { markdown: this.notes.get(a!) ?? '' });
    }

    if (area === 'attachments') {
      if (a === 'by-location') {
        const loc = norm(url.searchParams.get('location')!);
        return json(200, this.attachments.filter((x) => x.type === 3 && x.location && norm(x.location) === loc));
      }
      if (!this.thoughts.has(a!)) return notFound;
      if (b === 'url') {
        const location = url.searchParams.get('url')!;
        if (this.attachments.some((x) => x.sourceId === a && x.location && norm(x.location) === norm(location))) return json(409, 'already attached');
        this.attachments.push({ id: randomUUID(), sourceId: a!, name: url.searchParams.get('name') ?? '', type: 3, location });
        return new Response(null, { status: 200 });
      }
      if (b === 'file') {
        const file = (init!.body as FormData).get('file') as File;
        // As the app answers: a file attachment has no name, and its file name is the location.
        this.attachments.push({ id: randomUUID(), sourceId: a!, name: null, type: 1, location: file.name, content: await file.text() });
        return new Response(null, { status: 200 });
      }
    }
    return json(400, `fake brain: no route for ${method} ${url.pathname}`);
  }

  #create(m: { name: string; kind: number; typeId?: string; sourceThoughtId?: string; relation?: number }): string {
    if (m.kind === 4) {
      const existing = [...this.thoughts.values()].find((t) => t.kind === 4 && t.name.toLowerCase() === m.name.toLowerCase());
      if (existing) return existing.id;
    }
    const id = this.add({ name: m.name, kind: m.kind, ...(m.typeId ? { typeId: m.typeId } : {}) });
    if (m.sourceThoughtId) this.#link(m.sourceThoughtId, id, m.relation ?? 1);
    return id;
  }

  #link(a: string, b: string, relation: number): string {
    const ta = this.thoughts.get(a);
    const tb = this.thoughts.get(b);
    if (!ta || !tb) throw new Error('fake brain: link to a missing thought');
    if (relation === 2 && tb.kind === 2) {
      ta.typeId = b;
      return `type-${a}`;
    }
    const meaning = relation === 2 && tb.kind === 4 ? 5 : 1;
    const existing = this.linkBetween(a, b);
    if (existing) {
      Object.assign(existing, { thoughtIdA: a, thoughtIdB: b, relation, meaning });
      return existing.id;
    }
    const id = randomUUID();
    this.links.push({ id, thoughtIdA: a, thoughtIdB: b, relation, meaning });
    return id;
  }

  #graph(t: T) {
    const mine = this.links.filter((l) => l.thoughtIdA === t.id || l.thoughtIdB === t.id);
    const other = (l: L) => this.thoughts.get(l.thoughtIdA === t.id ? l.thoughtIdB : l.thoughtIdA)!;
    const isParent = (l: L) => (l.relation === 1 && l.thoughtIdB === t.id) || (l.relation === 2 && l.thoughtIdA === t.id);
    const isChild = (l: L) => (l.relation === 1 && l.thoughtIdA === t.id) || (l.relation === 2 && l.thoughtIdB === t.id);
    return {
      activeThought: t,
      parents: mine.filter(isParent).map(other),
      children: mine.filter(isChild).map(other),
      jumps: mine.filter((l) => l.relation === 3).map(other),
      tags: mine.filter((l) => l.meaning === 5 && l.thoughtIdA === t.id).map(other),
      type: t.typeId ? this.thoughts.get(t.typeId) : null,
      links: mine,
      attachments: this.attachments.filter((x) => x.sourceId === t.id),
    };
  }
}

function norm(u: string): string {
  const x = new URL(u.includes('://') ? u : `https://${u}`);
  return `${x.host.toLowerCase()}${x.pathname.replace(/\/$/, '')}${x.search}`;
}
