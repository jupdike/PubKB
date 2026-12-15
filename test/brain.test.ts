// The brain writer, against an in-memory TheBrain API (test/fake-brain.ts).

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ABSTRACT_FILE, BASE_TAGS, BRAIN_RECORD, BrainError, BrainWriter, pubkbBlockOf, TYPES, withPubkbBlock } from '../src/core/brain.ts';
import { ensureLibraryDirs } from '../src/core/library.ts';
import { readMeta, type WorkMeta, writeMeta } from '../src/core/meta.ts';
import { FakeBrain } from './fake-brain.ts';
import { BRAIN_ID } from './helpers.ts';

// ---- Notes -------------------------------------------------------------------

test('withPubkbBlock: on top of an empty note, above the human text, and replaced in place', () => {
  const fresh = withPubkbBlock('', 'key: W1');
  assert.equal(fresh, '```pubkb\nkey: W1\n```\n\n---\n');
  assert.equal(pubkbBlockOf(fresh), 'key: W1');

  const human = 'My thoughts on this paper.\n\n- point one\n';
  const added = withPubkbBlock(human, 'key: W1');
  assert.equal(added, `\`\`\`pubkb\nkey: W1\n\`\`\`\n\n---\n\n${human}`);

  // Rewriting keeps everything below the block byte for byte, and an unchanged block changes nothing.
  const rewritten = withPubkbBlock(added, 'key: W1\nyear: 2024');
  assert.equal(rewritten, `\`\`\`pubkb\nkey: W1\nyear: 2024\n\`\`\`\n\n---\n\n${human}`);
  assert.equal(withPubkbBlock(rewritten, 'key: W1\nyear: 2024'), rewritten);
  // Whitespace differences in the stored block (a round trip through the app, say) don't count as changes.
  const spaced = '```pubkb\n key: W1 \n\nyear: 2024\n```\n\n---\nmine';
  assert.equal(withPubkbBlock(spaced, 'key: W1\nyear: 2024'), spaced);
  // A block with the human's separator removed gets it back, and the text below stays.
  assert.equal(withPubkbBlock('```pubkb\nkey: W1\n```\nmine', 'key: W2'), '```pubkb\nkey: W2\n```\n\n---\n\nmine');
});

// ---- Library fixtures ----------------------------------------------------------

const ADA = { name: 'Ada Lovelace', openalex: 'A1', orcid: '0000-0002-1825-0097', institutions: ['I1'] };
const ALAN = { name: 'Alan Turing', openalex: 'A2', institutions: ['I1', 'I2'] };

function preprint(): WorkMeta {
  return {
    key: 'W100',
    aliases: [],
    status: 'verified',
    version: 'preprint',
    ids: { openalex: 'W100', arxiv: '2101.00001' },
    title: 'A Synthetic Study of Imaginary Graphs',
    year: 2021,
    authors: [
      { position: 1, ...ADA },
      { position: 2, ...ALAN },
    ],
    institutions: { I1: { name: 'Analytical Engine Lab', ror: '00example1' }, I2: { name: 'Bletchley Annex' } },
    references: [],
    pdf: { file: 'pdf/W100.pdf', sha256: 'a'.repeat(64) },
    text: { file: 'text/W100.txt', status: 'ok' },
    abstract: { file: 'abstract/W100.md', source: 'arxiv', public: true },
  };
}

function journal(): WorkMeta {
  return {
    key: 'W200',
    aliases: [],
    status: 'verified',
    version: 'published',
    ids: { openalex: 'W200', doi: '10.5555/jsr.2021.42' },
    title: 'Edges We Never Drew',
    year: 2021,
    authors: [{ position: 1, ...ADA }],
    institutions: { I1: { name: 'Analytical Engine Lab', ror: '00example1' } },
    venue: { openalex: 'S1001', name: 'Journal of Synthetic Results', type: 'journal', issn_l: '1234-5678' },
    references: ['W100', 'W999'],
    pdf: { file: 'pdf/W200.pdf', sha256: 'b'.repeat(64) },
    text: { status: 'unavailable' },
    abstract: { file: 'abstract/W200.md', source: 'pdf', public: false },
  };
}

async function harness(metas: WorkMeta[], publicAbstracts: 'arxiv-cc0' | 'none' = 'arxiv-cc0') {
  const lib = await mkdtemp(path.join(tmpdir(), 'pubkb-brain-'));
  await ensureLibraryDirs(lib);
  for (const m of metas) {
    await writeMeta(lib, m);
    if (m.abstract?.file) await writeFile(path.join(lib, 'data', m.abstract.file), `The abstract of ${m.key}.\n`);
  }
  const brain = new FakeBrain();
  const writer = () => new BrainWriter({ client: brain.client, brainId: BRAIN_ID, libraryDir: lib, config: { port: 8780, publicAbstracts } });
  return { lib, brain, writer, cleanup: () => rm(lib, { recursive: true, force: true }) };
}

// ---- init ----------------------------------------------------------------------

test('init: creates the types and tags once', async () => {
  const h = await harness([]);
  try {
    const first = await h.writer().init();
    assert.deepEqual(first.created, [
      ...TYPES.map((t) => `type ${t}`),
      ...BASE_TAGS.map((t) => `tag ${t}`),
      ...TYPES.map((t) => `type ${t} under the home thought`),
    ]);
    // The types are children of the home thought.
    for (const t of TYPES) assert.deepEqual(h.brain.parentsOf(h.brain.byName(t, 2)[0]!.id).map((p) => p.id), ['home']);
    const second = await h.writer().init();
    assert.deepEqual(second.created, []);
    assert.equal(second.existing.length, 2 * TYPES.length + BASE_TAGS.length);
    assert.equal(h.brain.thoughts.size, 1 + TYPES.length + BASE_TAGS.length);

    // A type the human moved away from home stays where they put it: sync doesn't touch it.
    const person = h.brain.byName('Person', 2)[0]!.id;
    h.brain.links.splice(h.brain.links.indexOf(h.brain.linkBetween('home', person)!), 1);
    await writeMeta(h.lib, { ...preprint(), abstract: undefined });
    await h.writer().syncWork('W100');
    assert.equal(h.brain.linkBetween('home', person), undefined);
  } finally {
    await h.cleanup();
  }
});

test('init: two runs close together make one set of types (the type list lags; data/brain.json does not)', async () => {
  const h = await harness([]);
  try {
    h.brain.staleLists = true;
    await h.writer().init();
    const again = await h.writer().init();
    assert.deepEqual(again.created, []);
    assert.equal([...h.brain.thoughts.values()].filter((t) => t.kind === 2).length, TYPES.length);
    // Without the record, duplicates in the brain stop pubkb rather than letting it pick one.
    await rm(path.join(h.lib, 'data', BRAIN_RECORD));
    h.brain.add({ name: 'Person', kind: 2 });
    h.brain.settle();
    await assert.rejects(h.writer().init(), /2 types named Person .*Delete the extra ones/);
  } finally {
    await h.cleanup();
  }
});

// ---- sync ----------------------------------------------------------------------

test('sync: thoughts, tags, links, attachments and notes; a second sync writes nothing', async () => {
  const h = await harness([preprint(), journal()]);
  try {
    // The citing paper first: the Cites link is made when the cited one arrives.
    const w = h.writer();
    const j = await w.syncWork('W200');
    const p = await w.syncWork('W100');
    assert.ok(j.created && p.created);

    const [pubJ, pubP] = [h.brain.thoughts.get(j.thoughtId)!, h.brain.thoughts.get(p.thoughtId)!];
    assert.equal(pubJ.name, 'Edges We Never Drew');
    assert.equal(h.brain.ofType('Publication').length, 2);
    assert.deepEqual(h.brain.tagsOf(pubP.id), ['2021', 'Preprint', 'Verified']);
    assert.deepEqual(h.brain.tagsOf(pubJ.id), ['2021', 'Published', 'Verified']);

    // The thought ID goes into the meta file.
    assert.equal((await readMeta(h.lib, 'W100')).brain?.thoughtId, p.thoughtId);

    // One Person per author across both works; only Ada has an ORCID, so only she is Verified.
    const people = h.brain.ofType('Person');
    assert.deepEqual(people.map((x) => x.name).sort(), ['Ada Lovelace', 'Alan Turing']);
    const ada = people.find((x) => x.name === 'Ada Lovelace')!;
    assert.deepEqual(h.brain.tagsOf(ada.id), ['Verified']);
    assert.deepEqual(h.brain.urlsOf(ada.id), ['ORCID https://orcid.org/0000-0002-1825-0097', 'OpenAlex https://openalex.org/A1']);
    assert.equal(pubkbBlockOf(h.brain.notes.get(ada.id)!), 'orcid: 0000-0002-1825-0097\nopenalex: A1');

    // Organizations: Verified only with a ROR ID. Venue: tagged Journal.
    const orgs = h.brain.ofType('Organization');
    assert.deepEqual(orgs.map((x) => x.name).sort(), ['Analytical Engine Lab', 'Bletchley Annex']);
    assert.deepEqual(h.brain.tagsOf(orgs.find((x) => x.name === 'Analytical Engine Lab')!.id), ['Verified']);
    const [venue] = h.brain.ofType('Venue');
    assert.equal(venue!.name, 'Journal of Synthetic Results');
    assert.deepEqual(h.brain.tagsOf(venue!.id), ['Journal']);
    assert.equal(pubkbBlockOf(h.brain.notes.get(venue!.id)!), 'openalex: S1001\nissn_l: 1234-5678');

    // Parents of the journal paper: its venue, Ada, the lab, and the paper it cites (cited → citing).
    assert.deepEqual(h.brain.parentsOf(pubJ.id).map((x) => x.name).sort(), [
      'A Synthetic Study of Imaginary Graphs',
      'Ada Lovelace',
      'Analytical Engine Lab',
      'Journal of Synthetic Results',
    ]);
    // Links carry no name or type (no link types in the API yet).
    assert.ok(h.brain.links.every((l) => !('name' in l)));

    // URL attachments: local ones from the configured port, only for files that exist; public ones.
    assert.deepEqual(h.brain.urlsOf(pubP.id).sort(), [
      'OpenAlex https://openalex.org/W100',
      'PDF (local) http://localhost:8780/w/W100/pdf',
      'Abstract (local) http://localhost:8780/w/W100/abstract',
      'Text (local) http://localhost:8780/w/W100/text',
      'arXiv https://arxiv.org/abs/2101.00001',
    ].sort());
    assert.ok(!h.brain.urlsOf(pubJ.id).some((u) => u.startsWith('Text')), 'no text, no Text link');
    assert.ok(h.brain.urlsOf(pubJ.id).includes('DOI https://doi.org/10.5555/jsr.2021.42'));

    // The arXiv abstract is a file; the clipped one is not.
    const files = h.brain.attachments.filter((a) => a.type === 1);
    assert.deepEqual(files.map((f) => [f.sourceId, f.location]), [[pubP.id, ABSTRACT_FILE]]);
    assert.match(files[0]!.content!, /^The abstract of W100\.\n\n---\nAbstract from arXiv:2101\.00001 .*CC0 1\.0/);

    assert.equal(
      pubkbBlockOf(h.brain.notes.get(pubP.id)!),
      'key: W100\nstatus: verified\nversion: preprint\narxiv: 2101.00001\nopenalex: W100\nyear: 2021\nauthors: A1 (1), A2 (2)',
    );

    // Again, with a fresh writer (nothing cached): no writes at all.
    const before = h.brain.client.usage.writes;
    const again = h.writer();
    for (const key of ['W100', 'W200']) {
      const r = await again.syncWork(key);
      assert.deepEqual(r.changes, [], key);
      assert.equal(r.created, false);
    }
    assert.equal(h.brain.client.usage.writes, before);
  } finally {
    await h.cleanup();
  }
});

test('sync: no public abstract file unless publicAbstracts is arxiv-cc0', async () => {
  const h = await harness([preprint()], 'none');
  try {
    await h.writer().syncWork('W100');
    assert.equal(h.brain.attachments.filter((a) => a.type === 1).length, 0);
  } finally {
    await h.cleanup();
  }
});

test('sync: the human keeps their note, type, names and links; the Version tag follows the PDF', async () => {
  const h = await harness([preprint()]);
  try {
    const r = await h.writer().syncWork('W100');
    const id = r.thoughtId;
    // The human renames the thought, writes below the separator, and jumps it to a thought of their own.
    h.brain.thoughts.get(id)!.name = 'Imaginary graphs (my favorite)';
    h.brain.notes.set(id, `${h.brain.notes.get(id)}\nRead this twice.\n`);
    const mine = h.brain.add({ name: 'My reading list', kind: 1 });
    await h.brain.client.createLink(BRAIN_ID, { thoughtIdA: id, thoughtIdB: mine, relation: 3 });

    // The published PDF replaces the preprint's.
    const meta = await readMeta(h.lib, 'W100');
    await writeMeta(h.lib, { ...meta, version: 'published', ids: { ...meta.ids, doi: '10.5555/jsr.2022.7' } });
    const s = await h.writer().syncWork('W100');
    assert.ok(s.changes.includes('took off the Preprint tag'));
    assert.deepEqual(h.brain.tagsOf(id), ['2021', 'Published', 'Verified']);
    assert.equal(h.brain.thoughts.get(id)!.name, 'Imaginary graphs (my favorite)');
    assert.match(h.brain.notes.get(id)!, /version: published\ndoi: 10\.5555\/jsr\.2022\.7/);
    assert.ok(h.brain.notes.get(id)!.endsWith('\n---\n\nRead this twice.\n'));
    assert.equal(h.brain.linkBetween(id, mine)?.relation, 3);
    // The Preprint tag itself stays in the brain; only its link to this thought went.
    assert.equal(h.brain.byName('Preprint', 4).length, 1);
  } finally {
    await h.cleanup();
  }
});

test('sync: Status moves up by swapping tags, and never down on its own', async () => {
  const h = await harness([preprint()]);
  try {
    // A stub the human (or phase 5) made: Resolved, with the work's OpenAlex URL.
    await h.writer().init();
    const stub = h.brain.add({ name: 'A Synthetic Study of Imaginary Graphs', kind: 1 });
    await h.brain.client.addUrl(BRAIN_ID, stub, 'https://openalex.org/W100', 'OpenAlex');
    await h.brain.client.createLink(BRAIN_ID, { thoughtIdA: stub, thoughtIdB: h.brain.byName('Resolved', 4)[0]!.id, relation: 2 });

    const r = await h.writer().syncWork('W100');
    assert.equal(r.thoughtId, stub);
    assert.ok(r.changes.includes('took off the Resolved tag'));
    assert.deepEqual(h.brain.tagsOf(stub), ['2021', 'Preprint', 'Verified']);
    assert.equal(h.brain.byName('Resolved', 4).length, 1, 'the tag itself stays');

    // The meta file says resolved, but the thought is Verified: pubkb doesn't lower it.
    await writeMeta(h.lib, { ...(await readMeta(h.lib, 'W100')), status: 'resolved' });
    const s = await h.writer().syncWork('W100');
    assert.deepEqual(h.brain.tagsOf(stub), ['2021', 'Preprint', 'Verified']);
    assert.match(s.warnings.join('\n'), /tagged Verified, above the library's Resolved/);
  } finally {
    await h.cleanup();
  }
});

test('sync: a lost thought ID is recovered by identifier, and two thoughts with one identifier stop the sync', async () => {
  const h = await harness([preprint()]);
  try {
    const r = await h.writer().syncWork('W100');
    const meta = await readMeta(h.lib, 'W100');
    await writeMeta(h.lib, { ...meta, brain: { thoughtId: '00000000-0000-4000-8000-000000000000' } });
    const s = await h.writer().syncWork('W100');
    assert.equal(s.thoughtId, r.thoughtId);
    assert.equal(s.created, false);
    assert.match(s.warnings.join('\n'), /isn't in the brain any more/);
    assert.equal((await readMeta(h.lib, 'W100')).brain?.thoughtId, r.thoughtId);

    // A second thought carrying the same OpenAlex URL: pubkb won't guess which one is the paper.
    const twin = h.brain.add({ name: 'Copy', kind: 1 });
    await h.brain.client.addUrl(BRAIN_ID, twin, 'https://openalex.org/W100', 'OpenAlex');
    await writeMeta(h.lib, { ...(await readMeta(h.lib, 'W100')), brain: {} });
    await assert.rejects(h.writer().syncWork('W100'), BrainError);
  } finally {
    await h.cleanup();
  }
});

test('sync: people are matched by ORCID or OpenAlex ID, never by name', async () => {
  const other = { ...journal(), authors: [{ position: 1, name: 'Ada Lovelace', openalex: 'A77' }], references: [] };
  const h = await harness([preprint(), other]);
  try {
    const w = h.writer();
    await w.syncWork('W100');
    await w.syncWork('W200');
    // Same name, a different OpenAlex ID and no ORCID: a second Person.
    assert.equal(h.brain.ofType('Person').filter((x) => x.name === 'Ada Lovelace').length, 2);
  } finally {
    await h.cleanup();
  }
});

test('doctor: the brain report finds missing and duplicate types, works not synced, and thoughts gone', async () => {
  const { checkBrainAgreement } = await import('../src/doctor.ts');
  const h = await harness([preprint(), journal()]);
  const config = { brainId: BRAIN_ID, libraryDir: h.lib } as Parameters<typeof checkBrainAgreement>[0];
  try {
    let [types, sync] = await checkBrainAgreement(config, h.brain.client);
    assert.match(types!.detail, /none yet; run pubkb init/);
    assert.match(sync!.detail, /2 works: 2 not in the brain yet \(W100, W200\); run pubkb sync/);

    const w = h.writer();
    await w.syncWork('W100');
    await w.syncWork('W200');
    [types, sync] = await checkBrainAgreement(config, h.brain.client);
    assert.equal(types!.status, 'ok');
    assert.deepEqual([sync!.status, sync!.detail], ['ok', '2 works, each with its thought']);

    const extra = h.brain.add({ name: 'Venue', kind: 2 });
    h.brain.thoughts.delete((await readMeta(h.lib, 'W200')).brain!.thoughtId!);
    [types, sync] = await checkBrainAgreement(config, h.brain.client);
    assert.match(types!.detail, new RegExp(`2 named Venue \\(pubkb uses (?!${extra})`));
    assert.match(sync!.detail, /1 whose thought is gone \(W200\)/);
  } finally {
    await h.cleanup();
  }
});
