// The MCP server, driven through the SDK's own client over an in-memory
// transport, against the fake brain, a fake OpenAlex and a fake arXiv. One
// test also starts `pubkb mcp` as a process to check that stdout carries
// nothing but the protocol. No real API, no real paper, no download.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ArxivClient } from '../src/core/arxiv.ts';
import { BrainWriter, pubkbBlockOf } from '../src/core/brain.ts';
import { graphvizVersion } from '../src/core/chart.ts';
import { ensureLibraryDirs, libraryPaths } from '../src/core/library.ts';
import { readMeta, type WorkMeta, writeMeta } from '../src/core/meta.ts';
import { OpenAlexClient, type Work } from '../src/core/openalex.ts';
import { popplerVersion } from '../src/core/pdftotext.ts';
import { makePdf } from '../src/core/synthetic-pdf.ts';
import { createServer } from '../src/mcp.ts';
import { FakeBrain } from './fake-brain.ts';
import { atomEntry, atomFeed, BRAIN_ID, fakeFetch, json, makeRepo } from './helpers.ts';

const noPoppler = (await popplerVersion()) ? false : 'pdftotext is not installed';
const noGraphviz = (await graphvizVersion()) ? false : 'Graphviz is not installed';
const REPO = fileURLToPath(new URL('..', import.meta.url));

// ---- OpenAlex fixtures -----------------------------------------------------------

const ADA_ORCID = '0000-0002-1825-0097';
const OTHER_ORCID = '0000-0001-5109-3700';
const THIRD_ORCID = '0000-0002-1694-233X';
const ARXIV_SOURCE = { id: 'https://openalex.org/S4306400194', display_name: 'arXiv (Cornell University)', type: 'repository', is_preprint_repository: true };
const JOURNAL = { id: 'https://openalex.org/S1001', display_name: 'Journal of Synthetic Results', type: 'journal' };
const authorships: Work['authorships'] = [
  { author: { id: 'https://openalex.org/A1', display_name: 'Ada Lovelace', orcid: `https://orcid.org/${ADA_ORCID}` }, institutions: [] },
  { author: { id: 'https://openalex.org/A2', display_name: 'Alan Turing', orcid: null }, institutions: [] },
];
const arxivLoc = (id: string) => ({ source: ARXIV_SOURCE, landing_page_url: `https://arxiv.org/abs/${id}`, pdf_url: `https://arxiv.org/pdf/${id}`, is_oa: true, is_published: false, version: 'submittedVersion' as const });
const work = (id: string, title: string, extra: Partial<Work> = {}): Work => ({
  id: `https://openalex.org/${id}`,
  title,
  publication_year: 2021,
  type: 'article',
  authorships,
  primary_location: { source: JOURNAL, is_published: true },
  locations: [{ source: JOURNAL, is_published: true }],
  referenced_works: [],
  ...extra,
});

/** A stub-to-be: cited by W200, and citing W100. Open access at arXiv and at the publisher. */
const W500 = work('W500', 'Rare Edges in Imaginary Graphs', {
  doi: 'https://doi.org/10.7777/rare.5',
  publication_year: 2020,
  locations: [
    { source: JOURNAL, is_published: true, is_oa: true, landing_page_url: 'https://journal.example/rare-5', license: 'cc-by', version: 'publishedVersion' },
    arxivLoc('2005.00005'),
  ],
  best_oa_location: arxivLoc('2005.00005'),
  referenced_works: ['https://openalex.org/W100'],
  cited_by_count: 3,
});
const W600 = work('W600', 'Absent Friends in Sparse Graphs', { publication_year: 2019 });
const W700 = work('W700', 'A Later Look at Missing Edges', { publication_year: 2023, cited_by_count: 7, referenced_works: ['https://openalex.org/W600'] });
/** A preprint merged into its published record; its PDF arrives later, for the upgrade. */
const W300 = work('W300', 'Counting Nothing Carefully in Synthetic Graphs', {
  doi: 'https://doi.org/10.5555/jsr.2022.7',
  publication_year: 2022,
  locations: [{ source: JOURNAL, is_published: true, doi: 'https://doi.org/10.5555/jsr.2022.7' }, arxivLoc('2103.00003')],
});
const W800 = work('W800', 'Another Record of the Same Study', { doi: 'https://doi.org/10.7777/same.8' });
/**
 * Another record of W200 (a journal's issue of the proceedings, say): the same title, an author in common,
 * and, as OpenAlex sometimes has it, W200 among its references.
 */
const W900 = work('W900', 'Edges we never drew.', {
  doi: 'https://doi.org/10.7777/notices.9',
  authorships: [{ author: { id: 'https://openalex.org/A1', display_name: 'Ada Lovelace', orcid: null }, institutions: [] }],
  referenced_works: ['https://openalex.org/W200', 'https://openalex.org/W100'],
});
/**
 * As OpenAlex has W2168254994: one author identified (here Ada, A1), the other only by name (author.id
 * null). W951 has two such authors.
 */
const LEROY_ORCID = '0000-0002-8971-9171';
const W950 = work('W950', 'A Compiled Implementation of Strong Reduction', {
  publication_year: 2002,
  authorships: [
    { author: { id: 'https://openalex.org/A1', display_name: 'Ada Lovelace', orcid: null }, institutions: [] },
    { author: { id: null, display_name: 'Xavier Leroy' }, raw_author_name: 'X. Leroy', institutions: [] },
  ],
});
const W951 = work('W951', 'Two Unknown Authors', {
  authorships: [
    { author: { id: null, display_name: 'X. Leroy' }, raw_author_name: 'X. Leroy', institutions: [] },
    { author: { id: null, display_name: 'G. Unknown' }, raw_author_name: 'G. Unknown', institutions: [] },
  ],
});
const byAuthors = (id: string, title: string, ids: string[], extra: Partial<Work> = {}) =>
  work(id, title, { authorships: ids.map((a) => ({ author: { id: `https://openalex.org/${a}`, display_name: a }, institutions: [] })), ...extra });
/** Works of the two Xavier Leroys: one has written with Ada (W962), the other hasn't. */
const W960 = byAuthors('W960', 'Formal Verification of a Realistic Compiler', ['A20'], { publication_year: 2009, cited_by_count: 900 });
const W961 = byAuthors('W961', 'Soil Moisture in Wheat Fields', ['A21'], { publication_year: 2015, cited_by_count: 12 });
const W962 = byAuthors('W962', 'Strong Reduction, Revisited', ['A1', 'A20'], { publication_year: 2004 });
const LEROYS = [
  {
    id: 'https://openalex.org/A20', display_name: 'Xavier Leroy', display_name_alternatives: ['Xavier Leroy', 'X. Leroy'],
    orcid: `https://orcid.org/${LEROY_ORCID}`, works_count: 310, cited_by_count: 15000,
    last_known_institutions: [{ id: 'https://openalex.org/I1', display_name: 'Collège de France', ror: 'https://ror.org/04ex24z53', country_code: 'FR' }],
  },
  { id: 'https://openalex.org/A21', display_name: 'Xavier Leroy', orcid: null, works_count: 8, cited_by_count: 40, last_known_institutions: [] },
];
const WORKS = new Map([W300, W500, W600, W700, W800, W900, W950, W951].map((w) => [w.id.slice(w.id.lastIndexOf('/') + 1), w]));
const AUTHORS: Record<string, { id: string; display_name: string; orcid: string | null }> = {
  A1: { id: 'https://openalex.org/A1', display_name: 'Ada Lovelace', orcid: `https://orcid.org/${ADA_ORCID}` },
  A2: { id: 'https://openalex.org/A2', display_name: 'Alan Turing', orcid: null },
  A3: { id: 'https://openalex.org/A3', display_name: 'Grace Hopper', orcid: `https://orcid.org/${THIRD_ORCID}` },
};

function openalexRoute(url: URL): Response {
  const p = decodeURIComponent(url.pathname);
  const cost = (usd: string, body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', 'X-RateLimit-Cost-USD': usd } });
  let m: RegExpExecArray | null;
  if ((m = /^\/works\/(W\d+)$/.exec(p))) return WORKS.has(m[1]!) ? json(200, WORKS.get(m[1]!)) : json(404, {});
  if ((m = /^\/works\/doi:(.+)$/.exec(p))) {
    const w = [...WORKS.values()].find((x) => x.doi?.toLowerCase().endsWith(m![1]!.toLowerCase()));
    return w ? json(200, w) : json(404, {});
  }
  if ((m = /^\/works\/arxiv:(.+)$/.exec(p))) {
    const w = [...WORKS.values()].find((x) => (x.locations ?? []).some((l) => l.landing_page_url === `https://arxiv.org/abs/${m![1]}`));
    return w ? json(200, w) : json(404, {});
  }
  if ((m = /^\/authors\/(A\d+)$/.exec(p))) return AUTHORS[m[1]!] ? json(200, AUTHORS[m[1]!]) : json(404, {});
  if ((m = /^\/authors\/orcid:(.+)$/.exec(p))) {
    const a = Object.values(AUTHORS).find((x) => x.orcid === `https://orcid.org/${m![1]}`);
    return a ? json(200, a) : json(404, {});
  }
  if (p === '/authors') {
    const q = url.searchParams.get('search');
    if (q === 'x leroy' || q === 'xavier leroy') return cost('0.001', { meta: { count: 2 }, results: LEROYS });
    if (q === 'ada lovelace') return cost('0.001', { meta: { count: 1 }, results: [{ ...AUTHORS.A1, works_count: 5, last_known_institutions: [] }] });
    if (q) return cost('0.001', { meta: { count: 0 }, results: [] });
  }
  if (p === '/works') {
    const filter = url.searchParams.get('filter') ?? '';
    if (filter.startsWith('author.id:')) {
      const per = Number(url.searchParams.get('per_page'));
      const pool = filter === 'author.id:A20|A21,authorships.author.id:A1' ? [W962] : filter === 'author.id:A20' ? [W960, W962] : filter === 'author.id:A21' ? [W961] : [];
      return cost('0.0001', { meta: { count: pool.length }, results: pool.slice(0, per) });
    }
    if (filter.startsWith('ids.openalex:')) {
      return cost('0.0001', { meta: { count: 1 }, results: filter.slice(13).split('|').flatMap((id) => (WORKS.get(id) ? [WORKS.get(id)] : [])) });
    }
    if (filter === 'cites:W200') return cost('0.0001', { meta: { count: 42 }, results: [W700] });
    if (filter === 'cites:W100') {
      const per = Number(url.searchParams.get('per_page') ?? 25);
      return cost('0.0001', { meta: { count: 9 }, results: [W700, W500, work('W200', 'Edges We Never Drew'), W600].slice(0, per) });
    }
    if (filter.startsWith('title.search:')) return cost('0.001', { meta: { count: 2 }, results: [W500, W600] });
  }
  return json(400, { error: `fake OpenAlex: no route for ${url.pathname}${url.search}` });
}

// ---- Library fixtures --------------------------------------------------------------

const preprint = (): WorkMeta => ({
  key: 'W100',
  aliases: ['W101'],
  status: 'verified',
  version: 'preprint',
  ids: { openalex: 'W100', arxiv: '2101.00001' },
  title: 'A Synthetic Study of Imaginary Graphs',
  year: 2021,
  authors: [
    { position: 1, name: 'Ada Lovelace', openalex: 'A1', orcid: ADA_ORCID },
    { position: 2, name: 'Alan Turing', openalex: 'A2' },
  ],
  references: [],
  pdf: { file: 'pdf/W100.pdf', sha256: 'a'.repeat(64), pages: 3 },
  text: { file: 'text/W100.txt', status: 'ok' },
  abstract: { file: 'abstract/W100.md', source: 'arxiv', public: true },
});
const journal = (): WorkMeta => ({
  key: 'W200',
  aliases: [],
  status: 'verified',
  version: 'published',
  ids: { openalex: 'W200', doi: '10.5555/jsr.2021.42' },
  title: 'Edges We Never Drew',
  year: 2021,
  authors: [{ position: 1, name: 'Ada Lovelace', openalex: 'A1', orcid: ADA_ORCID }],
  references: ['W100', 'W500', 'W600'],
  pdf: { file: 'pdf/W200.pdf', sha256: 'b'.repeat(64) },
  text: { status: 'unavailable' },
});
const TEXT = 'Page one: the title and the abstract.\fPage two: a lemma.\fPage three: the references.\f';

async function harness() {
  const lib = await mkdtemp(path.join(tmpdir(), 'pubkb-mcp-'));
  await ensureLibraryDirs(lib);
  const paths = libraryPaths(lib);
  for (const m of [preprint(), journal()]) {
    await writeMeta(lib, m);
    await writeFile(paths.pdf(m.key), '%PDF-1.4 synthetic');
  }
  await writeFile(paths.text('W100'), TEXT);
  await writeFile(paths.abstract('W100'), 'We study imaginary graphs.\n');

  const brain = new FakeBrain();
  const openalexFetch = fakeFetch(openalexRoute);
  const arxivFetch = fakeFetch((url) => {
    const id = url.searchParams.get('id_list')!;
    const titles: Record<string, string> = { '2103.00003': W300.title!, '2005.00005': W500.title! };
    return new Response(atomFeed(...(titles[id] ? [atomEntry(id, { title: titles[id], summary: `The arXiv abstract of ${id}.` })] : [])), { status: 200 });
  });
  const config = { libraryDir: lib, port: 8780, publicAbstracts: 'arxiv-cc0' as const, textExtraction: 'pdftotext -layout', brainId: BRAIN_ID };
  const openalex = new OpenAlexClient({ apiKey: 'test-key', cacheDir: paths.openalexCache, fetch: openalexFetch, sleep: async () => {} });
  const arxiv = new ArxivClient({ cacheDir: paths.arxivCache, fetch: arxivFetch, intervalMs: 0, sleep: async () => {} });
  const writer = () => new BrainWriter({ client: brain.client, brainId: BRAIN_ID, libraryDir: lib, config, openalex });
  await writer().init();
  for (const k of ['W100', 'W200']) await writer().syncWork(k);

  const server = createServer({ config, openalex, arxiv, thebrain: brain.client });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'pubkb-test', version: '0' });
  await client.connect(clientSide);

  /** Calls a tool: its JSON, or { error } with the message when the tool reports one. */
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
    const text = r.content[0]!.text;
    return r.isError ? { error: text } : JSON.parse(text);
  };
  const thoughtOf = async (key: string) => (await readMeta(lib, key)).brain!.thoughtId!;
  return {
    lib, paths, brain, client, call, thoughtOf, openalexFetch, arxivFetch, writer,
    cleanup: async () => {
      await client.close();
      await rm(lib, { recursive: true, force: true });
    },
  };
}

// ---- Tests ----------------------------------------------------------------------

test('tools/list: the twenty tools, read-only ones marked, schemas with required arguments', async () => {
  const h = await harness();
  try {
    const { tools } = await h.client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      'pubkb_add', 'pubkb_add_authors', 'pubkb_author_candidates', 'pubkb_chart', 'pubkb_cited_by', 'pubkb_expand_cited_by', 'pubkb_expand_references', 'pubkb_find', 'pubkb_frontier', 'pubkb_get',
      'pubkb_ingest', 'pubkb_link_same_work', 'pubkb_mark_garbled', 'pubkb_mark_reprint', 'pubkb_merge_persons', 'pubkb_read_abstract', 'pubkb_read_text', 'pubkb_references',
      'pubkb_set_abstract', 'pubkb_verify_person',
    ]);
    const byName = new Map(tools.map((t) => [t.name, t]));
    assert.equal(byName.get('pubkb_get')!.annotations?.readOnlyHint, true);
    assert.equal(byName.get('pubkb_add')!.annotations?.readOnlyHint, false);
    assert.ok(tools.every((t) => t.annotations?.destructiveHint === false));
    assert.deepEqual(byName.get('pubkb_cited_by')!.inputSchema.required, ['work', 'scope', 'limit']);

    // Arguments are checked before anything runs.
    assert.match((await h.call('pubkb_get', {})).error, /work is required/);
    assert.match((await h.call('pubkb_cited_by', { work: 'W200', scope: 'openalex', limit: 500 })).error, /limit must be at most 200/);
    assert.match((await h.call('pubkb_get', { work: 'W200', extra: 1 })).error, /unknown argument extra/);
    assert.match((await h.call('pubkb_find', { query: 5 })).error, /query must be a string/);
    assert.equal(byName.get('pubkb_frontier')!.annotations?.readOnlyHint, true);
    assert.equal(byName.get('pubkb_author_candidates')!.annotations?.readOnlyHint, true);
    assert.match(byName.get('pubkb_author_candidates')!.description!, /CANDIDATES ONLY/);
    assert.equal(byName.get('pubkb_expand_references')!.annotations?.readOnlyHint, false);
    assert.deepEqual(byName.get('pubkb_expand_cited_by')!.inputSchema.required, ['work', 'limit']);
    assert.match((await h.call('pubkb_expand_references', { work: 'W200', write: 'yes' })).error, /write must be true or false/);
    assert.match((await h.call('pubkb_expand_references', { work: 'W200', only: 'W500' })).error, /only must be a list of strings/);
    assert.match((await h.call('pubkb_expand_cited_by', { work: 'W200' })).error, /limit is required/);
  } finally {
    await h.cleanup();
  }
});

test('pubkb_chart: draws the chart, attaches its URL to the Publication type thought once, and redraws only after a change', { skip: noGraphviz }, async () => {
  const h = await harness();
  try {
    const first = await h.call('pubkb_chart');
    assert.equal(first.url, 'http://localhost:8780/chart');
    assert.equal(first.svg, 'http://localhost:8780/chart/citations.svg');
    assert.equal(first.drawn, true);
    assert.deepEqual(
      { works: first.stats.works, linked: first.stats.linked, citations: first.stats.citations, skeleton: first.stats.skeleton },
      { works: 2, linked: 2, citations: 1, skeleton: 1 },
    );
    const type = h.brain.byName('Publication', 2)[0]!.id;
    assert.deepEqual(first.attachment, { thoughtId: type, result: 'added' });
    assert.deepEqual(h.brain.urlsOf(type), ['Citation chart http://localhost:8780/chart']);

    const second = await h.call('pubkb_chart');
    assert.equal(second.drawn, false, 'the library is unchanged');
    assert.equal(second.attachment.result, 'present');
    assert.equal(h.brain.urlsOf(type).length, 1);

    await writeMeta(h.lib, { ...(await readMeta(h.lib, 'W100')), title: 'A Renamed Study' });
    const third = await h.call('pubkb_chart', { attach: false });
    assert.equal(third.drawn, true);
    assert.equal(third.attachment, undefined);
    // Each dot opens its Publication thought in TheBrain.
    const svg = await readFile(third.file, 'utf8');
    assert.equal(svg.match(/xlink:href="brain:\/\/api\.thebrain\.com\//g)?.length, 2);

    // The bare SVG's URL, as pubkb_chart first attached it, is moved to the page, in place.
    const att = h.brain.attachments.find((x) => x.sourceId === type && x.type === 3)!;
    att.location = 'http://localhost:8780/chart/citations.svg';
    const moved = await h.call('pubkb_chart');
    assert.equal(moved.attachment.result, 'moved');
    assert.deepEqual(h.brain.urlsOf(type), ['Citation chart http://localhost:8780/chart']);
    assert.equal((await h.call('pubkb_chart')).attachment.result, 'present');
  } finally {
    await h.cleanup();
  }
});

test('work references: key, alias, W-id URL, DOI, arXiv ID and thought ID all resolve to one work', async () => {
  const h = await harness();
  try {
    const id = await h.thoughtOf('W100');
    for (const ref of ['W100', 'W101', 'https://openalex.org/W100', 'arXiv:2101.00001', '2101.00001v3', id, id.toUpperCase()]) {
      const r = await h.call('pubkb_get', { work: ref });
      assert.equal(r.key, 'W100', ref);
      assert.equal(r.thoughtId, id, ref);
    }
    assert.equal((await h.call('pubkb_get', { work: 'doi:10.5555/JSR.2021.42' })).key, 'W200');
    assert.match((await h.call('pubkb_get', { work: 'W999' })).error, /No work in the library or the brain matches W999/);
    assert.match((await h.call('pubkb_get', { work: 'Edges We Never Drew' })).error, /isn't a work key.*pubkb_find/);
    // A thought that isn't a Publication isn't a work.
    const ada = h.brain.ofType('Person').find((p) => p.name === 'Ada Lovelace')!;
    assert.match((await h.call('pubkb_get', { work: ada.id })).error, /is a Person, not a Publication/);
  } finally {
    await h.cleanup();
  }
});

test('pubkb_get, pubkb_read_abstract and pubkb_read_text on a library work', async () => {
  const h = await harness();
  try {
    const g = await h.call('pubkb_get', { work: 'W100' });
    assert.equal(g.status, 'verified');
    assert.deepEqual(g.brain.tags, ['2021', 'Preprint', 'Verified']);
    assert.equal(g.brain.type, 'Publication');
    assert.equal(g.brain.children, 1, 'W200 cites it');
    assert.equal(g.urls.local.pdf, 'http://localhost:8780/w/W100/pdf');
    assert.equal(g.urls.public.arxiv, 'https://arxiv.org/abs/2101.00001');
    assert.equal(g.pdfPath, h.paths.pdf('W100'));
    assert.equal(g.meta.title, 'A Synthetic Study of Imaginary Graphs');
    assert.equal(g.usage.openalex.apiCalls, 0);
    // No text, no Text link.
    assert.equal((await h.call('pubkb_get', { work: 'W200' })).urls.local.text, undefined);

    const a = await h.call('pubkb_read_abstract', { work: 'W100' });
    assert.deepEqual([a.key, a.source, a.public, a.markdown], ['W100', 'arxiv', true, 'We study imaginary graphs.']);

    const t1 = await h.call('pubkb_read_text', { work: 'W100', limit: 40 });
    assert.equal(t1.text, TEXT.slice(0, 40));
    assert.equal(t1.nextOffset, 40);
    assert.deepEqual(t1.pages, { from: 1, to: 2, of: 3 });
    assert.equal(t1.pdfPath, h.paths.pdf('W100'));
    const t2 = await h.call('pubkb_read_text', { work: 'W100', offset: t1.nextOffset, limit: 1000 });
    assert.equal(t1.text + t2.text, TEXT);
    assert.equal(t2.nextOffset, null);
    assert.equal(t2.pages.from, 2);

    const none = await h.call('pubkb_read_text', { work: 'W200' });
    assert.deepEqual([none.status, none.text, none.pdfPath], ['unavailable', null, h.paths.pdf('W200')]);
    assert.match(none.note, /Read its pages from pdfPath\..*pubkb_set_abstract with transcribed: pages/);
    assert.match((await h.call('pubkb_read_abstract', { work: 'W200' })).error, /W200 has no abstract: its PDF has no text layer/);
  } finally {
    await h.cleanup();
  }
});

test("pubkb_mark_garbled: on the human's word; pubkb_get and pubkb_read_text report it; reversible", async () => {
  const h = await harness();
  try {
    const { tools } = await h.client.listTools();
    const def = tools.find((t) => t.name === 'pubkb_mark_garbled')!;
    assert.match(def.description!, /ONLY ON THE HUMAN'S WORD: never on your own judgment/);
    assert.equal(def.annotations?.readOnlyHint, false);
    const setDef = tools.find((t) => t.name === 'pubkb_set_abstract')!;
    assert.deepEqual((setDef.inputSchema.properties as any).transcribed.enum, ['pages', 'human']);
    assert.match((await h.call('pubkb_set_abstract', { work: 'W100', text: 'x', transcribed: 'memory' })).error, /transcribed must be one of pages, human/);

    // Unmarked: nothing said.
    assert.equal((await h.call('pubkb_get', { work: 'W100' })).garbled, undefined);
    assert.equal((await h.call('pubkb_read_text', { work: 'W100' })).garbled, undefined);

    const writes = h.brain.client.usage.writes;
    const m = await h.call('pubkb_mark_garbled', { work: 'arXiv:2101.00001', note: 'a scan with a poor OCR layer' });
    assert.equal(m.result, 'marked');
    assert.equal(m.key, 'W100');
    assert.equal(m.thoughtId, await h.thoughtOf('W100'));
    assert.deepEqual([m.garbled.by, m.garbled.note], ['agent', 'a scan with a poor OCR layer']);
    assert.ok(!Number.isNaN(Date.parse(m.garbled.at)));
    assert.equal(h.brain.client.usage.writes, writes, 'the brain is not written');
    assert.deepEqual((await readMeta(h.lib, 'W100')).text?.garbled, m.garbled);
    assert.equal((await h.call('pubkb_mark_garbled', { work: 'W100' })).result, 'unchanged');

    // Reported where an agent reads the text: the text is still there, with a note to read the pages.
    const g = await h.call('pubkb_get', { work: 'W100' });
    assert.deepEqual(g.garbled, m.garbled);
    assert.match(g.note, /marked this PDF's text layer garbled.*Read the pages from pdfPath/);
    assert.equal(g.urls.local.text, 'http://localhost:8780/w/W100/text');
    const t = await h.call('pubkb_read_text', { work: 'W100' });
    assert.deepEqual(t.garbled, m.garbled);
    assert.match(t.note, /pdfPath/);
    assert.equal(t.text, TEXT);
    assert.equal(t.pdfPath, h.paths.pdf('W100'));

    // arXiv's abstract still can't be replaced by a transcription.
    assert.match(
      (await h.call('pubkb_set_abstract', { work: 'W100', text: 'We study imaginary graphs, carefully and at length, twice.', transcribed: 'pages', replace: true })).error,
      /arXiv's abstract, which a clipping never replaces/,
    );

    // Refused: a text layer pdftotext found unusable, and a stub.
    assert.match((await h.call('pubkb_mark_garbled', { work: 'W200' })).error, /W200 has no text layer pubkb uses/);
    const stub = await h.call('pubkb_add', { identifier: 'W600' });
    assert.match((await h.call('pubkb_mark_garbled', { work: stub.thoughtId })).error, /isn't in the library/);

    const c = await h.call('pubkb_mark_garbled', { work: 'W100', clear: true });
    assert.deepEqual([c.result, c.garbled], ['cleared', undefined]);
    assert.equal((await readMeta(h.lib, 'W100')).text?.garbled, undefined);
    assert.equal((await h.call('pubkb_read_text', { work: 'W100' })).garbled, undefined);
  } finally {
    await h.cleanup();
  }
});

test('pubkb_add: a Resolved stub with its identifiers, Cites links and open-access locations; again, nothing changes', async () => {
  const h = await harness();
  try {
    const r = await h.call('pubkb_add', { identifier: 'https://doi.org/10.7777/RARE.5' });
    assert.equal(r.result, 'created');
    assert.equal(r.status, 'resolved');
    assert.deepEqual(r.ids, { openalex: 'W500', doi: '10.7777/rare.5', arxiv: '2005.00005' });
    assert.equal(r.key, undefined, 'a stub has no key: no meta file');
    const id = r.thoughtId;
    assert.equal(h.brain.thoughts.get(id)!.name, 'Rare Edges in Imaginary Graphs');
    assert.deepEqual(h.brain.tagsOf(id), ['2020', 'Resolved']);
    assert.deepEqual(h.brain.urlsOf(id).sort(), [
      'DOI https://doi.org/10.7777/rare.5',
      'OpenAlex https://openalex.org/W500',
      'arXiv https://arxiv.org/abs/2005.00005',
    ]);
    assert.equal(pubkbBlockOf(h.brain.notes.get(id)!), 'status: resolved\ndoi: 10.7777/rare.5\narxiv: 2005.00005\nopenalex: W500\nyear: 2020');
    // Cites: W200 (in the library) cites it, and it cites W100. The cited work is the parent.
    assert.deepEqual(h.brain.parentsOf(await h.thoughtOf('W200')).map((t) => t.id).includes(id), true);
    assert.deepEqual(h.brain.parentsOf(id).map((t) => t.id).includes(await h.thoughtOf('W100')), true);
    // No meta file: a stub lives only in the brain.
    await assert.rejects(readMeta(h.lib, 'W500'));

    // Open-access copies are reported, best first, and nothing is downloaded.
    assert.deepEqual(r.openAccess.map((l: { url: string }) => l.url), ['https://arxiv.org/abs/2005.00005', 'https://journal.example/rare-5']);
    assert.equal(r.openAccess[0].best, true);
    assert.ok(h.openalexFetch.calls.every((c) => c.url.startsWith('https://api.openalex.org/')));
    assert.equal(h.arxivFetch.calls.length, 0);
    assert.equal(r.usage.openalex.spentUsd, 0, 'a lookup by DOI is free');

    // Again, by another identifier: the same thought, and not one write.
    const writes = h.brain.client.usage.writes;
    for (const again of ['W500', 'arXiv:2005.00005', '10.7777/rare.5']) {
      const x = await h.call('pubkb_add', { identifier: again });
      assert.deepEqual([x.result, x.thoughtId, x.status], ['exists', id, 'resolved'], again);
      assert.equal(x.usage.thebrain.writes, 0);
    }
    assert.equal(h.brain.client.usage.writes, writes);
    assert.equal(h.brain.ofType('Publication').length, 3);

    // A work the library has is reported with its key, and OpenAlex isn't asked.
    const lib = await h.call('pubkb_add', { identifier: '10.5555/jsr.2021.42' });
    assert.deepEqual([lib.result, lib.key, lib.status, lib.usage.openalex.apiCalls], ['exists', 'W200', 'verified', 0]);
  } finally {
    await h.cleanup();
  }
});

test('pubkb_add: two quick calls for one work make one thought', async () => {
  const h = await harness();
  try {
    const [a, b] = await Promise.all([h.call('pubkb_add', { identifier: 'W800' }), h.call('pubkb_add', { identifier: '10.7777/same.8' })]);
    assert.deepEqual([a.result, b.result].sort(), ['created', 'exists']);
    assert.equal(a.thoughtId, b.thoughtId);
    assert.equal(h.brain.byName('Another Record of the Same Study').length, 1);
  } finally {
    await h.cleanup();
  }
});

test('pubkb_add: a title returns candidates and creates nothing; the search cost is reported', async () => {
  const h = await harness();
  try {
    const before = h.brain.thoughts.size;
    const r = await h.call('pubkb_add', { identifier: 'rare edges imaginary graphs' });
    assert.equal(r.result, 'candidates');
    assert.deepEqual(r.candidates.map((c: { openalex: string }) => c.openalex), ['W500', 'W600']);
    assert.deepEqual(r.candidates[0].authors, ['Ada Lovelace', 'Alan Turing']);
    assert.equal(r.candidates[0].status, 'absent');
    assert.equal(r.usage.openalex.spentUsd, 0.001);
    assert.equal(h.brain.thoughts.size, before);
    assert.match((await h.call('pubkb_add', { identifier: '10.9999/nobody.1' })).error, /OpenAlex doesn't know/);
  } finally {
    await h.cleanup();
  }
});

test('pubkb_find: identifiers exactly, titles in the library, stubs through the lagging search', async () => {
  const h = await harness();
  try {
    const lib = await h.call('pubkb_find', { query: 'imaginary graphs' });
    assert.deepEqual(lib.matches.map((m: { key: string }) => m.key), ['W100']);
    assert.match(lib.note, /lags/);
    assert.deepEqual((await h.call('pubkb_find', { query: 'Edges We Never Drew' })).matches[0].matchedBy, 'title (exact)');

    // A stub made just now: search can't see it yet, but its identifier finds it at once.
    h.brain.settle();
    h.brain.staleSearch = true;
    const stub = await h.call('pubkb_add', { identifier: 'W500' });
    assert.equal((await h.call('pubkb_find', { query: 'rare edges' })).matches.length, 0);
    const byDoi = await h.call('pubkb_find', { query: '10.7777/rare.5' });
    assert.deepEqual([byDoi.matches[0].thoughtId, byDoi.matches[0].status, byDoi.matches[0].in], [stub.thoughtId, 'resolved', 'brain']);
    // Once the index catches up, the title finds it too.
    h.brain.staleSearch = false;
    const both = await h.call('pubkb_find', { query: 'imaginary graphs' });
    assert.deepEqual(both.matches.map((m: { in: string; status: string }) => `${m.in} ${m.status}`), ['library verified', 'brain resolved']);
    assert.deepEqual((await h.call('pubkb_find', { query: 'imaginary graphs', status: 'resolved' })).matches.length, 1);
    assert.deepEqual((await h.call('pubkb_find', { query: 'imaginary graphs', year: 2020 })).matches[0].thoughtId, stub.thoughtId);
    assert.equal((await h.call('pubkb_find', { query: 'W999' })).matches.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('pubkb_references and pubkb_cited_by: statuses from the library and the brain; OpenAlex costs reported', async () => {
  const h = await harness();
  try {
    const stub = await h.call('pubkb_add', { identifier: 'W500' });
    const refs = await h.call('pubkb_references', { work: 'W200' });
    assert.equal(refs.count, 3);
    assert.deepEqual(
      refs.references.map((r: { openalex: string; status: string; title: string }) => [r.openalex, r.status, r.title]),
      [
        ['W100', 'verified', 'A Synthetic Study of Imaginary Graphs'],
        ['W500', 'resolved', 'Rare Edges in Imaginary Graphs'],
        ['W600', 'absent', 'Absent Friends in Sparse Graphs'],
      ],
    );
    assert.equal(refs.references[1].thoughtId, stub.thoughtId);
    assert.equal(refs.usage.openalex.spentUsd, 0.0001, 'one batch for the title the library and the brain lack');
    assert.deepEqual((await h.call('pubkb_references', { work: 'W200', status: 'absent' })).references.map((r: { openalex: string }) => r.openalex), ['W600']);
    // A stub's references come from its OpenAlex record (a free lookup, cached by now).
    const stubRefs = await h.call('pubkb_references', { work: stub.thoughtId });
    assert.deepEqual(stubRefs.references.map((r: { key: string }) => r.key), ['W100']);

    const brain = await h.call('pubkb_cited_by', { work: 'W100', scope: 'brain', limit: 10 });
    assert.deepEqual(brain.citedBy.map((c: { key?: string; status: string }) => `${c.key ?? 'stub'} ${c.status}`).sort(), ['W200 verified', 'stub resolved']);
    assert.equal(brain.count, 2);
    assert.equal((await h.call('pubkb_cited_by', { work: 'W100', scope: 'brain', limit: 1 })).citedBy.length, 1);

    const oa = await h.call('pubkb_cited_by', { work: 'W200', scope: 'openalex', limit: 5 });
    assert.deepEqual([oa.count, oa.returned, oa.citedBy[0].openalex, oa.citedBy[0].status, oa.citedBy[0].citedByCount], [42, 1, 'W700', 'absent', 7]);
    assert.equal(oa.usage.openalex.spentUsd, 0.0001);
    // Cached: the same question again is free.
    assert.equal((await h.call('pubkb_cited_by', { work: 'W200', scope: 'openalex', limit: 5 })).usage.openalex.apiCalls, 0);

    // A stub has no text, but an arXiv abstract when it has an arXiv ID.
    assert.match((await h.call('pubkb_read_text', { work: stub.thoughtId })).error, /no PDF/);
    const abs = await h.call('pubkb_read_abstract', { work: 'W500' });
    assert.deepEqual([abs.source, abs.markdown], ['arxiv', 'The arXiv abstract of 2005.00005.']);
  } finally {
    await h.cleanup();
  }
});

// ---- Fan-out (phase 6) -------------------------------------------------------------

/** What the fake brain holds, to check that a preview writes nothing. */
const brainState = (h: Awaited<ReturnType<typeof harness>>) => ({
  thoughts: h.brain.thoughts.size,
  links: h.brain.links.length,
  attachments: h.brain.attachments.length,
  writes: h.brain.client.usage.writes,
});
type Row = { openalex: string; outcome: string; link?: string; thoughtId?: string; status?: string; key?: string; reason?: string };
const outcomes = (r: { works: Row[] }) => r.works.map((x) => `${x.openalex} ${x.outcome}${x.link ? ` ${x.link}` : ''}`);

test('pubkb_frontier: works the library cites and lacks, ranked; stubs or not; writes nothing', async () => {
  const h = await harness();
  try {
    // A third library work citing W500 and W600 again, and a W-id OpenAlex doesn't know.
    await writeMeta(h.lib, { ...journal(), key: 'W900', ids: { openalex: 'W900' }, title: 'A Third Synthetic Paper', references: ['W500', 'W600', 'W999', 'W100'] });
    const stub = await h.call('pubkb_add', { identifier: 'W600' });
    const before = brainState(h);

    const r = await h.call('pubkb_frontier', {});
    assert.equal(r.candidates, 3, 'W100 is in the library, so it never counts');
    // W500 and W600 tie on score (2): W500 has more citations in OpenAlex, though it's newer.
    assert.deepEqual(
      r.frontier.map((f: { openalex: string; score: number; status: string }) => `${f.openalex} ${f.score} ${f.status}`),
      ['W500 2 absent', 'W600 2 resolved', 'W999 1 absent'],
    );
    assert.deepEqual(r.frontier[0].citedBy, ['W200', 'W900']);
    assert.equal(r.frontier[0].title, 'Rare Edges in Imaginary Graphs');
    assert.equal(r.frontier[0].openAccess[0].url, 'https://arxiv.org/abs/2005.00005');
    assert.equal(r.frontier[1].thoughtId, stub.thoughtId);
    assert.match(r.frontier[2].note, /no record/);
    assert.equal(r.usage.openalex.spentUsd, 0.0001, 'one batch for the records the cache lacks');
    assert.deepEqual(brainState(h), before, 'the frontier writes nothing');

    // n: the top one, ties broken the same way.
    assert.deepEqual((await h.call('pubkb_frontier', { n: 1 })).frontier.map((f: { openalex: string }) => f.openalex), ['W500']);
    // near: only what that work cites, ranked by the whole library's count.
    const near = await h.call('pubkb_frontier', { near: '10.5555/jsr.2021.42' });
    assert.equal(near.near.key, 'W200');
    assert.deepEqual(near.frontier.map((f: { openalex: string }) => f.openalex), ['W500', 'W600']);
    assert.deepEqual(brainState(h), before);
  } finally {
    await h.cleanup();
  }
});

test('pubkb_expand_references: a preview by default; with write, only the stubs asked for, linked Cites; again, nothing changes', async () => {
  const h = await harness();
  try {
    const before = brainState(h);
    const preview = await h.call('pubkb_expand_references', { work: 'W200' });
    assert.equal(preview.write, false);
    // Most cited first; W100 is in the library, and the rest would be new stubs.
    assert.deepEqual(outcomes(preview), ['W500 would-create', 'W100 in-library', 'W600 would-create']);
    assert.deepEqual(preview.tally, { 'would-create': 2, 'in-library': 1 });
    assert.match(preview.note, /Preview: nothing was written\. 2 new stubs would be made/);
    assert.equal(preview.works[0].openAccess[0].url, 'https://arxiv.org/abs/2005.00005');
    assert.equal(preview.usage.thebrain.writes, 0);
    assert.deepEqual(brainState(h), before, 'a preview writes nothing');

    // limit caps the new stubs.
    const capped = await h.call('pubkb_expand_references', { work: 'W200', limit: 1 });
    assert.deepEqual(outcomes(capped), ['W500 would-create', 'W100 in-library', 'W600 over-limit']);
    assert.match(capped.note, /1 more past the limit/);
    assert.match((await h.call('pubkb_expand_references', { work: 'W200', only: ['W123'] })).error, /doesn't cite W123/);
    assert.deepEqual(brainState(h), before);

    // write, with limit: the same call twice makes the same stubs once. Stubs already there count
    // toward the limit, so a second run doesn't reach further down the list.
    const w200 = await h.thoughtOf('W200');
    const first = await h.call('pubkb_expand_references', { work: 'W200', limit: 1, write: true });
    assert.deepEqual(outcomes(first), ['W500 created exists', 'W100 in-library exists', 'W600 over-limit']);
    const second = await h.call('pubkb_expand_references', { work: 'W200', limit: 1, write: true });
    assert.deepEqual([outcomes(second), second.usage.thebrain.writes], [['W500 exists exists', 'W100 in-library exists', 'W600 over-limit'], 0]);
    assert.equal(h.brain.byName('Absent Friends in Sparse Graphs').length, 0);

    // write, with only: exactly that stub, as a parent of W200.
    const made = await h.call('pubkb_expand_references', { work: 'W200', only: ['https://openalex.org/W600'], write: true });
    assert.deepEqual(outcomes(made), ['W600 created exists'], 'addStub already linked it to W200, which cites it');
    const w600 = made.works[0].thoughtId;
    assert.deepEqual(h.brain.tagsOf(w600), ['2019', 'Resolved']);
    assert.ok(h.brain.parentsOf(w200).some((t) => t.id === w600));
    assert.equal(h.brain.linkTypeOf(w600, w200), 'Cites');
    assert.equal(h.brain.byName('Absent Friends in Sparse Graphs').length, 1);

    // Again: nothing changes.
    const again = await h.call('pubkb_expand_references', { work: 'W200', only: ['W600'], write: true });
    assert.deepEqual([outcomes(again), again.usage.thebrain.writes], [['W600 exists exists'], 0]);

    // A library work's untyped link gets its type; nothing else changes.
    delete h.brain.linkBetween(await h.thoughtOf('W100'), w200)!.typeId;
    const typed = await h.call('pubkb_expand_references', { work: 'W200', only: ['W100'], write: true });
    assert.deepEqual([outcomes(typed), typed.usage.thebrain.writes, h.brain.linkTypeOf(await h.thoughtOf('W100'), w200)], [['W100 in-library typed'], 1, 'Cites']);

    // Two thoughts have one link: the reverse direction is left alone.
    const reverse = await h.writer().linkCites(w200, await h.thoughtOf('W100'));
    assert.equal(reverse.result, 'refused');
    assert.match(reverse.reason!, /other way round/);
  } finally {
    await h.cleanup();
  }
});

test('pubkb_expand_references on a stub: its references become its parents; a Same work pair is left alone', async () => {
  const h = await harness();
  try {
    const w700 = (await h.call('pubkb_add', { identifier: 'W700' })).thoughtId;
    assert.match((await h.call('pubkb_expand_references', { work: 'W700', write: true, only: ['W600'] })).works[0].outcome, /created/);
    const w600 = h.brain.byName('Absent Friends in Sparse Graphs')[0]!.id;
    assert.ok(h.brain.parentsOf(w700).some((t) => t.id === w600), 'a stub gets no Cites links from addStub: linkCites makes this one');
    assert.equal(h.brain.linkTypeOf(w600, w700), 'Cites');
  } finally {
    await h.cleanup();
  }
  const g = await harness();
  try {
    const a = await g.call('pubkb_add', { identifier: 'W700' });
    const b = await g.call('pubkb_add', { identifier: 'W600' });
    await g.call('pubkb_link_same_work', { a: a.thoughtId, b: b.thoughtId });
    const r = await g.call('pubkb_expand_references', { work: 'W700', write: true });
    assert.deepEqual(outcomes(r), ['W600 exists refused']);
    assert.match(r.works[0].reason, /jump/);
    assert.equal(g.brain.linkBetween(a.thoughtId, b.thoughtId)?.relation, 3, 'the jump stays');
  } finally {
    await g.cleanup();
  }
});

test('pubkb_expand_cited_by: the most cited citing works, previewed; with write, stubs as children', async () => {
  const h = await harness();
  try {
    const before = brainState(h);
    const preview = await h.call('pubkb_expand_cited_by', { work: 'W100', limit: 3 });
    assert.deepEqual([preview.count, preview.returned], [9, 3]);
    assert.deepEqual(outcomes(preview), ['W700 would-create', 'W500 would-create', 'W200 in-library']);
    assert.equal(preview.usage.openalex.spentUsd, 0.0001);
    assert.deepEqual(brainState(h), before);
    assert.match((await h.call('pubkb_expand_cited_by', { work: 'W100', limit: 3, only: ['W600'] })).error, /isn't among the 3 most cited works citing W100.*Raise limit/);

    const w100 = await h.thoughtOf('W100');
    const made = await h.call('pubkb_expand_cited_by', { work: 'W100', limit: 3, only: ['W700'], write: true });
    assert.deepEqual(outcomes(made), ['W700 created linked']);
    assert.ok(h.brain.parentsOf(made.works[0].thoughtId).some((t) => t.id === w100), 'the citing work is a child of the cited one');
    assert.equal(h.brain.linkTypeOf(w100, made.works[0].thoughtId), 'Cites');
    assert.equal(made.usage.openalex.apiCalls, 0, 'the citing works were cached by the preview');
    assert.equal(h.brain.byName('Rare Edges in Imaginary Graphs').length, 0);
  } finally {
    await h.cleanup();
  }
});

test('pubkb_link_same_work: a jump between two Publications, once; never over another link', async () => {
  const h = await harness();
  try {
    const a = await h.call('pubkb_add', { identifier: 'W500' });
    const b = await h.call('pubkb_add', { identifier: 'W800' });
    const r = await h.call('pubkb_link_same_work', { a: 'W500', b: b.thoughtId });
    assert.equal(r.result, 'linked');
    assert.equal(h.brain.linkBetween(a.thoughtId, b.thoughtId)?.relation, 3);
    assert.equal(h.brain.linkTypeOf(a.thoughtId, b.thoughtId), 'Same work');
    const again = await h.call('pubkb_link_same_work', { a: '10.7777/same.8', b: 'arXiv:2005.00005' });
    assert.deepEqual([again.result, again.usage.thebrain.writes], ['exists', 0]);
    // A jump made before link types (untyped) gets its type.
    delete h.brain.linkBetween(a.thoughtId, b.thoughtId)!.typeId;
    const typed = await h.call('pubkb_link_same_work', { a: 'W500', b: 'W800' });
    assert.deepEqual([typed.result, typed.usage.thebrain.writes, h.brain.linkTypeOf(a.thoughtId, b.thoughtId)], ['exists', 1, 'Same work']);

    // W200 cites W500: a parent-child link already, which pubkb won't turn into a jump on its own.
    const w200 = await h.thoughtOf('W200');
    const cites = await h.call('pubkb_link_same_work', { a: 'W200', b: 'W500' });
    assert.equal(cites.result, 'refused');
    assert.match(cites.reason, /replaceCites: true/);
    assert.equal(h.brain.linkBetween(w200, a.thoughtId)?.relation, 1);
    assert.equal(h.brain.linkTypeOf(w200, a.thoughtId), 'Cites');
    assert.equal((await h.call('pubkb_link_same_work', { a: 'W100', b: 'W101' })).result, 'refused');

    // On the human's word, the Cites link becomes the Same work jump: the same link, changed in place.
    const linkId = h.brain.linkBetween(w200, a.thoughtId)!.id;
    const count = h.brain.links.length;
    const replaced = await h.call('pubkb_link_same_work', { a: 'W200', b: 'W500', replaceCites: true });
    assert.equal(replaced.result, 'replaced');
    const after = h.brain.linkBetween(w200, a.thoughtId)!;
    assert.deepEqual([after.id, after.relation, h.brain.linkTypeOf(w200, a.thoughtId), h.brain.links.length], [linkId, 3, 'Same work', count]);
    const replacedAgain = await h.call('pubkb_link_same_work', { a: 'W200', b: 'W500', replaceCites: true });
    assert.deepEqual([replacedAgain.result, replacedAgain.usage.thebrain.writes], ['exists', 0]);

    // A jump the human made from a Cites link in TheBrain keeps the type Cites: replaceCites retypes it.
    after.typeId = h.brain.linkTypes.find((t) => t.name === 'Cites')!.id;
    assert.equal((await h.call('pubkb_link_same_work', { a: 'W200', b: 'W500' })).result, 'refused');
    assert.equal((await h.call('pubkb_link_same_work', { a: 'W200', b: 'W500', replaceCites: true })).result, 'replaced');
    assert.deepEqual([after.relation, h.brain.linkTypeOf(w200, a.thoughtId)], [3, 'Same work']);

    // A parent-child link the human gave a type of their own stays, replaceCites or not.
    const w100 = await h.thoughtOf('W100');
    const mine = h.brain.addLinkType('Extends');
    await h.brain.client.createLink(BRAIN_ID, { thoughtIdA: w100, thoughtIdB: b.thoughtId, relation: 1, typeId: mine });
    const theirs = await h.call('pubkb_link_same_work', { a: 'W100', b: 'W800', replaceCites: true });
    assert.equal(theirs.result, 'refused');
    assert.match(theirs.reason, /"Extends"/);
    assert.deepEqual([h.brain.linkBetween(w100, b.thoughtId)?.relation, h.brain.linkTypeOf(w100, b.thoughtId)], [1, 'Extends']);
  } finally {
    await h.cleanup();
  }
});

test('pubkb_verify_person: records the ORCID and tags Verified; refuses on any disagreement', async () => {
  const h = await harness();
  try {
    const alan = h.brain.ofType('Person').find((p) => p.name === 'Alan Turing')!;
    const ada = h.brain.ofType('Person').find((p) => p.name === 'Ada Lovelace')!;
    h.brain.notes.set(alan.id, `${h.brain.notes.get(alan.id)}\nMet him at the conference.\n`);

    const r = await h.call('pubkb_verify_person', { person: 'A2', orcid: `https://orcid.org/${OTHER_ORCID}` });
    assert.deepEqual([r.result, r.thoughtId, r.orcid], ['verified', alan.id, OTHER_ORCID]);
    assert.deepEqual(r.openalex, { A2: null });
    assert.deepEqual(h.brain.tagsOf(alan.id), ['Verified']);
    assert.ok(h.brain.urlsOf(alan.id).includes(`ORCID https://orcid.org/${OTHER_ORCID}`));
    assert.equal(pubkbBlockOf(h.brain.notes.get(alan.id)!), `orcid: ${OTHER_ORCID}\nopenalex: A2`);
    assert.ok(h.brain.notes.get(alan.id)!.endsWith('Met him at the conference.\n'), "the human's part of the note stays");

    const again = await h.call('pubkb_verify_person', { person: alan.id, orcid: OTHER_ORCID });
    assert.deepEqual([again.result, again.usage.thebrain.writes], ['exists', 0]);

    // A different ORCID on the thought, an ORCID another thought carries, or OpenAlex disagreeing: nothing changes.
    const writes = h.brain.client.usage.writes;
    const clash = await h.call('pubkb_verify_person', { person: alan.id, orcid: THIRD_ORCID });
    assert.equal(clash.result, 'refused');
    assert.deepEqual(clash.orcids, [OTHER_ORCID]);
    const personType = h.brain.byName('Person', 2)[0]!.id;
    const grace = h.brain.add({ name: 'Grace Hopper', kind: 1, typeId: personType });
    assert.match((await h.call('pubkb_verify_person', { person: grace, orcid: ADA_ORCID })).reason, /another thought carries this ORCID/);
    assert.equal(h.brain.client.usage.writes, writes);
    const carol = h.brain.add({ name: 'Carol Shaw', kind: 1, typeId: personType });
    await h.brain.client.addUrl(BRAIN_ID, carol, 'https://openalex.org/A3', 'OpenAlex');
    const writes2 = h.brain.client.usage.writes;
    const disagree = await h.call('pubkb_verify_person', { person: 'A3', orcid: OTHER_ORCID });
    assert.equal(disagree.thoughtId, carol);
    assert.match(disagree.reason, new RegExp(`OpenAlex lists a different ORCID for A3 \\(${THIRD_ORCID}\\)`));
    assert.equal(h.brain.client.usage.writes, writes2);
    assert.deepEqual(h.brain.tagsOf(ada.id), ['Verified']);

    // Names and bad ORCIDs aren't accepted; a Publication isn't a Person.
    assert.match((await h.call('pubkb_verify_person', { person: 'Alan Turing', orcid: OTHER_ORCID })).error, /A name doesn't identify a person/);
    assert.match((await h.call('pubkb_verify_person', { person: alan.id, orcid: '0000-0001-5109-3701' })).error, /isn't a valid ORCID/);
    assert.match((await h.call('pubkb_verify_person', { person: await h.thoughtOf('W100'), orcid: THIRD_ORCID })).reason, /isn't a Person thought/);
  } finally {
    await h.cleanup();
  }
});

test('pubkb_merge_persons: by thought ID, never a name; pending-delete, then merged once the human deletes the other', async () => {
  const h = await harness();
  try {
    const alan = h.brain.ofType('Person').find((p) => p.name === 'Alan Turing')!;
    const personType = h.brain.byName('Person', 2)[0]!.id;
    const twin = h.brain.add({ name: 'A. M. Turing', kind: 1, typeId: personType });
    await h.brain.client.addUrl(BRAIN_ID, twin, 'https://openalex.org/A3', 'OpenAlex');
    AUTHORS.A3!.orcid = null;
    try {
      assert.match((await h.call('pubkb_merge_persons', { keep: 'Alan Turing', others: [twin] })).error, /A name doesn't identify a person/);
      const first = await h.call('pubkb_merge_persons', { keep: alan.id, others: [twin] });
      assert.deepEqual([first.result, first.openalex, first.toDelete[0].thoughtId], ['pending-delete', ['A2', 'A3'], twin]);
      assert.ok(first.usage.thebrain.writes > 0);
      h.brain.remove(twin);
      const second = await h.call('pubkb_merge_persons', { keep: alan.id });
      assert.deepEqual([second.result, pubkbBlockOf(h.brain.notes.get(alan.id)!)], ['merged', 'openalex: A2, A3']);
      assert.equal((await h.call('pubkb_merge_persons', { keep: alan.id })).result, 'unchanged');
    } finally {
      AUTHORS.A3!.orcid = `https://orcid.org/${THIRD_ORCID}`;
    }
  } finally {
    await h.cleanup();
  }
});

test('pubkb_ingest: the PDF of a Resolved stub upgrades it to Verified, on the same thought', { skip: noPoppler }, async () => {
  const h = await harness();
  try {
    const stub = await h.call('pubkb_add', { identifier: '10.5555/jsr.2022.7' });
    assert.deepEqual(h.brain.tagsOf(stub.thoughtId), ['2022', 'Resolved']);

    const pdf = makePdf({
      pages: [
        ['arXiv:2103.00003v1 [cs.LG] 3 Mar 2021', W300.title!, 'Ada Lovelace and Alan Turing', 'Abstract', 'We count nothing.', '1 Introduction', 'Body text.'],
        ['References', '[1] Someone else. doi:10.9999/cited.1'],
      ],
    });
    await writeFile(path.join(h.paths.ingest, 'counting.pdf'), pdf);
    const r = await h.call('pubkb_ingest', {});
    assert.equal(r.results.length, 1);
    const [res] = r.results;
    assert.equal(res.result, 'upgraded');
    assert.equal(res.key, 'W300');
    assert.equal(res.thoughtId, stub.thoughtId);
    assert.equal(res.brain.upgradedFrom, 'Resolved');
    assert.ok(res.brain.changes.includes('took off the Resolved tag'));
    assert.deepEqual(h.brain.tagsOf(stub.thoughtId), ['2021', '2022', 'Preprint', 'Verified']);
    assert.equal(h.brain.byName('Resolved', 4).length, 1, 'the tag itself stays');
    assert.equal(await h.thoughtOf('W300'), stub.thoughtId);
    assert.equal(h.brain.byName(W300.title!).length, 1);
    assert.equal((await h.call('pubkb_get', { work: 'W300' })).status, 'verified');

    // The inbox is empty now; a missing path is the caller's mistake.
    assert.equal((await h.call('pubkb_ingest', {})).note, `No PDFs in the inbox.`);
    assert.match((await h.call('pubkb_ingest', { path: 'ingest/nothing.pdf' })).error, /No such file or folder/);
  } finally {
    await h.cleanup();
  }
});

test('pubkb mcp over stdio: stdout carries only JSON-RPC; logs go to stderr', async () => {
  const repo = await makeRepo({ env: '' });
  const lib = path.join(repo.root, 'library');
  await mkdir(lib);
  try {
    const child = spawn(process.execPath, [path.join(REPO, 'src', 'cli.ts'), 'mcp'], {
      env: { ...process.env, PUBKB_HOME: repo.root, PUBKB_LIBRARY_DIR: lib, OPENALEX_API_KEY: '', THEBRAIN_API_KEY: '', THEBRAIN_API_URL: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const send = (msg: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    send({ method: 'notifications/initialized' });
    send({ id: 2, method: 'tools/list' });
    send({ id: 3, method: 'tools/call', params: { name: 'pubkb_find', arguments: { query: 'anything at all' } } });
    const deadline = Date.now() + 15_000;
    while (!/"id":3/.test(stdout) && Date.now() < deadline && child.exitCode === null) await new Promise((r) => setTimeout(r, 50));
    child.stdin.end();
    await new Promise((r) => child.once('exit', r));

    const lines = stdout.split('\n').filter(Boolean);
    assert.ok(lines.length >= 3, `stdout: ${stdout}\nstderr: ${stderr}`);
    for (const line of lines) assert.equal(JSON.parse(line).jsonrpc, '2.0', line);
    const list = lines.map((l) => JSON.parse(l)).find((m) => m.id === 2);
    assert.equal(list.result.tools.length, 20);
    const found = JSON.parse(lines.map((l) => JSON.parse(l)).find((m) => m.id === 3).result.content[0].text);
    assert.deepEqual(found.matches, []);
    assert.match(stderr, /pubkb mcp: serving the library/);
  } finally {
    await repo.cleanup();
  }
});

test('two records of one work (same title, a shared author) get no Cites link: not by add, sync or fan-out', async () => {
  const h = await harness();
  try {
    const w200 = await h.thoughtOf('W200');
    const w100 = await h.thoughtOf('W100');
    // W900 lists W200 among its references, but it is W200 under another record.
    const r = await h.call('pubkb_add', { identifier: 'W900' });
    assert.equal(r.result, 'created');
    assert.equal(h.brain.linkBetween(r.thoughtId, w200), undefined);
    assert.ok(r.brain.warnings.some((x: string) => /no Cites link with W200: the same title and a shared author/.test(x)), JSON.stringify(r.brain));
    assert.equal(h.brain.linkTypeOf(w100, r.thoughtId), 'Cites', 'a work it really cites is linked as before');

    // A sync of the library work whose meta file lists the other record makes no link either.
    const meta = await readMeta(h.lib, 'W200');
    await writeMeta(h.lib, { ...meta, references: [...(meta.references ?? []), 'W900'] });
    const synced = await h.writer().syncWork('W200');
    assert.equal(h.brain.linkBetween(r.thoughtId, w200), undefined);
    assert.ok(synced.warnings.some((x) => /no Cites link with W900/.test(x)), synced.warnings.join('\n'));

    // Fan-out: the reference is flagged in the preview, and with write the link is skipped.
    const preview = await h.call('pubkb_expand_references', { work: 'W900' });
    const row = preview.works.find((x: { openalex: string }) => x.openalex === 'W200');
    assert.deepEqual([row.outcome, row.sameWork], ['in-library', true]);
    const written = await h.call('pubkb_expand_references', { work: 'W900', write: true });
    assert.equal(written.works.find((x: { openalex: string }) => x.openalex === 'W200').link, 'skipped');
    assert.equal(h.brain.linkBetween(r.thoughtId, w200), undefined);

    // So Same work links them at once.
    assert.equal((await h.call('pubkb_link_same_work', { a: 'W900', b: 'W200' })).result, 'linked');
    assert.equal(h.brain.linkTypeOf(r.thoughtId, w200), 'Same work');
  } finally {
    await h.cleanup();
  }
});

test('pubkb_ingest new: a PKB- work with its HAL ID, found by that ID, linked Same work to its conference version', { skip: noPoppler }, async () => {
  const h = await harness();
  try {
    const pdf = makePdf({ pages: [['Edges We Never Drew', 'Ada Lovelace', 'Long version', 'Abstract', 'We draw no edges, at length.', '1 Introduction', 'Body text.']] });
    await writeFile(path.join(h.paths.review, 'long.pdf'), pdf);
    await writeFile(path.join(h.paths.review, 'long.md'), '# Review: long.pdf\n');
    const before = h.openalexFetch.calls.length;

    assert.match((await h.call('pubkb_ingest', { path: 'ingest/review/long.pdf', year: 2011 })).error, /only go with new: true/);
    assert.match((await h.call('pubkb_ingest', { path: 'ingest/review/long.pdf', new: true })).error, /needs the work's year from the human \(year\)/);

    const r = await h.call('pubkb_ingest', { path: 'ingest/review/long.pdf', new: true, year: 2011, title: 'Edges We Never Drew', hal: 'hal-00637048v1', version: 'techreport' });
    const [x] = r.results;
    assert.equal(x.result, 'added', JSON.stringify(x));
    assert.match(x.key, /^PKB-/);
    assert.ok(x.thoughtId);
    assert.equal(h.openalexFetch.calls.length, before, 'no OpenAlex lookup');
    assert.deepEqual(await readdir(h.paths.review), [], 'the PDF and its note left review/');

    // The HAL ID, its URL and the key all name the work.
    for (const ref of ['hal-00637048', 'https://hal.science/hal-00637048v1', x.key]) {
      const got = await h.call('pubkb_get', { work: ref });
      assert.deepEqual([got.key, got.thoughtId], [x.key, x.thoughtId], ref);
    }
    assert.deepEqual(h.brain.tagsOf(x.thoughtId), ['2011', 'Tech report', 'Verified']);

    const same = await h.call('pubkb_link_same_work', { a: x.key, b: 'W200' });
    assert.equal(same.result, 'linked');
    assert.equal(h.brain.linkTypeOf(x.thoughtId, await h.thoughtOf('W200')), 'Same work');
  } finally {
    await h.cleanup();
  }
});

test('pubkb_ingest new with authors, then pubkb_add_authors: Person thoughts linked Authored; OpenAlex works refused', { skip: noPoppler }, async () => {
  const h = await harness();
  try {
    const pdf = makePdf({ pages: [['Edges We Never Drew', 'Ada Lovelace and Grace Hopper', 'Long version', 'Abstract', 'We draw no edges, at length.', '1 Introduction', 'Body text.']] });
    await writeFile(path.join(h.paths.review, 'long.pdf'), pdf);

    assert.match((await h.call('pubkb_ingest', { path: 'ingest/review/long.pdf', authors: ['A1'] })).error, /authors only go with new: true\. To add authors to a work already filed: pubkb_add_authors/);
    assert.match((await h.call('pubkb_ingest', { path: 'ingest/review/long.pdf', new: true, year: 2011, authors: ['Ada Lovelace'] })).error, /A name doesn't identify a person/);

    const r = await h.call('pubkb_ingest', { path: 'ingest/review/long.pdf', new: true, year: 2011, hal: 'hal-00637048', version: 'techreport', authors: ['A1'] });
    const [x] = r.results;
    assert.equal(x.result, 'added', JSON.stringify(x));
    const ada = h.brain.ofType('Person').find((t) => t.name === 'Ada Lovelace')!;
    assert.equal(h.brain.linkTypeOf(ada.id, x.thoughtId), 'Authored');

    const more = await h.call('pubkb_add_authors', { work: 'hal-00637048', authors: [`https://orcid.org/${THIRD_ORCID}`, 'A1'] });
    assert.equal(more.result, 'added', JSON.stringify(more));
    assert.equal(more.thoughtId, x.thoughtId);
    assert.deepEqual(more.added.map((a: { name: string; position: number }) => [a.position, a.name]), [[2, 'Grace Hopper']]);
    const grace = h.brain.ofType('Person').find((t) => t.name === '(Grace) Hopper')!;
    assert.equal(h.brain.linkTypeOf(grace.id, x.thoughtId), 'Authored');
    assert.equal((await h.call('pubkb_add_authors', { work: x.key, authors: ['A3'] })).result, 'unchanged');

    assert.match((await h.call('pubkb_add_authors', { work: 'W200', authors: ['A3'] })).error, /its authors come from OpenAlex/);
    assert.match((await h.call('pubkb_add_authors', { work: x.key, authors: 'A3' })).error, /authors must be a list of strings/);
  } finally {
    await h.cleanup();
  }
});

test('pubkb_author_candidates: OpenAlex candidates for an unidentified author, with evidence; decides nothing, writes nothing', async () => {
  const h = await harness();
  try {
    const metaBefore = JSON.stringify([await readMeta(h.lib, 'W100'), await readMeta(h.lib, 'W200')]);
    const thoughtsBefore = h.brain.thoughts.size;

    // W950 is in neither the library nor the brain: its OpenAlex record names the authors. Author 2 has no ID.
    const r = await h.call('pubkb_author_candidates', { work: 'W950' });
    assert.equal(r.work.openalex, 'W950');
    assert.deepEqual(r.work.authors.map((a: any) => [a.position, a.openalex ?? null]), [[1, 'A1'], [2, null]]);
    assert.deepEqual(r.searched, { name: 'X. Leroy', position: 2 });
    assert.equal(r.count, 2);
    assert.match(r.note, /Candidates only/);
    const [a20, a21] = r.candidates;
    assert.equal(a20.openalex, 'A20');
    assert.equal(a20.orcid, LEROY_ORCID);
    assert.equal(a20.worksCount, 310);
    assert.deepEqual(a20.institutions, [{ openalex: 'I1', name: 'Collège de France', ror: '04ex24z53', country: 'FR' }]);
    assert.deepEqual(a20.alternativeNames, ['X. Leroy']);
    assert.deepEqual(a20.topWorks.map((w: any) => w.openalex), ['W960', 'W962']);
    // Shared co-authors: A20 has written with Ada (A1), the work's identified author; A21 hasn't.
    assert.deepEqual(a20.sharedCoauthors, [{ openalex: 'A1', name: 'Ada Lovelace', works: 1, examples: [{ openalex: 'W962', title: 'Strong Reduction, Revisited', year: 2004 }] }]);
    assert.deepEqual(a21.sharedCoauthors, []);
    assert.equal(a21.orcid, undefined);
    // No Person carries either one yet, and no library work lists them.
    assert.deepEqual(a20.persons, []);
    assert.deepEqual(a21.persons, []);
    assert.deepEqual(a20.library, []);
    // One search ($0.001), two top-works filters and one shared filter ($0.0001 each). Reads only.
    assert.equal(r.usage.openalex.spentUsd, 0.0013);
    assert.equal(r.usage.thebrain.writes, 0);
    const searches = h.openalexFetch.calls.filter((c) => new URL(c.url).pathname === '/authors');
    assert.equal(searches.length, 1);
    assert.equal(new URL(searches[0]!.url).searchParams.get('search'), 'x leroy');

    // Again: all from the cache.
    const again = await h.call('pubkb_author_candidates', { work: 'W950' });
    assert.equal(again.usage.openalex.apiCalls, 0);
    assert.equal(again.usage.openalex.spentUsd, 0);
    assert.deepEqual(again.candidates, r.candidates);
    // The search cached each author: a later lookup by A-id (pubkb_add_authors, say) is free.
    const calls = h.openalexFetch.calls.length;
    assert.equal((await new OpenAlexClient({ apiKey: 'k', cacheDir: h.paths.openalexCache, fetch: h.openalexFetch }).getAuthor(LEROY_ORCID))?.id, 'https://openalex.org/A20');
    assert.equal(h.openalexFetch.calls.length, calls);

    // A Person already in the brain is reported, by author ID and ORCID; so are the library works listing it.
    const ada = await h.call('pubkb_author_candidates', { name: 'Ada Lovelace', topWorks: 0 });
    assert.equal(ada.work, undefined);
    const person = h.brain.ofType('Person').find((p) => p.name === 'Ada Lovelace')!;
    assert.deepEqual(ada.candidates[0].persons, [{ thoughtId: person.id, name: 'Ada Lovelace', by: ['openalex', 'orcid'] }]);
    assert.deepEqual(ada.candidates[0].library.sort(), ['W100', 'W200']);
    assert.equal(ada.candidates[0].topWorks, undefined);
    assert.equal(ada.usage.openalex.spentUsd, 0.001);
    // With the work, a candidate the work already lists says where.
    assert.equal((await h.call('pubkb_author_candidates', { work: 'W950', position: 1, name: 'Ada Lovelace', topWorks: 0 })).candidates[0].onWork, 1);

    // A library work's authors come from its meta file when OpenAlex has no record. Author 2 is identified: a warning.
    const turing = await h.call('pubkb_author_candidates', { work: 'W100', position: 2 });
    assert.equal(turing.work.key, 'W100');
    assert.deepEqual(turing.searched, { name: 'Alan Turing', position: 2 });
    assert.match(turing.warnings[0], /already names author 2 of the work: A2/);
    assert.deepEqual(turing.candidates, []);
    assert.match(turing.note, /no author named like/);

    // Calls that can't be answered.
    assert.match((await h.call('pubkb_author_candidates', {})).error, /Give a work .* or a name/);
    assert.match((await h.call('pubkb_author_candidates', { name: 'X', position: 2 })).error, /position goes with work/);
    assert.match((await h.call('pubkb_author_candidates', { work: 'W100' })).error, /Every author of W100 has an OpenAlex author ID/);
    assert.match((await h.call('pubkb_author_candidates', { work: 'W100', position: 3 })).error, /W100 has 2 authors: 1\. Ada Lovelace \(A1\); 2\. Alan Turing \(A2\)\. position must be from 1 to 2/);
    assert.match((await h.call('pubkb_author_candidates', { work: 'W951' })).error, /2 authors without an OpenAlex author ID: 1\. X\. Leroy; 2\. G\. Unknown\. Give position/);
    assert.match((await h.call('pubkb_author_candidates', { work: 'W999', name: 'X' })).error, /OpenAlex doesn't know it either/);
    assert.match((await h.call('pubkb_author_candidates', { name: 'X', limit: 26 })).error, /limit must be at most 25/);

    // Nothing was written.
    assert.equal(JSON.stringify([await readMeta(h.lib, 'W100'), await readMeta(h.lib, 'W200')]), metaBefore);
    assert.equal(h.brain.thoughts.size, thoughtsBefore);
  } finally {
    await h.cleanup();
  }
});
