// Client for TheBrain's local API (the desktop app). Phase 0 needs only reads;
// phase 4 adds the writes.
//
// Uses version 2 of the API (paths under <base>/v2/). The spec is in
// docs/api.bra.in-v2-docs.json (git-ignored; fetch it from https://api.bra.in).
// Checked against the running app: GET <base>/v2/brains/<id> with
// "Authorization: Bearer <key>" returns { id, name, homeThoughtId }. A wrong
// key and a brain the key can't open both return 401. An app too old to have
// version 2 returns 404.

import { type FetchFn, getJson } from './http.ts';

export interface Brain {
  id: string;
  name: string;
  homeThoughtId: string;
}

const TIMEOUT_MS = 5_000;

export class TheBrainClient {
  readonly baseUrl: string;
  readonly #apiKey: string;
  readonly #fetch: FetchFn;

  constructor(baseUrl: string, apiKey: string, fetchFn: FetchFn = fetch) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.#apiKey = apiKey;
    this.#fetch = fetchFn;
  }

  getBrain(brainId: string): Promise<Brain> {
    return this.#get(`v2/brains/${encodeURIComponent(brainId)}`);
  }

  listBrains(): Promise<Brain[]> {
    return this.#get('v2/brains');
  }

  #get<T>(path: string): Promise<T> {
    return getJson<T>(this.#fetch, new URL(path, this.baseUrl).href, { Authorization: `Bearer ${this.#apiKey}` }, TIMEOUT_MS);
  }
}

/** Ends the base URL with "/", and adds "api/" when it has no path at all. */
export function normalizeBaseUrl(url: string): string {
  const u = new URL(url);
  if (u.pathname === '/' || u.pathname === '') u.pathname = '/api/';
  if (!u.pathname.endsWith('/')) u.pathname += '/';
  return u.href;
}
