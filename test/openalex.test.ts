import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  isPreprintOnly,
  OpenAlexClient,
  OpenAlexError,
  OpenAlexKeyMissingError,
  type OpenAlexOptions,
  type Work,
} from '../src/core/openalex.ts';
import { fakeFetch, json } from './helpers.ts';

type Route = Parameters<typeof fakeFetch>[0];

/** A client on a fresh cache folder, with a fake clock whose sleeps advance it. */
async function setup(route: Route, opts: Partial<OpenAlexOptions> = {}) {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'pubkb-openalex-'));
  const f = fakeFetch(route);
  let t = 1_700_000_000_000;
  const sleeps: number[] = [];
  const starts: number[] = [];
  const timed = (async (input: string | URL | Request, init?: RequestInit) => {
    starts.push(t);
    return f(input, init);
  }) as typeof fetch;
  const client = new OpenAlexClient({
    apiKey: 'secret-key',
    cacheDir,
    fetch: timed,
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    ...opts,
  });
  return { client, calls: f.calls, sleeps, starts, cacheDir, cleanup: () => rm(cacheDir, { recursive: true, force: true }) };
}

function work(n: number, extra: Partial<Work> = {}): Work {
  return {
    id: `https://openalex.org/W${n}`,
    title: `Paper ${n}`,
    display_name: `Paper ${n}`,
    publication_year: 2017,
    type: 'article',
    authorships: [{ author: { id: `https://openalex.org/A${n}`, display_name: `Ada Author${n}` } }],
    ...extra,
  };
}

// The State of OA paper, as OpenAlex shapes it (trimmed), with a made-up arXiv
// location so all three lookups apply.
const STATE_OF_OA = work(2741809807, {
  doi: 'https://doi.org/10.7717/peerj.4375',
  title: 'The state of OA',
  ids: { openalex: 'https://openalex.org/W2741809807', doi: 'https://doi.org/10.7717/peerj.4375', arxiv: 'https://arxiv.org/abs/1705.00001' },
  locations: [
    { doi: 'https://doi.org/10.7717/peerj.4375', is_published: true, version: 'publishedVersion', source: { id: 'https://openalex.org/S1', type: 'journal' } },
    { doi: 'https://doi.org/10.48550/arxiv.1705.00001', version: 'submittedVersion', source: { id: 'https://openalex.org/S2', type: 'repository' } },
  ],
  referenced_works: ['https://openalex.org/W11', 'https://openalex.org/W12'],
});

const singleton = (url: URL) => {
  if (['/works/W2741809807', '/works/doi:10.7717/peerj.4375', '/works/arxiv:1705.00001'].includes(url.pathname)) {
    return json(200, STATE_OF_OA);
  }
  return json(404, { error: 'Not Found', message: 'not found' });
};

test('a W-id lookup sends the key as a Bearer header, never in the URL, and no mailto', async () => {
  const s = await setup(singleton);
  try {
    const w = await s.client.getWork('W2741809807');
    assert.equal(w?.id, 'https://openalex.org/W2741809807');
    assert.equal(s.calls.length, 1);
    assert.equal(s.calls[0]!.url, 'https://api.openalex.org/works/W2741809807');
    assert.equal(s.calls[0]!.headers.get('authorization'), 'Bearer secret-key');
    assert.doesNotMatch(s.calls[0]!.url, /api_key|mailto|secret/);
  } finally {
    await s.cleanup();
  }
});

test('after a W-id lookup, the same work by DOI or arXiv ID comes from the cache', async () => {
  const s = await setup(singleton);
  try {
    await s.client.getWork('https://openalex.org/W2741809807');
    const byDoi = await s.client.getWork('https://doi.org/10.7717/PEERJ.4375');
    const byArxiv = await s.client.getWork('arXiv:1705.00001v2');
    const byArxivDoi = await s.client.getWork('10.48550/arXiv.1705.00001');
    for (const w of [byDoi, byArxiv, byArxivDoi]) assert.equal(w?.id, STATE_OF_OA.id);
    assert.equal(s.calls.length, 1);
    assert.deepEqual(s.client.usage, { apiCalls: 1, cacheHits: 3, spentUsd: 0 });
    // The cache file holds the request, never the key.
    const cached = await readFile(path.join(s.cacheDir, 'works', 'W2741809807.json'), 'utf8');
    assert.match(cached, /"request": "\/works\/W2741809807"/);
    assert.doesNotMatch(cached, /secret-key/);
  } finally {
    await s.cleanup();
  }
});

test('DOI and arXiv lookups use the singleton forms; a fresh client reads the same cache', async () => {
  const s = await setup(singleton);
  try {
    assert.equal((await s.client.getWorkByDoi('10.7717/peerj.4375'))?.id, STATE_OF_OA.id);
    const other = new OpenAlexClient({ apiKey: 'k', cacheDir: s.cacheDir, fetch: () => assert.fail('no call expected') });
    assert.equal((await other.getWorkByArxiv('1705.00001'))?.id, STATE_OF_OA.id);
    assert.equal((await other.getWorkById('W2741809807'))?.id, STATE_OF_OA.id);

    const s2 = await setup(singleton);
    try {
      await s2.client.getWorkByArxiv('https://arxiv.org/abs/1705.00001v3');
      assert.equal(s2.calls[0]!.url, 'https://api.openalex.org/works/arxiv:1705.00001');
    } finally {
      await s2.cleanup();
    }
  } finally {
    await s.cleanup();
  }
});

test('refresh skips the cache; a 404 is undefined and is not cached', async () => {
  const s = await setup(singleton);
  try {
    await s.client.getWork('W2741809807');
    await s.client.getWork('W2741809807', { refresh: true });
    assert.equal(s.calls.length, 2);

    assert.equal(await s.client.getWork('10.1234/nope'), undefined);
    assert.equal(await s.client.getWork('10.1234/nope'), undefined);
    assert.equal(s.calls.length, 4);
  } finally {
    await s.cleanup();
  }
});

test('a merged W-id answers with the surviving work, and is remembered', async () => {
  const s = await setup((url) => (url.pathname === '/works/W1' ? json(200, work(2)) : json(404, {})));
  try {
    assert.equal((await s.client.getWork('W1'))?.id, 'https://openalex.org/W2');
    assert.equal((await s.client.getWork('W1'))?.id, 'https://openalex.org/W2');
    assert.equal((await s.client.getWork('W2'))?.id, 'https://openalex.org/W2');
    assert.equal(s.calls.length, 1);
  } finally {
    await s.cleanup();
  }
});

test('batched fetch: cached works skipped, 100 IDs a request, merged and missing IDs reported', async () => {
  const s = await setup((url) => {
    if (url.pathname === '/works/W1') return json(200, work(1));
    if (url.pathname !== '/works') return json(404, {});
    const ids = url.searchParams.get('filter')!.replace(/^ids\.openalex:/, '').split('|');
    assert.equal(url.searchParams.get('per_page'), '100');
    // W5 was merged into W6; W7 doesn't exist.
    const results = ids.filter((id) => id !== 'W5' && id !== 'W7').map((id) => work(Number(id.slice(1))));
    const merged = ids.includes('W5') ? [{ id: 'https://openalex.org/W5', merge_into_id: 'https://openalex.org/W6' }] : [];
    if (ids.includes('W5') && !ids.includes('W6')) results.push(work(6));
    return json(200, { meta: { count: results.length, merged_ids: merged }, results });
  });
  try {
    await s.client.getWork('W1');
    const ids = ['W1', ...Array.from({ length: 150 }, (_, i) => `https://openalex.org/W${i + 2}`), 'W3'];
    const { works, missing } = await s.client.getWorks(ids);
    const listCalls = s.calls.filter((c) => new URL(c.url).pathname === '/works');
    assert.equal(listCalls.length, 2); // 150 uncached IDs → 100 + 50
    assert.ok(!listCalls[0]!.url.includes('W1|'), 'W1 was cached');
    assert.equal(works.get('W1')?.id, 'https://openalex.org/W1');
    assert.equal(works.get('W5')?.id, 'https://openalex.org/W6');
    assert.deepEqual(missing, ['W7']);
    assert.equal(works.size, 150);

    // Everything found is cached now.
    const again = await s.client.getWorks(ids.filter((id) => !id.endsWith('/W7')));
    assert.equal(again.works.size, 150);
    assert.equal(s.calls.length, 3);
  } finally {
    await s.cleanup();
  }
});

test('referenced works are fetched in one batch', async () => {
  const s = await setup((url) => {
    if (url.pathname === '/works/W2741809807') return json(200, STATE_OF_OA);
    if (url.pathname === '/works') return json(200, { meta: {}, results: [work(11), work(12)] });
    return json(404, {});
  });
  try {
    const w = (await s.client.getWork('W2741809807'))!;
    const refs = await s.client.getReferencedWorks(w);
    assert.deepEqual([...refs.works.keys()], ['W11', 'W12']);
    assert.equal(s.calls[1]!.url, 'https://api.openalex.org/works?filter=ids.openalex:W11|W12&per_page=100');
  } finally {
    await s.cleanup();
  }
});

test('a list result with a truncated author list never replaces a full record', async () => {
  const full = work(9, { authorships: Array.from({ length: 120 }, (_, i) => ({ author: { id: `https://openalex.org/A${i}` } })) });
  const truncated = { ...full, authorships: full.authorships!.slice(0, 100), is_authors_truncated: true };
  const s = await setup((url) => (url.pathname === '/works/W9' ? json(200, full) : json(200, { results: [truncated] })));
  try {
    await s.client.getWork('W9');
    await s.client.getWorks(['W9'], { refresh: true });
    assert.equal((await s.client.getWork('W9'))?.authorships?.length, 120);
  } finally {
    await s.cleanup();
  }
});

test('title search: normalized, a filter with %20 spaces, cached by request', async () => {
  const s = await setup((url) => json(200, { meta: { count: 1 }, results: [work(3, { title: 'Attention is all you need' })] }));
  try {
    const results = await s.client.searchWorksByTitle('Attention Is All You Need!', { year: 2017 });
    assert.equal(results.length, 1);
    assert.equal(
      s.calls[0]!.url,
      'https://api.openalex.org/works?filter=title.search:attention%20is%20all%20you%20need,publication_year:2016-2018&per_page=10',
    );
    await s.client.searchWorksByTitle('attention is all you need', { year: 2017 });
    assert.equal(s.calls.length, 1);
    // The works it returned are cached too.
    await s.client.getWork('W3');
    assert.equal(s.calls.length, 1);
    assert.equal((await readdir(path.join(s.cacheDir, 'queries'))).length, 1);
  } finally {
    await s.cleanup();
  }
});

// -- Published version of a preprint ----------------------------------------

const PREPRINT = work(100, {
  type: 'preprint',
  title: 'Deep Thoughts on Graphs',
  publication_year: 2019,
  authorships: [{ author: { id: 'https://openalex.org/A1', display_name: 'Grace Hopper' } }],
  locations: [{ version: 'submittedVersion', source: { id: 'https://openalex.org/S2', type: 'repository' } }],
});

const JOURNAL = work(200, {
  type: 'article',
  title: 'Deep thoughts on graphs.',
  publication_year: 2020,
  authorships: [{ author: { id: 'https://openalex.org/A999', display_name: 'G. Hopper' } }],
});

function searchReturning(results: Work[], singletons: Work[] = []): Route {
  return (url) => {
    if (url.pathname === '/works') return json(200, { meta: {}, results });
    const hit = singletons.find((w) => url.pathname === `/works/${w.id.split('/').pop()}`);
    return hit ? json(200, hit) : json(404, {});
  };
}

test('preprint detection', () => {
  assert.equal(isPreprintOnly(PREPRINT), true);
  assert.equal(isPreprintOnly(JOURNAL), false);
  // A preprint record that OpenAlex merged with its journal version.
  assert.equal(isPreprintOnly(STATE_OF_OA), false);
  assert.equal(
    isPreprintOnly({
      ...PREPRINT,
      locations: [{ is_published: true, source: { id: 'https://openalex.org/S1', type: 'journal' } }],
    }),
    false,
  );
});

test('published version: a work that is not only a preprint is its own key, no search', async () => {
  const s = await setup(() => assert.fail('no call expected'));
  try {
    const v = await s.client.findPublishedVersion(STATE_OF_OA);
    assert.equal(v.kind, 'published');
    assert.equal(v.key, 'W2741809807');
    assert.deepEqual(v.aliases, []);
  } finally {
    await s.cleanup();
  }
});

test('published version: one clear match keys the work to it, the preprint becomes an alias', async () => {
  const unrelated = work(300, { title: 'Deep thoughts on graphs', authorships: [{ author: { id: 'https://openalex.org/A7', display_name: 'Someone Else' } }] });
  const longer = work(301, { title: 'Deep thoughts on graphs and trees', authorships: PREPRINT.authorships });
  const s = await setup(searchReturning([unrelated, PREPRINT, longer, JOURNAL], [JOURNAL]));
  try {
    const v = await s.client.findPublishedVersion(PREPRINT);
    assert.equal(v.kind, 'found');
    assert.equal(v.key, 'W200');
    assert.deepEqual(v.aliases, ['W100']);
    const search = new URL(s.calls[0]!.url);
    assert.equal(search.searchParams.get('filter'), 'title.search:deep thoughts on graphs,publication_year:>2017,type:!preprint');
    // Search results are full records (not truncated), so the match needs no further call.
    assert.equal(s.calls.length, 1);
    assert.equal(v.kind === 'found' && v.published.id, JOURNAL.id);
  } finally {
    await s.cleanup();
  }
});

test('published version: none found, or several, leaves the preprint as the key', async () => {
  const none = await setup(searchReturning([PREPRINT]));
  try {
    const v = await none.client.findPublishedVersion(PREPRINT);
    assert.equal(v.kind, 'preprint-only');
    assert.equal(v.key, 'W100');
  } finally {
    await none.cleanup();
  }
  const conference = work(201, { title: 'Deep Thoughts on Graphs', authorships: PREPRINT.authorships });
  const two = await setup(searchReturning([JOURNAL, conference]));
  try {
    const v = await two.client.findPublishedVersion(PREPRINT);
    assert.equal(v.kind, 'ambiguous');
    assert.equal(v.key, 'W100');
    assert.deepEqual(v.kind === 'ambiguous' && v.candidates.map((c) => c.id), [JOURNAL.id, conference.id]);
  } finally {
    await two.cleanup();
  }
});

// -- Authors and sources ------------------------------------------------------

test('authors by ORCID or A-id, sources by S-id, all cached', async () => {
  const author = { id: 'https://openalex.org/A5023888391', orcid: 'https://orcid.org/0000-0002-1825-0097', display_name: 'Josiah Carberry' };
  const source = { id: 'https://openalex.org/S137773608', display_name: 'Nature', type: 'journal', issn_l: '0028-0836' };
  const s = await setup((url) => {
    if (url.pathname === '/authors/orcid:0000-0002-1825-0097') return json(200, author);
    if (url.pathname === '/sources/S137773608') return json(200, source);
    return json(404, {});
  });
  try {
    assert.equal((await s.client.getAuthor('https://orcid.org/0000-0002-1825-0097'))?.display_name, 'Josiah Carberry');
    assert.equal((await s.client.getAuthor('A5023888391'))?.display_name, 'Josiah Carberry');
    assert.equal((await s.client.getAuthor('0000-0002-1825-0097'))?.display_name, 'Josiah Carberry');
    assert.equal((await s.client.getSource('https://openalex.org/S137773608'))?.display_name, 'Nature');
    assert.equal((await s.client.getSource('S137773608'))?.type, 'journal');
    assert.equal(s.calls.length, 2);
    await assert.rejects(s.client.getAuthor('0000-0002-1825-0098'), /Not an OpenAlex author ID or ORCID/);
  } finally {
    await s.cleanup();
  }
});

// -- Rate limiting, retries and cost ------------------------------------------

test('requests are spaced to the configured rate', async () => {
  const s = await setup(() => json(404, {}), { requestsPerSecond: 4 });
  try {
    await Promise.all(['W1', 'W2', 'W3'].map((id) => s.client.getWork(id)));
    await s.client.getWork('W4');
    const gaps = s.starts.slice(1).map((t, i) => t - s.starts[i]!);
    assert.deepEqual(gaps, [250, 250, 250]);
  } finally {
    await s.cleanup();
  }
});

test('a per-second 429 waits as told and retries; the cost headers are tallied', async () => {
  let n = 0;
  const s = await setup(() => {
    n++;
    if (n === 1) {
      return new Response(JSON.stringify({ error: 'Rate limit exceeded', reason: 'requests_per_second', retryAfter: 0.012 }), { status: 429 });
    }
    return new Response(JSON.stringify({ meta: {}, results: [] }), {
      status: 200,
      headers: { 'X-RateLimit-Cost-USD': '0.0001', 'X-RateLimit-Remaining-USD': '0.9' },
    });
  });
  try {
    await s.client.getWorks(['W1']);
    assert.equal(s.calls.length, 2);
    assert.ok(s.sleeps.includes(12));
    assert.equal(s.client.usage.spentUsd, 0.0001);
    assert.equal(s.client.usage.remainingUsd, 0.9);
  } finally {
    await s.cleanup();
  }
});

test('5xx is retried with backoff, then gives up', async () => {
  const s = await setup(() => json(503, { error: 'unavailable' }), { maxRetries: 2, requestsPerSecond: 1000 });
  try {
    await assert.rejects(s.client.getWork('W1'), (err: unknown) => err instanceof OpenAlexError && err.status === 503);
    assert.equal(s.calls.length, 3);
    assert.deepEqual(s.sleeps.filter((ms) => ms >= 1000), [1000, 2000]);
  } finally {
    await s.cleanup();
  }
});

test('a spent daily budget, a bad key or a query timeout is not retried', async () => {
  for (const [status, body, reason] of [
    [429, { error: 'Rate limit exceeded', reason: 'daily_budget' }, 'daily_budget'],
    [401, { error: 'Invalid or missing API key' }, undefined],
    [403, { error: 'Forbidden', reason: 'key_not_activated' }, 'key_not_activated'],
    [504, { error: 'Gateway Timeout', reason: 'query_timeout' }, 'query_timeout'],
  ] as const) {
    const s = await setup(() => json(status, body));
    try {
      await assert.rejects(s.client.getWork('W1'), (err: unknown) => {
        assert.ok(err instanceof OpenAlexError);
        assert.equal(err.status, status);
        assert.equal(err.reason, reason);
        assert.doesNotMatch(err.message, /secret-key/);
        return true;
      });
      assert.equal(s.calls.length, 1);
    } finally {
      await s.cleanup();
    }
  }
});

test('a wait longer than the limit throws instead of sleeping', async () => {
  const s = await setup(() => new Response(JSON.stringify({ reason: 'first_dollar' }), { status: 429, headers: { 'Retry-After': '3600' } }));
  try {
    await assert.rejects(s.client.getWork('W1'), (err: unknown) => err instanceof OpenAlexError && err.reason === 'first_dollar');
    assert.equal(s.calls.length, 1);
  } finally {
    await s.cleanup();
  }
});

test('without a key, the cache still answers but nothing is fetched', async () => {
  const s = await setup(singleton);
  try {
    await s.client.getWork('W2741809807');
    const keyless = new OpenAlexClient({ cacheDir: s.cacheDir, fetch: () => assert.fail('no call expected') });
    assert.equal((await keyless.getWork('10.7717/peerj.4375'))?.id, STATE_OF_OA.id);
    await assert.rejects(keyless.getWork('W1'), OpenAlexKeyMissingError);
  } finally {
    await s.cleanup();
  }
});
