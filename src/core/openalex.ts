// OpenAlex client. Phase 0 only checks the key; phase 2 adds lookups and the
// on-disk cache.
//
// The key goes in the Authorization header (OpenAlex accepts it there or as
// ?api_key=), which keeps it out of URLs, logs and cache keys.
// GET /rate-limit is free and never counts against the daily budget.
// A wrong key returns 401; a key that isn't activated yet returns 403.

import { type FetchFn, getJson } from './http.ts';

export const OPENALEX_BASE_URL = 'https://api.openalex.org/';
const TIMEOUT_MS = 10_000;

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
