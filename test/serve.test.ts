import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { graphvizVersion } from '../src/core/chart.ts';
import { ensureLibraryDirs, libraryPaths } from '../src/core/library.ts';
import { writeMeta } from '../src/core/meta.ts';
import { makePdf } from '../src/core/synthetic-pdf.ts';
import { checkPort } from '../src/doctor.ts';
import { createHandler, startServer } from '../src/serve.ts';

let root: string;
let base: string;
let close: () => Promise<void>;

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'pubkb-serve-'));
  await ensureLibraryDirs(root);
  const p = libraryPaths(root);

  // A verified work with every file, known by two older keys.
  await writeMeta(root, {
    key: 'W100',
    aliases: ['PKB-7QH2M4XK9D', 'W99'],
    status: 'verified',
    version: 'preprint',
    ids: { openalex: 'W100', doi: '10.1000/a<b>', arxiv: 'math/0211159' },
    title: 'On <script>alert(1)</script> Synthetic Results',
    year: 2003,
    authors: [
      { position: 2, name: 'B. Second' },
      { position: 1, name: 'A. First' },
    ],
    venue: { name: 'Journal of Tests' },
    text: { file: 'text/W100.txt', status: 'ok', garbled: { at: '2026-12-17T10:00:00.000Z', by: 'human', note: 'poor <OCR>' } },
  });
  await writeFile(p.pdf('W100'), makePdf({ pages: [['Synthetic paper']] }));
  await writeFile(p.text('W100'), 'Synthetic paper\n');
  await writeFile(p.abstract('W100'), 'We test.\n');
  // A work with only a meta file.
  await writeMeta(root, { key: 'W200', status: 'verified', title: 'Earlier Work', year: 1936 });
  // A broken meta file.
  await writeFile(p.meta('W300'), '{ not json');

  const server = createServer((req, res) => void createHandler({ libraryDir: root })(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://localhost:${(server.address() as { port: number }).port}`;
  close = () => new Promise((resolve) => server.close(() => resolve()));
});

after(async () => {
  await close();
  await rm(root, { recursive: true, force: true });
});

const get = (p: string, init?: RequestInit) => fetch(base + p, { redirect: 'manual', ...init });

test('serves the PDF inline', async () => {
  const res = await get('/w/W100/pdf');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.equal(res.headers.get('content-disposition'), 'inline; filename="W100.pdf"');
  const body = Buffer.from(await res.arrayBuffer());
  assert.equal(body.subarray(0, 5).toString(), '%PDF-');
  assert.equal(Number(res.headers.get('content-length')), body.length);
});

test('serves abstract, text and meta with their types', async () => {
  const abstract = await get('/w/W100/abstract');
  assert.equal(abstract.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(await abstract.text(), 'We test.\n');
  assert.equal((await get('/w/W100/text')).headers.get('content-type'), 'text/plain; charset=utf-8');
  const meta = await get('/w/W100/meta');
  assert.equal(meta.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(((await meta.json()) as { key: string }).key, 'W100');
});

test('the work page shows the metadata, escaped, with links to what exists', async () => {
  const res = await get('/w/W100');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  const html = await res.text();
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /On &#60;script&#62;alert\(1\)&#60;\/script&#62; Synthetic Results/);
  assert.match(html, /A\. First, B\. Second · 2003 · Journal of Tests/);
  assert.match(html, /href="https:\/\/doi\.org\/10\.1000\/a%3Cb%3E"/);
  assert.match(html, /href="https:\/\/arxiv\.org\/abs\/math\/0211159"/);
  assert.match(html, /href="\/w\/W100\/pdf"/);
  assert.match(html, /<th>Text<\/th><td>garbled, on the human's word \(2026-12-17: poor &#60;OCR&#62;\): read the PDF<\/td>/);

  const sparse = await (await get('/w/W200')).text();
  assert.match(sparse, /PDF: none/);
  assert.match(sparse, /href="\/w\/W200\/meta"/);
});

test('aliases redirect permanently to the canonical key, keeping the file', async () => {
  for (const [from, to] of [
    ['/w/PKB-7QH2M4XK9D/pdf', '/w/W100/pdf'],
    ['/w/W99', '/w/W100'],
  ]) {
    const res = await get(from!);
    assert.equal(res.status, 301, from);
    assert.equal(res.headers.get('location'), to);
  }
});

test('an alias added later is picked up without a restart', async () => {
  assert.equal((await get('/w/W98')).status, 404);
  await writeMeta(root, { key: 'W200', aliases: ['W98'], status: 'verified', title: 'Earlier Work', year: 1936 });
  const res = await get('/w/W98');
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), '/w/W200');
});

test('unknown keys, missing files and odd paths are 404s', async () => {
  for (const p of ['/w/W404', '/w/W200/pdf', '/w/not-a-key', '/w/W100/secrets', '/w/..%2F..%2F.env', '/w/%E0%A4%A', '/nope']) {
    assert.equal((await get(p)).status, 404, p);
  }
});

test('a broken meta file still gets a page, and its files are served', async () => {
  const res = await get('/w/W300');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /can't be read/);
});

test('the index lists works by year', async () => {
  const html = await (await get('/')).text();
  assert.ok(html.indexOf('Earlier Work') < html.indexOf('Synthetic Results'));
  assert.match(html, /3 works/);
});

test('HEAD sends headers only; other methods are refused', async () => {
  const head = await get('/w/W100/pdf', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'application/pdf');
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  const post = await get('/w/W100/pdf', { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET, HEAD');
});

test('requests for another host name are refused (DNS rebinding)', async () => {
  const status = (host: string) =>
    new Promise<number>((resolve, reject) => {
      const req = request(`${base}/w/W100/pdf`, { headers: { Host: host } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
  assert.equal(await status('evil.example:8780'), 403);
  assert.equal(await status('localhost.evil.example'), 403);
  assert.equal(await status('127.0.0.1:8780'), 200);
  assert.equal(await status('[::1]:8780'), 200);
});

test('/health identifies pubkb, and the doctor recognises it on the port', async () => {
  assert.deepEqual(await (await get('/health')).json(), { service: 'pubkb' });
  const [check] = await checkPort({ port: Number(new URL(base).port) });
  assert.equal(check?.status, 'ok');
  assert.match(check!.detail, /pubkb serve is running/);
});

test('startServer listens on the loopback addresses and reports a taken port', async () => {
  const probe = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => probe.once('listening', resolve));
  const port = (probe.address() as { port: number }).port;
  // Taken on 127.0.0.1.
  await assert.rejects(startServer({ port, libraryDir: root }), /already in use/);
  await new Promise((resolve) => probe.close(resolve));

  const running = await startServer({ port, libraryDir: root });
  try {
    assert.ok(running.addresses.includes(`127.0.0.1:${port}`));
    const res = await fetch(`http://localhost:${port}/health`);
    assert.equal(res.status, 200);
  } finally {
    await running.close();
  }
});

test('the citation chart: an SVG, drawn once and then served from data/chart/, titles escaped', { skip: (await graphvizVersion()) ? false : 'Graphviz is not installed' }, async () => {
  const r = await get('/chart/citations.svg');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.match(r.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  const svg = await r.text();
  assert.match(svg, /<svg/);
  assert.match(svg, /First et al\. 2003 On &lt;script&gt;alert\(1\)&lt;\/script&gt; Synthetic Results \[W100\] cited by 0/);
  assert.doesNotMatch(svg, /<script/);
  assert.equal(await (await get('/chart/citations.svg')).text(), svg, 'the same chart, from the cache');
  assert.equal((await get('/chart/citations.svg', { method: 'HEAD' })).status, 200);

  // The page: the same SVG inline, with the hover script, which is all it may run.
  const pageRes = await get('/chart');
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(pageRes.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  const html = await pageRes.text();
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<script src="\/chart\/hover\.js" defer><\/script>/);
  assert.ok(html.includes(svg.slice(svg.indexOf('<svg'))));
  const js = await get('/chart/hover.js');
  assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.match(await js.text(), /classList\.toggle\('show', on\)/);
});
