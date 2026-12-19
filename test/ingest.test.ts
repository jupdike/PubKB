// End-to-end ingest runs on synthetic PDFs, through the real pdftotext and
// pdfinfo, with every API answered by a fake fetch. No real paper, no network.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ArxivClient } from '../src/core/arxiv.ts';
import { buildMeta, type IngestContext, type IngestOptions, type IngestResult, ingest } from '../src/core/ingest.ts';
import { setAbstract, TRANSCRIBED_SHARE } from '../src/core/abstract.ts';
import { markGarbled } from '../src/core/garbled.ts';
import { addAuthors } from '../src/core/authors.ts';
import type { FetchFn } from '../src/core/http.ts';
import { fileAsReprint } from '../src/core/reprint.ts';
import { ensureLibraryDirs, libraryPaths } from '../src/core/library.ts';
import { AliasIndex, readMeta, writeMeta } from '../src/core/meta.ts';
import { OpenAlexClient, type Work } from '../src/core/openalex.ts';
import { popplerVersion } from '../src/core/pdftotext.ts';
import { makePdf } from '../src/core/synthetic-pdf.ts';
import { BrainWriter, pubkbBlockOf } from '../src/core/brain.ts';
import { FakeBrain } from './fake-brain.ts';
import { atomEntry, atomFeed, BRAIN_ID, fakeFetch, json, scramble } from './helpers.ts';

const skip = (await popplerVersion()) ? false : 'pdftotext is not installed';

// ---- Fixtures --------------------------------------------------------------

const TITLE = 'A Synthetic Study of Imaginary Graphs';
const ARXIV_SOURCE = { id: 'https://openalex.org/S4306400194', display_name: 'arXiv (Cornell University)', type: 'repository', is_preprint_repository: true };
const JOURNAL = { id: 'https://openalex.org/S1001', display_name: 'Journal of Synthetic Results', type: 'journal' };
const authorships: Work['authorships'] = [
  {
    author: { id: 'https://openalex.org/A1', display_name: 'Ada Lovelace', orcid: 'https://orcid.org/0000-0002-1825-0097' },
    institutions: [{ id: 'https://openalex.org/I1', display_name: 'Analytical Engine Lab' }],
  },
  { author: { id: 'https://openalex.org/A2', display_name: 'Alan Turing', orcid: null }, institutions: [] },
];
/** People OpenAlex knows (its /authors endpoint): authors a PKB- work can be given by ID or ORCID. */
const ADA_ORCID = '0000-0002-1825-0097';
const GRACE_ORCID = '0000-0002-1694-233X';
const AUTHORS = [
  { id: 'https://openalex.org/A1', display_name: 'Ada Lovelace', orcid: `https://orcid.org/${ADA_ORCID}` },
  { id: 'https://openalex.org/A2', display_name: 'Alan Turing', orcid: null },
  { id: 'https://openalex.org/A7', display_name: 'Grace Hopper', orcid: `https://orcid.org/${GRACE_ORCID}` },
];
const arxivLocation = (id: string) => ({ source: ARXIV_SOURCE, landing_page_url: `https://arxiv.org/abs/${id}`, is_published: false, version: 'submittedVersion' as const });

/** Only a preprint: OpenAlex knows no published version. */
const PREPRINT: Work = {
  id: 'https://openalex.org/W100',
  doi: 'https://doi.org/10.48550/arxiv.2101.00001',
  title: TITLE,
  publication_year: 2021,
  publication_date: '2021-01-04',
  type: 'preprint',
  authorships,
  primary_location: arxivLocation('2101.00001'),
  locations: [arxivLocation('2101.00001')],
  referenced_works: ['https://openalex.org/W9', 'https://openalex.org/W8'],
};

/** A preprint merged into its published record: arXiv is one of its locations. */
const MERGED: Work = {
  id: 'https://openalex.org/W300',
  doi: 'https://doi.org/10.5555/jsr.2022.7',
  title: 'Counting Nothing Carefully in Synthetic Graphs',
  publication_year: 2022,
  publication_date: '2022-05-10',
  type: 'article',
  authorships,
  primary_location: { source: JOURNAL, is_published: true, version: 'publishedVersion', doi: 'https://doi.org/10.5555/jsr.2022.7' },
  locations: [
    { source: JOURNAL, is_published: true, version: 'publishedVersion', doi: 'https://doi.org/10.5555/jsr.2022.7' },
    arxivLocation('2103.00003'),
  ],
  referenced_works: ['https://openalex.org/W100'],
};

/** Published only, no arXiv: the abstract comes from the PDF. */
const JOURNAL_ONLY: Work = {
  id: 'https://openalex.org/W200',
  doi: 'https://doi.org/10.5555/jsr.2021.42',
  title: 'Edges We Never Drew',
  publication_year: 2021,
  publication_date: '2021-09-01',
  type: 'article',
  authorships,
  primary_location: { source: JOURNAL, is_published: true, version: 'publishedVersion' },
  locations: [{ source: JOURNAL, is_published: true, version: 'publishedVersion' }],
  referenced_works: [],
};

/** Found by title search only. */
const BY_TITLE: Work = {
  id: 'https://openalex.org/W400',
  title: 'Pebbles on an Infinite Beach of Numbers',
  publication_year: 2019,
  type: 'article',
  authorships,
  primary_location: { source: JOURNAL, is_published: true },
};

/** A 1974 journal article, and its reprint as an anthology chapter (two OpenAlex records). */
const REPRINT_TITLE = 'Drawing Imaginary Graphs as a Craft';
const ANTHOLOGY = { id: 'https://openalex.org/S2002', display_name: 'Imaginary Anthology', type: 'ebook platform' };
const ORIGINAL: Work = {
  id: 'https://openalex.org/W700',
  doi: 'https://doi.org/10.5555/jsr.1974.3',
  title: REPRINT_TITLE,
  publication_year: 1974,
  publication_date: '1974-12-01',
  type: 'article',
  authorships,
  primary_location: { source: JOURNAL, is_published: true, version: 'publishedVersion' },
  locations: [{ source: JOURNAL, is_published: true, version: 'publishedVersion' }],
  referenced_works: ['https://openalex.org/W9'],
};
const REPRINT: Work = {
  id: 'https://openalex.org/W701',
  doi: 'https://doi.org/10.5555/anth.7',
  title: REPRINT_TITLE,
  publication_year: 2007,
  publication_date: '2007-01-01',
  type: 'book-chapter',
  authorships,
  primary_location: { source: ANTHOLOGY, is_published: true, version: 'publishedVersion' },
  locations: [{ source: ANTHOLOGY, is_published: true, version: 'publishedVersion' }],
  referenced_works: ['https://openalex.org/W9'],
};
/** A scanned reprint's page 1, as OCR gives it: no identifiers, the title letter-spaced. */
const reprintPdf = () =>
  makePdf({ pages: [['Drawing Imaginary G r a p h s', 'as a Craft', 'A D A L O V E L A C E', ...body(6)], ['33', ...body(4)]] });

const body = (lines: number) => Array.from({ length: lines }, (_, i) => `Body line ${i + 1}: graphs are everywhere except in this test.`);

function arxivPdf(id: string, title: string, version = 2): Buffer {
  return makePdf({
    pages: [
      [
        `arXiv:${id}v${version} [cs.LG] 3 Feb 2021`,
        title,
        'Ada Lovelace and Alan Turing',
        'Abstract',
        'We study imaginary graphs that exist only in test suites.',
        '1 Introduction',
        ...body(5),
      ],
      ['References', '[1] B. Other. A cited work. doi:10.9999/cited.1 arXiv:1801.00002'],
    ],
  });
}

function journalPdf(doi: string, title: string, extra: string[] = []): Buffer {
  return makePdf({
    pages: [
      [
        'Journal of Synthetic Results 12 (2021) 1-20',
        `doi:${doi}`,
        title,
        'Ada Lovelace and Alan Turing',
        'Abstract. We draw no edges and count them carefully, then we count them again',
        'to be sure, and the count is still zero.',
        'Keywords: graphs, nothing',
        '1 Introduction',
        ...extra,
        ...body(5),
      ],
      ['References', '[1] doi:10.9999/cited.2'],
    ],
  });
}

// ---- Harness ----------------------------------------------------------------

interface Harness {
  root: string;
  lib: string;
  paths: ReturnType<typeof libraryPaths>;
  ctx: IngestContext;
  openalexCalls: { url: string }[];
  arxivCalls: { url: string }[];
  /** Puts a PDF in the inbox. */
  drop: (name: string, pdf: Buffer) => Promise<string>;
  run: (target?: string, opts?: IngestOptions) => Promise<IngestResult[]>;
  cleanup: () => Promise<void>;
}

async function harness(searchResults: (filter: string) => Work[] = () => []): Promise<Harness> {
  const root = await mkdtemp(path.join(tmpdir(), 'pubkb-ingest-'));
  const lib = path.join(root, 'library');
  await mkdir(lib);
  await ensureLibraryDirs(lib);
  const paths = libraryPaths(lib);

  const works = [PREPRINT, MERGED, JOURNAL_ONLY, BY_TITLE, ORIGINAL, REPRINT];
  const openalexFetch = fakeFetch((url) => {
    const p = decodeURIComponent(url.pathname);
    if (p === '/works') return json(200, { meta: { count: 0 }, results: searchResults(url.searchParams.get('filter') ?? '') });
    const author = /^\/authors\/(?:orcid:(.+)|(A\d+))$/.exec(p);
    if (author) {
      const a = AUTHORS.find((x) => (author[1] ? x.orcid === `https://orcid.org/${author[1]}` : x.id.endsWith(`/${author[2]}`)));
      return a ? json(200, a) : json(404, { error: 'not found' });
    }
    const arxiv = /^\/works\/arxiv:(.+)$/.exec(p)?.[1];
    const doi = /^\/works\/doi:(.+)$/.exec(p)?.[1];
    const w = /^\/works\/(W\d+)$/.exec(p)?.[1];
    const found = works.find(
      (x) =>
        (arxiv && x.locations?.some((l) => l.landing_page_url === `https://arxiv.org/abs/${arxiv}`)) ||
        (doi && x.doi?.toLowerCase() === `https://doi.org/${doi}`) ||
        (w && x.id.endsWith(`/${w}`)),
    );
    return found ? json(200, found) : json(404, { error: 'not found' });
  });
  const arxivFetch = fakeFetch((url) => {
    const id = url.searchParams.get('id_list')!;
    const titles: Record<string, string> = { '2101.00001': TITLE, '2103.00003': MERGED.title! };
    const feed = titles[id] ? atomFeed(atomEntry(id, { title: titles[id] })) : atomFeed();
    return new Response(feed, { status: 200 });
  });

  let t = 0;
  const ctx: IngestContext = {
    libraryDir: lib,
    publicAbstracts: 'arxiv-cc0',
    textExtraction: 'pdftotext -layout',
    openalex: new OpenAlexClient({ apiKey: 'test-key', cacheDir: paths.openalexCache, fetch: openalexFetch, sleep: async () => {} }),
    arxiv: new ArxivClient({ cacheDir: paths.arxivCache, fetch: arxivFetch, now: () => t, sleep: async (ms) => void (t += ms) }),
    now: () => new Date('2026-12-14T12:00:00Z'),
  };
  return {
    root,
    lib,
    paths,
    ctx,
    openalexCalls: openalexFetch.calls,
    arxivCalls: arxivFetch.calls,
    drop: async (name, pdf) => {
      const file = path.join(paths.ingest, name);
      await writeFile(file, pdf);
      return file;
    },
    run: (target, opts) => ingest(target, ctx, opts),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

/** The member of IngestResult whose `result` can be T ('added' and 'replaced' share one). */
type ResultOf<T, R = IngestResult> = R extends { result: infer K } ? (T extends K ? R : never) : never;

function one<T extends IngestResult['result']>(results: IngestResult[], kind: T): ResultOf<T> {
  assert.equal(results.length, 1, JSON.stringify(results));
  const [r] = results;
  assert.equal(r!.result, kind, JSON.stringify(r));
  return r as ResultOf<T>;
}

// ---- Tests ------------------------------------------------------------------

test('an arXiv preprint: identified by its stamp, filed under its W-id, abstract from arXiv', { skip }, async () => {
  const h = await harness();
  try {
    const pdf = arxivPdf('2101.00001', TITLE);
    await h.drop('my download.pdf', pdf);
    const r = one(await h.run(), 'added');
    assert.equal(r.key, 'W100');
    assert.equal(r.version, 'preprint');
    assert.equal(r.versionFrom, 'arXiv stamp on page 1 (arXiv:2101.00001v2)');
    assert.equal(r.identifiedBy, 'arXiv stamp on page 1 (arXiv:2101.00001)');
    assert.equal(r.abstract, 'arxiv');
    assert.equal(r.sourceRemoved, true);

    // Files: PDF moved, text and abstract written, inbox empty.
    assert.deepEqual(await readFile(h.paths.pdf('W100')), pdf);
    assert.match(await readFile(h.paths.text('W100'), 'utf8'), /graphs are everywhere/);
    assert.equal(await readFile(h.paths.abstract('W100'), 'utf8'), 'We study imaginary graphs & their absent edges.\n');
    assert.deepEqual((await readdir(h.paths.ingest)).filter((n) => n !== 'review'), []);
    assert.deepEqual(await readdir(h.paths.review), []);
    assert.ok(existsSync(path.join(h.paths.arxivCache, '2101.00001.json')));

    const meta = await readMeta(h.lib, 'W100');
    assert.deepEqual(meta.ids, { openalex: 'W100', doi: '10.48550/arxiv.2101.00001', arxiv: '2101.00001' });
    assert.equal(meta.status, 'verified');
    assert.equal(meta.title, TITLE);
    assert.equal(meta.year, 2021);
    assert.deepEqual(meta.years, { arxiv: 2021 });
    assert.deepEqual(meta.authors, [
      // Surnames are guessed: these tests give ingest no ORCID client (test/surnames.test.ts has one).
      { position: 1, name: 'Ada Lovelace', openalex: 'A1', orcid: '0000-0002-1825-0097', institutions: ['I1'], surname: 'Lovelace', surnameFrom: 'guess' },
      { position: 2, name: 'Alan Turing', openalex: 'A2', surname: 'Turing', surnameFrom: 'guess' },
    ]);
    assert.equal(meta.venue, undefined, 'arXiv is a repository, not a venue');
    assert.deepEqual(meta.references, ['W9', 'W8']);
    assert.equal(meta.pdf?.file, 'pdf/W100.pdf');
    assert.equal(meta.pdf?.source, 'file:my download.pdf');
    assert.equal(meta.pdf?.addedAt, '2026-12-14T12:00:00.000Z');
    assert.equal(meta.pdf?.pages, 2);
    assert.match(meta.pdf?.sha256 ?? '', /^[0-9a-f]{64}$/);
    assert.equal(meta.text?.status, 'ok');
    assert.equal(meta.text?.tool, 'pdftotext -layout');
    assert.deepEqual(meta.abstract, { file: 'abstract/W100.md', source: 'arxiv', public: true });
    // Hard rule 1 in spirit: meta holds no text or abstract.
    assert.doesNotMatch(JSON.stringify(meta), /imaginary graphs &|graphs are everywhere/);

    // The reference list's DOI and arXiv ID were never looked up.
    assert.ok(!h.openalexCalls.some((c) => /cited|1801\.00002/.test(decodeURIComponent(c.url))));

    // The same bytes again: exists, nothing changes, the file stays in the inbox.
    const again = await h.drop('copy of it.pdf', pdf);
    const callsBefore = h.openalexCalls.length;
    const e = one(await h.run(), 'exists');
    assert.equal(e.key, 'W100');
    assert.ok(existsSync(again));
    assert.equal(h.openalexCalls.length, callsBefore);
  } finally {
    await h.cleanup();
  }
});

test("a translation: arXiv's dated margin stamp identifies it though neither title is on page 1", { skip }, async () => {
  const h = await harness();
  try {
    // The page's title is in another language: the record's title (OpenAlex's and arXiv's) isn't on it.
    await h.drop('perevod.pdf', arxivPdf('2101.00001', 'Sinteticheskoe issledovanie voobrazhaemykh grafov'));
    const r = one(await h.run(), 'added');
    assert.equal(r.key, 'W100');
    assert.equal(r.identifiedBy, 'arXiv stamp on page 1 (arXiv:2101.00001)');
    assert.deepEqual((await readMeta(h.lib, 'W100')).discrepancies, [
      "Neither OpenAlex's title nor arXiv's is on page 1; arXiv's dated margin stamp identifies it.",
    ]);

    // An undated, stamp-like reference on page 1 isn't arXiv's stamp: the title still has to match.
    await h.drop(
      'cites-it.pdf',
      makePdf({
        pages: [
          ['A Short Note Citing Graphs', 'A. Nonymous', 'We build on Lovelace and Turing, arXiv:2101.00001 [cs.LG].', ...body(4)],
        ],
      }),
    );
    const v = one(await h.run(), 'review');
    assert.match(v.candidates.map((c) => c.note).join('\n'), /arXiv:2101\.00001 \(arXiv stamp on page 1\): its title isn't on page 1/);
  } finally {
    await h.cleanup();
  }
});

test('a journal PDF: the DOI on page 1 identifies it; venue set, abstract clipped from the PDF', { skip }, async () => {
  const h = await harness();
  try {
    await h.drop('edges.pdf', journalPdf('10.5555/jsr.2021.42', 'Edges We Never Drew'));
    const r = one(await h.run(), 'added');
    assert.equal(r.key, 'W200');
    assert.equal(r.version, 'published');
    assert.equal(r.versionFrom, 'the published DOI 10.5555/jsr.2021.42 is printed on page 1');
    assert.equal(r.abstract, 'pdf');
    assert.equal(
      await readFile(h.paths.abstract('W200'), 'utf8'),
      'We draw no edges and count them carefully, then we count them again to be sure, and the count is still zero.\n',
    );
    const meta = await readMeta(h.lib, 'W200');
    assert.deepEqual(meta.venue, { openalex: 'S1001', name: 'Journal of Synthetic Results', type: 'journal' });
    assert.deepEqual(meta.abstract, { file: 'abstract/W200.md', source: 'pdf', public: false });
    assert.deepEqual(meta.years, { published: 2021 });
    assert.equal(h.arxivCalls.length, 0, 'no arXiv ID, no arXiv call');
  } finally {
    await h.cleanup();
  }
});

test('a published version replaces a preprint of the same work; another preprint goes to review', { skip }, async () => {
  const h = await harness();
  try {
    // The preprint first: arXiv's record is merged into the published work, so the key is W300.
    const preprint = arxivPdf('2103.00003', MERGED.title!);
    await h.drop('preprint.pdf', preprint);
    const first = one(await h.run(), 'added');
    assert.equal(first.key, 'W300');
    assert.equal(first.version, 'preprint');
    const before = await readMeta(h.lib, 'W300');
    assert.equal(before.year, 2021, 'the earliest date: arXiv v1');
    assert.deepEqual(before.years, { arxiv: 2021, published: 2022 });
    assert.deepEqual(before.discrepancies, ['arXiv v1 2021-01-04; published 2022-05-10 (Journal of Synthetic Results)']);
    assert.equal(before.ids?.arxiv, '2103.00003');

    // Then the published PDF.
    await h.drop('published.pdf', journalPdf('10.5555/jsr.2022.7', MERGED.title!));
    const r = one(await h.run(), 'replaced');
    assert.equal(r.key, 'W300');
    assert.equal(r.version, 'published');
    assert.equal(r.previous?.version, 'preprint');
    assert.match(r.previous?.keptAs ?? '', /^ingest\/review\/W300-preprint-[0-9a-f]{8}\.pdf$/);
    assert.deepEqual(await readFile(path.join(h.lib, r.previous!.keptAs)), preprint);
    assert.ok(existsSync(path.join(h.lib, r.previous!.keptAs.replace(/\.pdf$/, '.md'))));
    const after = await readMeta(h.lib, 'W300');
    assert.equal(after.version, 'published');
    assert.notEqual(after.pdf?.sha256, before.pdf?.sha256);
    assert.equal(after.pdf?.source, 'file:published.pdf');
    assert.equal(after.abstract?.source, 'arxiv', 'the work has an arXiv ID, so arXiv still gives the abstract');

    // Another arXiv revision: not an upgrade, so review, and nothing in data/ changes.
    await h.drop('v3.pdf', arxivPdf('2103.00003', MERGED.title!, 3));
    const rev = one(await h.run(), 'review');
    assert.equal(rev.key, 'W300');
    assert.match(rev.reason, /already has a PDF of this work \(W300, published\)/);
    assert.equal(rev.movedTo, 'ingest/review/v3.pdf');
    assert.equal((await readMeta(h.lib, 'W300')).pdf?.sha256, after.pdf?.sha256);
  } finally {
    await h.cleanup();
  }
});

test('a published version replaces a PDF of unknown version (an extended abstract found by title)', { skip }, async () => {
  const h = await harness((filter) => (filter.includes('type:!preprint') ? [] : [JOURNAL_ONLY]));
  try {
    const short = makePdf({ pages: [['Edges We Never Drew', 'Ada Lovelace and Alan Turing', 'Abstract', 'An extended abstract.', '1 Introduction', ...body(4)]] });
    await h.drop('extended-abstract.pdf', short);
    const first = one(await h.run(), 'added');
    assert.equal(first.key, 'W200');
    assert.equal(first.version, undefined);

    await h.drop('published.pdf', journalPdf('10.5555/jsr.2021.42', 'Edges We Never Drew'));
    const r = one(await h.run(), 'replaced');
    assert.equal(r.key, 'W200');
    assert.equal(r.version, 'published');
    assert.equal(r.previous?.version, undefined);
    assert.match(r.previous?.keptAs ?? '', /^ingest\/review\/W200-previous-[0-9a-f]{8}\.pdf$/);
    assert.deepEqual(await readFile(path.join(h.lib, r.previous!.keptAs)), short);
    const note = await readFile(path.join(h.lib, r.previous!.keptAs.replace(/\.pdf$/, '.md')), 'utf8');
    assert.match(note, /^# Replaced: W200 \(version unknown\)/);
    const after = await readMeta(h.lib, 'W200');
    assert.equal(after.version, 'published');
    assert.equal(after.pdf?.source, 'file:published.pdf');
  } finally {
    await h.cleanup();
  }
});

test('no identifier: one clear title-search match is accepted', { skip }, async () => {
  const h = await harness((filter) => (filter.includes('type:!preprint') ? [] : [JOURNAL_ONLY, BY_TITLE]));
  try {
    await h.drop(
      'pebbles.pdf',
      makePdf({ pages: [['Pebbles on an Infinite Beach of Numbers', 'Ada Lovelace', 'Abstract', 'Pebbles, counted.', '1 Introduction', ...body(4)]] }),
    );
    const r = one(await h.run(), 'added');
    assert.equal(r.key, 'W400');
    assert.equal(r.identifiedBy, 'title search ("Pebbles on an Infinite Beach of Numbers")');
    assert.equal(r.version, undefined);
    assert.match(r.versionFrom, /^not determined/);
    const meta = await readMeta(h.lib, 'W400');
    assert.equal(meta.version, undefined);
    assert.deepEqual(meta.discrepancies, ['Identified by title alone: no identifier on pages 1–2 matched.']);
  } finally {
    await h.cleanup();
  }
});

test("uncertain: no identifier and no title match goes to review with a note; --id then ingests it", { skip }, async () => {
  const h = await harness((filter) => (filter.includes('type:!preprint') ? [] : [JOURNAL_ONLY]));
  try {
    await h.drop(
      'mystery.pdf',
      makePdf({
        pages: [
          ['An Unindexed Note on Pebbles and Beaches', 'A. Nonymous', '1 Introduction', ...body(4)],
          ['References', '[1] doi:10.5555/jsr.2021.42'],
        ],
      }),
    );
    const r = one(await h.run(), 'review');
    assert.equal(r.movedTo, 'ingest/review/mystery.pdf');
    assert.equal(r.note, 'ingest/review/mystery.md');
    assert.match(r.reason, /no title search result/);
    assert.deepEqual(r.candidates.map((c) => c.key), ['W200']);
    const note = await readFile(path.join(h.lib, r.note), 'utf8');
    assert.match(note, /W200, "Edges We Never Drew", 2021, doi:10\.5555\/jsr\.2021\.42: title search: title isn't on page 1/);
    assert.match(note, /pubkb ingest "ingest\/review\/mystery\.pdf" --id/);
    assert.doesNotMatch(note, new RegExp(h.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'no local paths in the note');
    assert.deepEqual(await readdir(h.paths.metaDir), []);
    assert.deepEqual(await readdir(path.join(h.lib, 'data', 'pdf')), []);
    assert.ok(!h.openalexCalls.some((c) => c.url.includes('doi:10.5555')), 'the reference DOI was not looked up');

    // The human chooses; the PDF and its note leave review/.
    const added = one(await h.run(path.join(h.lib, r.movedTo), { id: 'W400' }), 'added');
    assert.equal(added.key, 'W400');
    assert.equal(added.identifiedBy, '--id W400 (chosen by the human)');
    assert.deepEqual(await readdir(h.paths.review), []);
    assert.deepEqual((await readMeta(h.lib, 'W400')).discrepancies, ["The title isn't on page 1; the human chose W400."]);
  } finally {
    await h.cleanup();
  }
});

test('a DOI whose title is not on page 1 does not count', { skip }, async () => {
  const h = await harness();
  try {
    // Page 1 prints another paper's DOI (a "see also" line), not its own.
    await h.drop('other.pdf', journalPdf('10.5555/jsr.2021.42', 'Some Other Title Entirely Here'));
    const r = one(await h.run(), 'review');
    assert.match(r.candidates[0]!.note, /doi:10\.5555\/jsr\.2021\.42 \(DOI on page 1\): its title isn't on page 1/);
  } finally {
    await h.cleanup();
  }
});

test('a PDF with no text layer goes to review; with --id it is added with text unavailable', { skip }, async () => {
  const h = await harness();
  try {
    await h.drop('scan.pdf', makePdf({ pages: [['.'], ['.']] }));
    const r = one(await h.run(), 'review');
    assert.match(r.reason, /no usable text layer/);

    const added = one(await h.run(path.join(h.lib, r.movedTo), { id: '10.5555/jsr.2021.42' }), 'added');
    assert.equal(added.text, 'unavailable');
    const meta = await readMeta(h.lib, 'W200');
    assert.deepEqual(meta.text, { status: 'unavailable', tool: 'pdftotext -layout', poppler: meta.text?.poppler });
    assert.equal(existsSync(h.paths.text('W200')), false);
    assert.equal(meta.abstract, undefined);
  } finally {
    await h.cleanup();
  }
});

test('a PDF whose fonts don\'t decode goes to review; with --id it is added with text unavailable', { skip }, async () => {
  const h = await harness();
  try {
    const body = 'A standard method for securing untrusted code is code rewriting, whereby operations are checked.';
    await h.drop('dvips.pdf', makePdf({ pages: [Array(12).fill(scramble(body)), Array(12).fill(scramble(body))] }));
    const r = one(await h.run(), 'review');
    assert.match(r.reason, /no usable text layer/);

    const added = one(await h.run(path.join(h.lib, r.movedTo), { id: '10.5555/jsr.2021.42' }), 'added');
    assert.equal(added.text, 'unavailable');
    const meta = await readMeta(h.lib, 'W200');
    assert.equal(meta.text?.status, 'unavailable');
    assert.equal(existsSync(h.paths.text('W200')), false);
    assert.deepEqual(meta.discrepancies ?? [], []);
  } finally {
    await h.cleanup();
  }
});

test('a PDF outside the inbox is copied and left where it was', { skip }, async () => {
  const h = await harness();
  try {
    const outside = path.join(h.root, 'Downloads', 'paper.pdf');
    await mkdir(path.dirname(outside));
    await writeFile(outside, arxivPdf('2101.00001', TITLE));
    const r = one(await h.run(outside), 'added');
    assert.equal(r.sourceRemoved, false);
    assert.ok(existsSync(outside));
    assert.ok(existsSync(h.paths.pdf('W100')));
  } finally {
    await h.cleanup();
  }
});

test('a leftover PDF from a crashed run is reused; different bytes are refused', { skip }, async () => {
  const h = await harness();
  try {
    const pdf = arxivPdf('2101.00001', TITLE);
    // A crash after the PDF was placed but before its meta file was written.
    await copyFile(await h.drop('a.pdf', pdf), h.paths.pdf('W100'));
    one(await h.run(), 'added');

    // A stray file under the key with no meta: never overwritten.
    const h2 = await harness();
    try {
      await writeFile(h2.paths.pdf('W100'), 'not this paper');
      await h2.drop('a.pdf', pdf);
      const e = one(await h2.run(), 'error');
      assert.match(e.message, /already exists with different content/);
      assert.equal(await readFile(h2.paths.pdf('W100'), 'utf8'), 'not this paper');
      assert.deepEqual(await readdir(h2.paths.metaDir), []);
    } finally {
      await h2.cleanup();
    }
  } finally {
    await h.cleanup();
  }
});

test('a file that is not a PDF is an error, and other inbox files are still ingested', { skip }, async () => {
  const h = await harness();
  try {
    await h.drop('notes.pdf', Buffer.from('just text'));
    await h.drop('real.pdf', arxivPdf('2101.00001', TITLE));
    await writeFile(path.join(h.paths.ingest, 'readme.txt'), 'ignored');
    const results = await h.run();
    assert.deepEqual(results.map((r) => r.result), ['error', 'added']);
  } finally {
    await h.cleanup();
  }
});

test('buildMeta: venue from the DOI location; a YYYY-01-01 date is a year, not a discrepancy', () => {
  // Shaped like a LIPIcs record: the primary location is a repository, and the
  // proceedings location (the work's own DOI) isn't marked published.
  const PROCEEDINGS = { id: 'https://openalex.org/S2002', display_name: 'Proceedings of Synthetic Things', type: 'journal' };
  const work: Work = {
    ...MERGED,
    publication_date: '2022-01-01',
    primary_location: { source: { id: 'https://openalex.org/S3003', display_name: 'A Repository', type: 'repository' }, is_published: true },
    locations: [
      { source: { id: 'https://openalex.org/S3003', display_name: 'A Repository', type: 'repository' }, is_published: true },
      arxivLocation('2103.00003'),
      { source: PROCEEDINGS, is_published: false, doi: MERGED.doi },
    ],
  };
  const base = {
    key: 'W300', aliases: [], keyWork: work, arxivId: '2103.00003', versionFrom: 'x', identifiedBy: 'x', notes: [],
    pdf: { sha256: '0'.repeat(64), source: 'file:x.pdf', addedAt: '2026-01-01T00:00:00Z' },
    text: 'ok' as const, textTool: 'pdftotext -layout',
  };
  const arxivEntry = { id: '2103.00003', version: 1, title: work.title!, summary: '', published: '2022-03-04T00:00:00Z', updated: '', authors: [] };
  const meta = buildMeta({ ...base, arxivEntry });
  assert.deepEqual(meta.venue, { openalex: 'S2002', name: 'Proceedings of Synthetic Things', type: 'journal' });
  assert.deepEqual(meta.discrepancies, []);
  // A real gap in years is still reported.
  const later = buildMeta({ ...base, arxivEntry: { ...arxivEntry, published: '2021-03-04T00:00:00Z' } });
  assert.deepEqual(later.discrepancies, ['arXiv v1 2021-03-04; published 2022-01-01 (Proceedings of Synthetic Things)']);
});

test('with a brain: ingest writes the thought; a replacement swaps the Version tag; a brain failure loses nothing', { skip }, async () => {
  const h = await harness();
  try {
    const brain = new FakeBrain();
    h.ctx.brain = new BrainWriter({ client: brain.client, brainId: BRAIN_ID, libraryDir: h.lib, config: { port: 8780, publicAbstracts: 'arxiv-cc0' } });

    await h.drop('preprint.pdf', arxivPdf('2103.00003', MERGED.title!));
    const first = one(await h.run(), 'added');
    assert.ok(first.brain && !('error' in first.brain) && first.brain.created);
    const id = first.brain.thoughtId;
    assert.equal((await readMeta(h.lib, 'W300')).brain?.thoughtId, id);
    assert.deepEqual(brain.tagsOf(id), ['2021', 'Preprint', 'Verified']);
    assert.equal(brain.attachments.filter((a) => a.location === 'abstract.md').length, 1);

    // The published PDF: same thought, the Version tag follows.
    await h.drop('published.pdf', journalPdf('10.5555/jsr.2022.7', MERGED.title!));
    const r = one(await h.run(), 'replaced');
    assert.ok(r.brain && !('error' in r.brain));
    assert.equal(r.brain.thoughtId, id);
    assert.ok(r.brain.changes.includes('took off the Preprint tag'));
    assert.deepEqual(brain.tagsOf(id), ['2021', 'Published', 'Verified']);
    assert.equal(brain.ofType('Publication').length, 1);

    // The same PDF again: the library and the brain are both unchanged.
    const writes = brain.client.usage.writes;
    await h.drop('again.pdf', journalPdf('10.5555/jsr.2022.7', MERGED.title!));
    const again = one(await h.run(), 'exists');
    assert.deepEqual(again.brain, { key: 'W300', thoughtId: id, created: false, changes: [], warnings: [] });
    assert.equal(brain.client.usage.writes, writes);
    await rm(again.file); // `exists` leaves the PDF where it was

    // TheBrain fails: the work is still added to the library, and the result says what happened.
    h.ctx.brain = { syncWork: async () => Promise.reject(new Error('TheBrain said no')) };
    await h.drop('journal.pdf', journalPdf('10.5555/jsr.2021.42', JOURNAL_ONLY.title!));
    const failed = one(await h.run(), 'added');
    assert.deepEqual(failed.brain, { error: 'TheBrain said no' });
    assert.ok(existsSync(path.join(h.lib, 'data', 'meta', 'W200.json')));
  } finally {
    await h.cleanup();
  }
});

test('--reprint-of: the PDF is filed under the original, its own record an alias; Reprint tag, earliest year', { skip }, async () => {
  const h = await harness((filter) => (filter.includes('title.search') ? [ORIGINAL, REPRINT] : []));
  try {
    const brain = new FakeBrain();
    h.ctx.brain = new BrainWriter({ client: brain.client, brainId: BRAIN_ID, libraryDir: h.lib, config: { port: 8780, publicAbstracts: 'arxiv-cc0' } });

    // Two records with the scan's title: the human must choose.
    const file = await h.drop('scan.pdf', reprintPdf());
    const r = one(await h.run(), 'review');
    assert.deepEqual(r.candidates.map((c) => c.key), ['W700', 'W701']);

    // Refusals change nothing: the PDF's own record, or a preprint, as the original.
    const inReview = path.join(h.lib, r.movedTo);
    assert.match(one(await h.run(inReview, { id: 'W701', reprintOf: 'W701' }), 'error').message, /own record/);
    assert.match(one(await h.run(inReview, { id: 'W701', reprintOf: 'W100' }), 'error').message, /W100 is a preprint/);
    assert.deepEqual(await readdir(h.paths.metaDir), []);

    const added = one(await h.run(inReview, { id: 'W701', reprintOf: '10.5555/jsr.1974.3' }), 'added');
    assert.equal(added.key, 'W700');
    assert.equal(added.version, 'reprint');
    assert.deepEqual(added.aliases, ['W701']);
    assert.ok(!existsSync(file) && !existsSync(inReview));
    const meta = await readMeta(h.lib, 'W700');
    assert.deepEqual(meta.ids, { openalex: 'W700', doi: '10.5555/jsr.1974.3' });
    assert.deepEqual(meta.reprint, { openalex: 'W701', doi: '10.5555/anth.7', year: 2007, venue: 'Imaginary Anthology' });
    assert.equal(meta.year, 1974);
    assert.deepEqual(meta.years, { published: 1974, reprint: 2007 });
    assert.equal(meta.venue?.name, 'Journal of Synthetic Results');
    assert.match(meta.versionFrom!, /reprint of W700: the PDF is W701 \(Imaginary Anthology 2007\)/);
    assert.ok(meta.discrepancies?.includes('published 1974-12-01 (Journal of Synthetic Results); reprint 2007-01-01 (Imaginary Anthology)'));
    assert.deepEqual(await new AliasIndex(h.lib).resolve('W701'), { kind: 'alias', key: 'W700' });

    assert.ok(added.brain && !('error' in added.brain));
    const id = added.brain.thoughtId;
    assert.deepEqual(brain.tagsOf(id), ['1974', 'Reprint', 'Verified']);
    assert.ok(brain.urlsOf(id).includes('DOI (reprint) https://doi.org/10.5555/anth.7'));
    assert.match(brain.notes.get(id)!, /version: reprint\n[\s\S]*reprint: W701, doi:10\.5555\/anth\.7/);
  } finally {
    await h.cleanup();
  }
});

test('pubkb reprint: a filed work moves to the original key; old URLs stay; a crash mid-way is finished; refusals change nothing', { skip }, async () => {
  const h = await harness();
  try {
    const brain = new FakeBrain();
    h.ctx.brain = new BrainWriter({ client: brain.client, brainId: BRAIN_ID, libraryDir: h.lib, config: { port: 8780, publicAbstracts: 'arxiv-cc0' } });
    await h.drop('scan.pdf', reprintPdf());
    const first = one(await h.run(path.join(h.paths.ingest, 'scan.pdf'), { id: 'W701' }), 'added');
    assert.ok(first.brain && !('error' in first.brain));
    const id = first.brain.thoughtId;
    assert.deepEqual(brain.tagsOf(id), ['2007', 'Verified']);
    // The human's word about the PDF's text layer moves with it: it's the same PDF.
    assert.equal((await markGarbled(h.lib, 'W701', { by: 'human', note: 'a scan' })).result, 'marked');
    const before = await readMeta(h.lib, 'W701');

    // The original as its own work: refused.
    await assert.rejects(fileAsReprint(h.ctx, 'W701', 'W701'), /own record/);

    const r = await fileAsReprint(h.ctx, '10.5555/anth.7', 'W700');
    assert.equal(r.result, 'refiled');
    assert.ok(r.result === 'refiled' && r.from === 'W701' && r.key === 'W700' && r.year === 1974);
    for (const f of ['pdf/W701.pdf', 'text/W701.txt', 'meta/W701.json']) assert.ok(!existsSync(path.join(h.lib, 'data', f)), f);
    const meta = await readMeta(h.lib, 'W700');
    assert.deepEqual(meta.aliases, ['W701']);
    assert.equal(meta.version, 'reprint');
    assert.equal(meta.pdf?.sha256, before.pdf?.sha256);
    assert.equal(meta.pdf?.addedAt, before.pdf?.addedAt);
    assert.equal(meta.pdf?.file, 'pdf/W700.pdf');
    assert.equal(meta.brain?.thoughtId, id);
    assert.deepEqual(meta.text?.garbled, before.text?.garbled);
    assert.equal(meta.text?.garbled?.note, 'a scan');
    assert.ok(existsSync(path.join(h.lib, 'data', 'pdf', 'W700.pdf')));

    // Same thought: Reprint and 1974 go on (pubkb never removes a Year tag), and the local URLs under
    // W701 still work through the redirect, so none is added twice.
    assert.ok(r.brain && !('error' in r.brain) && r.brain.thoughtId === id);
    assert.deepEqual(brain.tagsOf(id), ['1974', '2007', 'Reprint', 'Verified']);
    const urls = brain.urlsOf(id);
    assert.deepEqual(urls.filter((u) => u.startsWith('PDF (local)')), ['PDF (local) http://localhost:8780/w/W701/pdf']);
    assert.ok(urls.includes('DOI https://doi.org/10.5555/jsr.1974.3') && urls.includes('DOI https://doi.org/10.5555/anth.7'));
    assert.ok(!urls.some((u) => u.startsWith('DOI (reprint)')), 'the reprint DOI was already attached');

    // Again: nothing changes.
    const again = await fileAsReprint(h.ctx, 'W701', 'W700');
    assert.equal(again.result, 'unchanged');

    // A crash after the commit point left the old meta and PDF: the next run finishes the job.
    await writeFile(path.join(h.lib, 'data', 'meta', 'W701.json'), JSON.stringify(before));
    await copyFile(path.join(h.lib, 'data', 'pdf', 'W700.pdf'), path.join(h.lib, 'data', 'pdf', 'W701.pdf'));
    assert.equal((await fileAsReprint(h.ctx, 'W701', 'W700')).result, 'refiled');
    assert.ok(!existsSync(path.join(h.lib, 'data', 'meta', 'W701.json')) && !existsSync(path.join(h.lib, 'data', 'pdf', 'W701.pdf')));

    // The library already has a PDF of the original: refused, nothing moves.
    await h.drop('journal.pdf', journalPdf('10.5555/jsr.2021.42', JOURNAL_ONLY.title!));
    one(await h.run(), 'added');
    await assert.rejects(fileAsReprint(h.ctx, 'W700', 'W200'), /already has a PDF of W200 \(published\)/);
    assert.ok(existsSync(path.join(h.lib, 'data', 'meta', 'W700.json')));
  } finally {
    await h.cleanup();
  }
});

test('--new: a PDF OpenAlex lacks is filed under a minted PKB- key, with the human\'s year, HAL ID and version', { skip }, async () => {
  const h = await harness((filter) => (filter.includes('type:!preprint') ? [] : [BY_TITLE]));
  try {
    const brain = new FakeBrain();
    h.ctx.brain = new BrainWriter({ client: brain.client, brainId: BRAIN_ID, libraryDir: h.lib, config: { port: 8780, publicAbstracts: 'arxiv-cc0' } });
    const report = () =>
      makePdf({
        pages: [
          ['Pebbles on an Infinite Beach of Numbers', 'Ada Lovelace', 'Long version, technical report', 'Abstract', 'Pebbles, counted at length.', '1 Introduction', ...body(4)],
          ['References', '[1] doi:10.9999/cited.2'],
        ],
      });
    // The conference version, identified by its title.
    await h.drop('short.pdf', report());
    const r = one(await h.run(), 'added');
    assert.equal(r.key, 'W400');

    // The long version, filed as a separate work on the human's word.
    const calls = h.openalexCalls.length;
    const long = makePdf({ pages: [['Pebbles on an Infinite Beach of Numbers', 'Ada Lovelace', 'Long version', 'Abstract', 'Pebbles, counted at greater length.', '1 Introduction', ...body(9)]] });
    const file = await h.drop('long-version.pdf', long);
    const added = one(await h.run(file, { newWork: { year: 2011, hal: 'https://hal.science/hal-00637048v1', version: 'techreport' } }), 'added');
    assert.match(added.key, /^PKB-[0-9A-HJKMNP-TV-Z]{10}$/);
    assert.equal(added.version, 'techreport');
    assert.equal(added.identifiedBy, "--new (the human's word: a work OpenAlex doesn't have), HAL hal-00637048v1");
    assert.equal(h.openalexCalls.length, calls, 'no OpenAlex lookup');
    assert.equal(added.sourceRemoved, true);
    const meta = await readMeta(h.lib, added.key);
    assert.deepEqual(meta.ids, { hal: 'hal-00637048' });
    assert.deepEqual([meta.title, meta.year, meta.years, meta.status, meta.authors, meta.references], ['Pebbles on an Infinite Beach of Numbers', 2011, { techreport: 2011 }, 'verified', [], []]);
    assert.deepEqual(meta.discrepancies, ["Title read from the PDF's page 1; the human gave none."]);
    assert.notEqual(meta.abstract?.public, true, 'an abstract from the PDF is never public');
    assert.ok(existsSync(path.join(h.lib, 'data', 'pdf', `${added.key}.pdf`)));

    // The brain: Verified, Tech report and the year; HAL and local URLs; no OpenAlex URL.
    assert.ok(added.brain && !('error' in added.brain) && added.brain.created);
    const id = added.brain.thoughtId;
    assert.deepEqual(brain.tagsOf(id), ['2011', 'Tech report', 'Verified']);
    const urls = brain.urlsOf(id);
    assert.ok(urls.includes('HAL https://hal.science/hal-00637048'), urls.join('\n'));
    assert.ok(urls.includes(`PDF (local) http://localhost:8780/w/${added.key}/pdf`));
    assert.ok(!urls.some((u) => u.startsWith('OpenAlex')));
    assert.equal(pubkbBlockOf(brain.notes.get(id)!), `key: ${added.key}\nstatus: verified\nversion: techreport\nhal: hal-00637048\nyear: 2011`);
    assert.equal(brain.ofType('Person').length + brain.ofType('Venue').length > 0, true, 'W400 has its people; the PKB work adds none');

    // The same PDF again: exists, and nothing written anywhere.
    const writes = brain.client.usage.writes;
    const again = await h.drop('again.pdf', long);
    assert.deepEqual(one(await h.run(again, { newWork: { year: 2011 } }), 'exists').key, added.key);
    assert.equal(brain.client.usage.writes, writes);
    await rm(again);

    // Another PDF with the same HAL ID: refused, nothing moved.
    const other = await h.drop('other.pdf', makePdf({ pages: [['Pebbles Again', 'Ada Lovelace', ...body(3)]] }));
    const refused = one(await h.run(other, { newWork: { year: 2011, hal: 'hal-00637048' } }), 'error');
    assert.match(refused.message, new RegExp(`already files hal-00637048 as ${added.key}`));
    assert.ok(existsSync(other));

    // Mistakes in the call change nothing.
    await assert.rejects(h.run(other, { newWork: { year: Number.NaN } }), /needs the work's year/);
    await assert.rejects(h.run(other, { newWork: { year: 2011, version: 'reprint' } }), /techreport, preprint, published/);
    await assert.rejects(h.run(other, { newWork: { year: 2011, hal: 'hal-123' } }), /isn't a HAL ID/);
    await assert.rejects(h.run(other, { newWork: { year: 2011 }, id: 'W400' }), /neither --id nor --reprint-of/);
    await assert.rejects(h.run(h.paths.ingest, { newWork: { year: 2011 } }), /one PDF/);
    assert.ok(existsSync(other));

    // A title from the human wins, and the work resolves by its HAL ID, by key, and survives a resync.
    const titled = one(await h.run(other, { newWork: { year: 2012, title: 'Pebbles Again: A Thesis' } }), 'added');
    assert.deepEqual((await readMeta(h.lib, titled.key)).discrepancies, ["The title isn't on page 1."]);
    assert.notEqual(titled.key, added.key);
  } finally {
    await h.cleanup();
  }
});

test('--new with authors: each looked up by OpenAlex author ID or ORCID, Person thoughts linked Authored; wrong ones change nothing', { skip }, async () => {
  const h = await harness();
  try {
    const brain = new FakeBrain();
    h.ctx.brain = new BrainWriter({ client: brain.client, brainId: BRAIN_ID, libraryDir: h.lib, config: { port: 8780, publicAbstracts: 'arxiv-cc0' } });
    const pdf = makePdf({ pages: [['Notes on the Engine', 'Ada Lovelace and Grace Hopper', 'Abstract', 'Notes, at length.', '1 Introduction', ...body(4)]] });
    const file = await h.drop('notes.pdf', pdf);

    // A name, an unknown ID, or one person twice: refused before anything is written.
    await assert.rejects(h.run(file, { newWork: { year: 1843, authors: ['Ada Lovelace'] } }), /A name doesn't identify a person/);
    await assert.rejects(h.run(file, { newWork: { year: 1843, authors: ['A1', 'A999'] } }), /OpenAlex doesn't know the author A999/);
    await assert.rejects(h.run(file, { newWork: { year: 1843, authors: ['A1', `https://orcid.org/${ADA_ORCID}`] } }), /both name Ada Lovelace/);
    assert.ok(existsSync(file));
    assert.deepEqual(await readdir(h.paths.metaDir), []);

    // The human's order; an ORCID finds the person's OpenAlex ID, and an ID finds the ORCID.
    const added = one(await h.run(file, { newWork: { year: 1843, version: 'techreport', authors: ['A1', `orcid:${GRACE_ORCID}`] } }), 'added');
    const meta = await readMeta(h.lib, added.key);
    assert.deepEqual(meta.authors, [
      // No ORCID client in these tests, so the surnames are guesses.
      { position: 1, name: 'Ada Lovelace', openalex: 'A1', orcid: ADA_ORCID, surname: 'Lovelace', surnameFrom: 'guess' },
      { position: 2, name: 'Grace Hopper', openalex: 'A7', orcid: GRACE_ORCID, surname: 'Hopper', surnameFrom: 'guess' },
    ]);
    assert.equal(meta.authorsFrom, "the human's word (OpenAlex author IDs or ORCIDs)");
    assert.ok(added.brain && !('error' in added.brain));
    const id = added.brain.thoughtId;
    const people = brain.parentsOf(id).filter((t) => brain.ofType('Person').some((x) => x.id === t.id));
    assert.deepEqual(people.map((t) => t.name).sort(), ['(Ada) Lovelace', '(Grace) Hopper'], 'named to sort by surname');
    for (const person of people) assert.equal(brain.linkTypeOf(person.id, id), 'Authored');
    assert.deepEqual(brain.tagsOf(people.find((t) => t.name === '(Ada) Lovelace')!.id), ['Verified'], 'an ORCID makes a Verified Person');
    assert.match(pubkbBlockOf(brain.notes.get(id)!) ?? '', /authors: A1 \(1\), A7 \(2\)/);
  } finally {
    await h.cleanup();
  }
});

test('addAuthors: the human adds authors to a PKB- work, after the ones it has; never to an OpenAlex work', { skip }, async () => {
  const h = await harness((filter) => (filter.includes('type:!preprint') ? [] : [BY_TITLE]));
  try {
    const brain = new FakeBrain();
    h.ctx.brain = new BrainWriter({ client: brain.client, brainId: BRAIN_ID, libraryDir: h.lib, config: { port: 8780, publicAbstracts: 'arxiv-cc0' } });
    const file = await h.drop('long.pdf', makePdf({ pages: [['Pebbles on an Infinite Beach of Numbers', 'Ada Lovelace', 'Long version', ...body(6)]] }));
    const work = one(await h.run(file, { newWork: { year: 2011, hal: 'hal-00637048' } }), 'added');
    assert.deepEqual((await readMeta(h.lib, work.key)).authors, []);

    // By HAL ID; the work's thought gets the Person and the Authored link.
    const first = await addAuthors(h.ctx, 'hal-00637048', ['A1']);
    assert.equal(first.result, 'added');
    assert.deepEqual(first.authors.map((a) => [a.position, a.openalex]), [[1, 'A1']]);
    const id = (await readMeta(h.lib, work.key)).brain!.thoughtId!;
    const ada = brain.ofType('Person').find((t) => t.name === '(Ada) Lovelace')!;
    assert.equal(brain.linkTypeOf(ada.id, id), 'Authored');

    // Again with a second person: Ada is kept where she is, Alan comes after her.
    const second = await addAuthors(h.ctx, work.key, [`https://orcid.org/${ADA_ORCID}`, 'A2']);
    assert.equal(second.result, 'added');
    assert.deepEqual(second.result === 'added' && second.added.map((a) => [a.position, a.name]), [[2, 'Alan Turing']]);
    assert.deepEqual((await readMeta(h.lib, work.key)).authors!.map((a) => a.openalex), ['A1', 'A2']);

    // Everyone already there: unchanged, and the brain has nothing to write.
    const writes = brain.client.usage.writes;
    const same = await addAuthors(h.ctx, work.key, ['A2']);
    assert.equal(same.result, 'unchanged');
    assert.equal(brain.client.usage.writes, writes);

    // An OpenAlex work, a work the library lacks, a name: refused.
    const conference = one(await h.run(await h.drop('short.pdf', makePdf({ pages: [['Pebbles on an Infinite Beach of Numbers', 'Ada Lovelace', ...body(4)]] }))), 'added');
    await assert.rejects(addAuthors(h.ctx, conference.key, ['A7']), /its authors come from OpenAlex/);
    await assert.rejects(addAuthors(h.ctx, 'hal-99999999', ['A7']), /The library has no work hal-99999999/);
    await assert.rejects(addAuthors(h.ctx, work.key, ['Grace Hopper']), /A name doesn't identify a person/);
    await assert.rejects(addAuthors(h.ctx, work.key, []), /Name at least one author/);
    assert.deepEqual((await readMeta(h.lib, work.key)).authors!.map((a) => a.openalex), ['A1', 'A2']);
  } finally {
    await h.cleanup();
  }
});

test('setAbstract: a clipping by hand is written only if the PDF has it word for word; a replacement PDF keeps it', { skip }, async () => {
  const h = await harness((filter) => (filter.includes('type:!preprint') ? [] : [JOURNAL_ONLY]));
  try {
    const brain = new FakeBrain();
    h.ctx.brain = new BrainWriter({ client: brain.client, brainId: BRAIN_ID, libraryDir: h.lib, config: { port: 8780, publicAbstracts: 'arxiv-cc0' } });
    // An EPTCS-style first page: the abstract is a block of its own, with no "Abstract" heading.
    const eptcs = makePdf({
      pages: [['Edges We Never Drew', 'Ada Lovelace and Alan Turing', 'We draw no edges and count them care-', 'fully, then we count them again.', '1 Introduction', ...body(4)]],
    });
    await h.drop('eptcs.pdf', eptcs);
    const first = one(await h.run(), 'added');
    assert.equal(first.key, 'W200');
    assert.equal(first.abstract, undefined);
    const id = (await readMeta(h.lib, 'W200')).brain!.thoughtId!;

    // No heading, no arXiv ID: nothing to fetch or clip. A text the PDF doesn't have: refused.
    await assert.rejects(setAbstract(h.ctx, 'W200'), /No abstract heading in W200's first pages/);
    await assert.rejects(
      setAbstract(h.ctx, 'W200', { text: 'We draw every edge there is and count them carefully, twice over.' }),
      /isn't in W200's text word for word/,
    );
    await assert.rejects(setAbstract(h.ctx, 'W200', { text: 'Too short to be one.' }), /at least 50/);
    assert.equal((await readMeta(h.lib, 'W200')).abstract, undefined);

    // Copied from the text, by DOI: line breaks and the hyphen at "care-fully" don't matter.
    const text = 'We draw no edges and count them\n  carefully, then we count them again.';
    const r = await setAbstract(h.ctx, '10.5555/jsr.2021.42', { text });
    assert.equal(r.result, 'added');
    assert.equal(r.source, 'pdf');
    assert.equal(r.clippedBy, 'hand');
    assert.equal(await readFile(h.paths.abstract('W200'), 'utf8'), 'We draw no edges and count them carefully, then we count them again.\n');
    assert.deepEqual((await readMeta(h.lib, 'W200')).abstract, { file: 'abstract/W200.md', source: 'pdf', public: false, clippedBy: 'hand' });
    assert.ok(brain.attachments.some((a) => a.sourceId === id && a.name === 'Abstract (local)'));
    assert.ok(!brain.attachments.some((a) => a.location === 'abstract.md'), 'a clipping is never attached to the brain');

    // The same text again: unchanged. Another one: only with replace.
    assert.equal((await setAbstract(h.ctx, 'W200', { text })).result, 'unchanged');
    const other = 'Body line 1: graphs are everywhere except in this test.';
    await assert.rejects(setAbstract(h.ctx, 'W200', { text: other }), /Pass replace/);
    const swapped = await setAbstract(h.ctx, 'W200', { text: other, replace: true });
    assert.equal(swapped.result, 'replaced');
    assert.equal(swapped.previous, 'pdf');
    await setAbstract(h.ctx, 'W200', { text, replace: true });

    // The published PDF, with no heading either: it replaces the PDF and keeps the clipping.
    const published = makePdf({
      pages: [['Journal of Synthetic Results 12 (2021) 1-20', 'doi:10.5555/jsr.2021.42', 'Edges We Never Drew', 'Ada Lovelace and Alan Turing', '1 Introduction', ...body(5)]],
    });
    await h.drop('published.pdf', published);
    const replaced = one(await h.run(), 'replaced');
    assert.equal(replaced.abstract, 'pdf');
    assert.ok(replaced.warnings.some((w) => /clipped by hand from the PDF it replaced is kept/.test(w)));
    assert.equal((await readMeta(h.lib, 'W200')).abstract?.clippedBy, 'hand');
    assert.equal(await readFile(h.paths.abstract('W200'), 'utf8'), 'We draw no edges and count them carefully, then we count them again.\n');
  } finally {
    await h.cleanup();
  }
});

test('a PDF with no text layer: an abstract transcribed from its pages, without a mark, filed unchecked', { skip }, async () => {
  const h = await harness((filter) => (filter.includes('type:!preprint') ? [] : [JOURNAL_ONLY]));
  try {
    const brain = new FakeBrain();
    h.ctx.brain = new BrainWriter({ client: brain.client, brainId: BRAIN_ID, libraryDir: h.lib, config: { port: 8780, publicAbstracts: 'arxiv-cc0' } });
    await h.drop('scan.pdf', makePdf({ pages: [['.'], ['.']] }));
    const review = one(await h.run(), 'review');
    one(await h.run(path.join(h.lib, review.movedTo), { id: '10.5555/jsr.2021.42' }), 'added');
    assert.equal((await readMeta(h.lib, 'W200')).text?.status, 'unavailable');
    const printed = 'We draw no edges and count them carefully, then we count them again, as printed on the scan.';

    // Nothing to clip, and nothing to check a clipping against: both point to transcribed.
    await assert.rejects(setAbstract(h.ctx, 'W200'), /W200's PDF has no text layer .* so pubkb can't clip .*transcribed: pages/);
    await assert.rejects(setAbstract(h.ctx, 'W200', { text: printed }), /W200's PDF has no text layer .* say so with transcribed/);
    // No mark is needed, and none can be made.
    await assert.rejects(markGarbled(h.lib, 'W200', { by: 'human' }), /nothing to mark garbled\. An abstract transcribed from its pages needs no mark/);
    assert.equal((await readMeta(h.lib, 'W200')).abstract, undefined);

    // Transcribed from the pages: filed as such, unchecked, never public.
    const r = await setAbstract(h.ctx, 'W200', { text: printed, transcribed: 'pages' });
    assert.deepEqual([r.result, r.source, r.transcribed, r.clippedBy, r.wordsFound, r.unchecked], ['added', 'pdf', 'pages', undefined, undefined, true]);
    assert.ok(r.warnings.some((w) => /no text layer, so this abstract wasn't checked against it/.test(w)), r.warnings.join('\n'));
    assert.equal(await readFile(h.paths.abstract('W200'), 'utf8'), `${printed}\n`);
    assert.deepEqual((await readMeta(h.lib, 'W200')).abstract, { file: 'abstract/W200.md', source: 'pdf', public: false, transcribed: 'pages' });
    assert.ok(!brain.attachments.some((a) => a.location === 'abstract.md'), 'never attached to the brain');
    const same = await setAbstract(h.ctx, 'W200', { text: printed, transcribed: 'pages' });
    assert.deepEqual([same.result, same.transcribed], ['unchanged', 'pages']);

    // Another one replaces it only with replace.
    const human = printed.replace('as printed on the scan', 'as the human typed it');
    await assert.rejects(setAbstract(h.ctx, 'W200', { text: human, transcribed: 'human' }), /Pass replace/);
    const swapped = await setAbstract(h.ctx, 'W200', { text: human, transcribed: 'human', replace: true });
    assert.deepEqual([swapped.result, swapped.transcribed, swapped.previous, swapped.unchecked], ['replaced', 'human', 'pdf', true]);

    // A published PDF with text and no abstract heading replaces the scan: the transcribed abstract is kept.
    const published = makePdf({
      pages: [['Journal of Synthetic Results 12 (2021) 1-20', 'doi:10.5555/jsr.2021.42', 'Edges We Never Drew', 'Ada Lovelace and Alan Turing', '1 Introduction', ...body(5)]],
    });
    await h.drop('published.pdf', published);
    const replaced = one(await h.run(), 'replaced');
    assert.ok(replaced.warnings.some((w) => /the one the human gave the PDF it replaced is kept/.test(w)), replaced.warnings.join('\n'));
    const final = await readMeta(h.lib, 'W200');
    assert.equal(final.text?.status, 'ok');
    assert.deepEqual(final.abstract, { file: 'abstract/W200.md', source: 'pdf', public: false, transcribed: 'human' });
    assert.equal(await readFile(h.paths.abstract('W200'), 'utf8'), `${human}\n`);
    // Now its text layer is there and unmarked: transcribed is refused.
    await assert.rejects(setAbstract(h.ctx, 'W200', { text: printed, transcribed: 'pages', replace: true }), /W200's has one that isn't marked/);
  } finally {
    await h.cleanup();
  }
});

test('a text layer with none of the page\'s words counts as none: a transcription is filed unchecked', { skip }, async () => {
  const h = await harness((filter) => (filter.includes('type:!preprint') ? [] : [JOURNAL_ONLY]));
  try {
    // Fonts whose glyphs decode to other letters (here, shifted by three): word-like tokens, so ingest's
    // textUsable passes the layer, but none of the page's words are in it.
    const shift = (t: string) => t.replace(/[a-z]/gi, (c) => {
      const a = c <= 'Z' ? 65 : 97;
      return String.fromCharCode(((c.charCodeAt(0) - a + 3) % 26) + a);
    });
    const line = shift('A standard method for securing untrusted code is code rewriting, whereby operations are checked.');
    await h.drop('shifted.pdf', makePdf({ pages: [Array(12).fill(line), Array(12).fill(line)] }));
    const review = one(await h.run(), 'review');
    one(await h.run(path.join(h.lib, review.movedTo), { id: '10.5555/jsr.2021.42' }), 'added');
    assert.equal((await readMeta(h.lib, 'W200')).text?.status, 'ok');
    const printed = 'We count the edges of every graph we never drew, twice, and then once more for good measure.';

    // A clipping can't be in it: the refusal points to transcribed.
    await assert.rejects(setAbstract(h.ctx, 'W200', { text: printed }), /W200's text word for word .*\. Its text layer counts as none \(its first 3 pages have none of the 3 words of its title, nor of the \d+ of that abstract.*say so with transcribed/);
    assert.equal((await readMeta(h.lib, 'W200')).abstract, undefined);

    // Transcribed from the pages: no mark needed; filed unchecked, with wordsFound 0.
    const r = await setAbstract(h.ctx, 'W200', { text: printed, transcribed: 'pages' });
    assert.deepEqual([r.result, r.source, r.transcribed, r.wordsFound, r.unchecked], ['added', 'pdf', 'pages', 0, true]);
    assert.ok(r.warnings.some((w) => /W200's text layer counts as none .* rests on the transcription alone/.test(w)));
    assert.deepEqual((await readMeta(h.lib, 'W200')).abstract, { file: 'abstract/W200.md', source: 'pdf', public: false, transcribed: 'pages' });
    assert.equal((await readMeta(h.lib, 'W200')).text?.status, 'ok');
  } finally {
    await h.cleanup();
  }
});

test('a PDF with no text layer: transcribed never replaces arXiv\'s abstract', { skip }, async () => {
  const h = await harness();
  try {
    await h.drop('scan.pdf', makePdf({ pages: [['.'], ['.']] }));
    const review = one(await h.run(), 'review');
    one(await h.run(path.join(h.lib, review.movedTo), { id: '10.5555/jsr.2021.42' }), 'added');
    // As if arXiv's abstract had been filed for it.
    const meta = await readMeta(h.lib, 'W200');
    await writeFile(h.paths.abstract('W200'), 'An abstract from arXiv, long enough to be one, about edges never drawn.\n');
    await writeMeta(h.lib, { ...meta, abstract: { file: 'abstract/W200.md', source: 'arxiv', public: true } });
    await assert.rejects(
      setAbstract(h.ctx, 'W200', { text: 'We draw no edges and count them carefully, then we count them again.', transcribed: 'pages', replace: true }),
      /W200 has arXiv's abstract, which a clipping never replaces/,
    );
    assert.equal((await readMeta(h.lib, 'W200')).abstract?.source, 'arxiv');
  } finally {
    await h.cleanup();
  }
});

test('a garbled text layer, on the human\'s word: no clipping from it; an abstract transcribed from the pages, weakly checked; reversible', { skip }, async () => {
  const h = await harness((filter) => (filter.includes('type:!preprint') ? [] : [JOURNAL_ONLY]));
  try {
    const brain = new FakeBrain();
    h.ctx.brain = new BrainWriter({ client: brain.client, brainId: BRAIN_ID, libraryDir: h.lib, config: { port: 8780, publicAbstracts: 'arxiv-cc0' } });
    // A scan's OCR layer, as pdftotext finds it: no "Abstract" heading survived, and the symbols are mangled.
    const scan = makePdf({
      pages: [[
        'Edges We Never Drew',
        'Ada Lovelace and Alan Turing',
        "We analyze L&y's notion of optimal evaluation for the &calculus, where similar",
        'redexes are contracted in one step via so-called parallel /%rekction, and we',
        'count the edges of every graph twice.',
        '1 Introduction',
        ...body(4),
      ]],
    });
    await h.drop('scan.pdf', scan);
    const first = one(await h.run(), 'added');
    assert.equal(first.key, 'W200');
    assert.equal(first.abstract, undefined);
    const clean =
      "We analyze Lévy's notion of optimal evaluation for the λ-calculus, where similar redexes are contracted in one step " +
      'via so-called parallel β-reduction, and we count the edges of every graph twice.';

    // Before the human's word: the clean abstract isn't in the text, and transcribed is refused.
    await assert.rejects(setAbstract(h.ctx, 'W200', { text: clean }), /isn't in W200's text word for word.*Copy it from the extracted text/);
    await assert.rejects(setAbstract(h.ctx, 'W200', { text: clean, transcribed: 'pages' }), /only for a work whose PDF has no text layer, or whose text layer the human marked garbled, and W200's has one that isn't marked/);
    assert.equal((await markGarbled(h.lib, 'W200', { by: 'human', clear: true })).result, 'unchanged');

    // The human marks it: who, when and why go in the meta file. Again: unchanged, the first mark kept.
    const at = new Date('2026-12-17T10:00:00Z');
    const marked = await markGarbled(h.lib, '10.5555/jsr.2021.42', { by: 'human', note: '  a scan;\n poor OCR ', now: () => at });
    assert.equal(marked.result, 'marked');
    const mark = { at: at.toISOString(), by: 'human', note: 'a scan; poor OCR' };
    assert.deepEqual(marked.garbled, mark);
    assert.deepEqual((await readMeta(h.lib, 'W200')).text?.garbled, mark);
    const again = await markGarbled(h.lib, 'W200', { by: 'agent' });
    assert.equal(again.result, 'unchanged');
    assert.deepEqual(again.garbled, mark);

    // Marked: the clipper leaves the text alone; a text without transcribed says what to do.
    await assert.rejects(setAbstract(h.ctx, 'W200'), /marked W200's text layer garbled, so pubkb won't clip.*transcribed: pages/);
    await assert.rejects(setAbstract(h.ctx, 'W200', { text: clean }), /marked W200's text layer garbled: if the abstract was transcribed/);
    await assert.rejects(setAbstract(h.ctx, 'W200', { transcribed: 'pages' }), /transcribed goes with text/);
    // Another paper's abstract fails even the weak check.
    await assert.rejects(
      setAbstract(h.ctx, 'W200', { text: 'We study stochastic gradient descent for training deep neural networks on large image datasets.', transcribed: 'pages' }),
      /Only 0 of that abstract's 11 words .* are on W200's first 3 pages/,
    );
    assert.equal((await readMeta(h.lib, 'W200')).abstract, undefined);

    // Transcribed from the page images: filed as such, with the share found, never public.
    const r = await setAbstract(h.ctx, 'W200', { text: clean, transcribed: 'pages' });
    assert.equal(r.result, 'added');
    assert.equal(r.transcribed, 'pages');
    assert.equal(r.clippedBy, undefined);
    assert.ok(r.wordsFound! >= TRANSCRIBED_SHARE && r.wordsFound! < 1, `wordsFound ${r.wordsFound}`);
    assert.equal(await readFile(h.paths.abstract('W200'), 'utf8'), `${clean}\n`);
    assert.deepEqual((await readMeta(h.lib, 'W200')).abstract, { file: 'abstract/W200.md', source: 'pdf', public: false, transcribed: 'pages' });
    assert.ok(!brain.attachments.some((a) => a.location === 'abstract.md'), 'never attached to the brain');
    const same = await setAbstract(h.ctx, 'W200', { text: clean, transcribed: 'pages' });
    assert.deepEqual([same.result, same.transcribed], ['unchanged', 'pages']);

    // Another one, from the human (a typographic apostrophe): only with replace.
    const human = clean.replace("Lévy's", 'Lévy’s');
    await assert.rejects(setAbstract(h.ctx, 'W200', { text: human, transcribed: 'human' }), /Pass replace/);
    const swapped = await setAbstract(h.ctx, 'W200', { text: human, transcribed: 'human', replace: true });
    assert.deepEqual([swapped.result, swapped.transcribed, swapped.previous], ['replaced', 'human', 'pdf']);

    // Reversible: the mark comes off, the abstract keeps its provenance, and transcribed is refused again.
    const cleared = await markGarbled(h.lib, 'W200', { by: 'human', clear: true });
    assert.deepEqual([cleared.result, cleared.garbled], ['cleared', undefined]);
    const after = await readMeta(h.lib, 'W200');
    assert.equal(after.text?.garbled, undefined);
    assert.equal(after.text?.status, 'ok');
    assert.equal(after.abstract?.transcribed, 'human');
    await assert.rejects(setAbstract(h.ctx, 'W200', { text: clean, transcribed: 'pages', replace: true }), /W200's has one that isn't marked/);

    // The published PDF replaces the scan: it keeps the transcribed abstract, but not the mark, which was
    // about the scan's text layer.
    await markGarbled(h.lib, 'W200', { by: 'agent' });
    const published = makePdf({
      pages: [['Journal of Synthetic Results 12 (2021) 1-20', 'doi:10.5555/jsr.2021.42', 'Edges We Never Drew', 'Ada Lovelace and Alan Turing', '1 Introduction', ...body(5)]],
    });
    await h.drop('published.pdf', published);
    const replaced = one(await h.run(), 'replaced');
    assert.ok(replaced.warnings.some((w) => /the one the human gave the PDF it replaced is kept/.test(w)), replaced.warnings.join('\n'));
    assert.ok(replaced.warnings.some((w) => /replaced PDF's text layer garbled; this PDF's text isn't marked/.test(w)));
    const final = await readMeta(h.lib, 'W200');
    assert.equal(final.text?.garbled, undefined);
    assert.deepEqual(final.abstract, { file: 'abstract/W200.md', source: 'pdf', public: false, transcribed: 'human' });

    // Nothing to mark: a work the library lacks.
    await assert.rejects(markGarbled(h.lib, 'W999', { by: 'human' }), /The library has no work W999/);
    await assert.rejects(markGarbled(h.lib, 'W200', { by: 'human', clear: true, note: 'why' }), /A note goes with marking/);
  } finally {
    await h.cleanup();
  }
});

test("setAbstract: arXiv's abstract after a failed lookup replaces the clipping, and a clipping never replaces it", { skip }, async () => {
  const h = await harness();
  try {
    const brain = new FakeBrain();
    h.ctx.brain = new BrainWriter({ client: brain.client, brainId: BRAIN_ID, libraryDir: h.lib, config: { port: 8780, publicAbstracts: 'arxiv-cc0' } });
    const working = h.ctx.arxiv;
    const timeout = (async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as FetchFn;
    h.ctx.arxiv = new ArxivClient({ cacheDir: h.paths.arxivCache, fetch: timeout, sleep: async () => {} });
    await h.drop('preprint.pdf', arxivPdf('2101.00001', TITLE));
    const first = one(await h.run(), 'added');
    assert.equal(first.abstract, 'pdf');
    assert.ok(first.warnings.some((w) => /arXiv lookup failed/.test(w)));
    assert.ok(!brain.attachments.some((a) => a.location === 'abstract.md'));

    h.ctx.arxiv = working;
    const r = await setAbstract(h.ctx, 'arXiv:2101.00001');
    assert.equal(r.result, 'replaced');
    assert.equal(r.source, 'arxiv');
    assert.equal(r.previous, 'pdf');
    assert.equal(await readFile(h.paths.abstract('W100'), 'utf8'), 'We study imaginary graphs & their absent edges.\n');
    assert.deepEqual((await readMeta(h.lib, 'W100')).abstract, { file: 'abstract/W100.md', source: 'arxiv', public: true });
    assert.equal(brain.attachments.filter((a) => a.location === 'abstract.md').length, 1, 'the arXiv abstract is attached, once');

    assert.equal((await setAbstract(h.ctx, 'W100')).result, 'unchanged');
    await assert.rejects(
      setAbstract(h.ctx, 'W100', { text: 'We study imaginary graphs that exist only in test suites.', replace: true }),
      /arXiv's abstract, which a clipping never replaces/,
    );
    await assert.rejects(setAbstract(h.ctx, 'W999'), /The library has no work W999/);
  } finally {
    await h.cleanup();
  }
});
