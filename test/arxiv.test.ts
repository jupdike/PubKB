import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ArxivClient, ArxivError, parseArxivFeed } from '../src/core/arxiv.ts';
import { atomEntry, atomFeed, fakeFetch } from './helpers.ts';

const atom = (body: string) => new Response(body, { status: 200, headers: { 'Content-Type': 'application/atom+xml' } });

test('parseArxivFeed reads an entry', () => {
  const entry = parseArxivFeed(atomFeed(atomEntry('2101.00001', { doi: '10.5555/Own.1' })), '2101.00001');
  assert.deepEqual(entry, {
    id: '2101.00001',
    version: 2,
    title: 'A Synthetic Study of Imaginary Graphs',
    summary: 'We study imaginary graphs & their absent edges.',
    published: '2021-01-04T18:00:00Z',
    updated: '2021-02-03T00:00:00Z',
    authors: ['Ada Lovelace', 'Alan Turing'],
    doi: '10.5555/own.1',
    primaryCategory: 'cs.LG',
  });
  assert.equal(parseArxivFeed(atomFeed(), '2101.00001'), undefined);
  assert.equal(parseArxivFeed(atomFeed(atomEntry('2101.00009')), '2101.00001'), undefined, 'another paper');
  assert.equal(parseArxivFeed(atomFeed(atomEntry('hep-th/9711200')), 'hep-th/9711200')?.id, 'hep-th/9711200');
  assert.throws(
    () =>
      parseArxivFeed(
        atomFeed('<entry><id>http://arxiv.org/api/errors#incorrect_id_format_for_1234.12345</id><title>Error</title><summary>incorrect id format for 1234.12345</summary></entry>'),
        '1234.12345',
      ),
    ArxivError,
  );
});

test('ArxivClient caches answers, spaces requests 3 s apart and runs one at a time', async () => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'pubkb-arxiv-'));
  try {
    let t = 1_000_000;
    let inFlight = 0;
    let maxInFlight = 0;
    const starts: number[] = [];
    const f = fakeFetch(async (url) => {
      starts.push(t);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      t += 200; // the request takes 200 ms
      inFlight--;
      const id = url.searchParams.get('id_list')!;
      return atom(id === '2101.00404' ? atomFeed() : atomFeed(atomEntry(id)));
    });
    const client = new ArxivClient({
      cacheDir,
      fetch: f,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
    });

    const [a, b, missing] = await Promise.all([
      client.getEntry('arXiv:2101.00001v1'),
      client.getEntry('https://arxiv.org/abs/2101.00002'),
      client.getEntry('2101.00404'),
    ]);
    assert.equal(a?.id, '2101.00001');
    assert.equal(b?.id, '2101.00002');
    assert.equal(missing, undefined);
    assert.equal(maxInFlight, 1, 'a single connection');
    assert.deepEqual(
      starts.slice(1).map((s, i) => s - starts[i]!),
      [3200, 3200],
      'each request starts 3 s after the previous one ended',
    );
    // Which call goes first depends on when each cache read finishes.
    assert.deepEqual(
      f.calls.map((c) => c.url).sort(),
      ['2101.00001', '2101.00002', '2101.00404'].map((id) => `https://export.arxiv.org/api/query?id_list=${id}`),
    );

    // From the cache, including the negative answer.
    assert.equal((await client.getEntry('2101.00001'))?.title, 'A Synthetic Study of Imaginary Graphs');
    assert.equal(await client.getEntry('2101.00404'), undefined);
    assert.equal(f.calls.length, 3);
    assert.deepEqual((await readdir(cacheDir)).sort(), ['2101.00001.json', '2101.00002.json', '2101.00404.json']);

    await client.getEntry('2101.00001', { refresh: true });
    assert.equal(f.calls.length, 4);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('ArxivClient retries a 503 and gives up on a 400', async () => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'pubkb-arxiv-'));
  try {
    let n = 0;
    const f = fakeFetch((url) => {
      if (url.searchParams.get('id_list') === '2101.00400') return new Response('bad', { status: 400 });
      return ++n === 1 ? new Response('busy', { status: 503 }) : atom(atomFeed(atomEntry('2101.00001')));
    });
    const sleeps: number[] = [];
    const client = new ArxivClient({ cacheDir, fetch: f, sleep: async (ms) => void sleeps.push(ms) });
    assert.equal((await client.getEntry('2101.00001'))?.id, '2101.00001');
    assert.equal(f.calls.length, 2);
    await assert.rejects(client.getEntry('2101.00400'), /HTTP 400/);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});
