// Merging Person thoughts (pubkb merge-persons), and the Person block that lists every identifier a
// thought carries. Against the fake brain (test/fake-brain.ts) and a fake OpenAlex: no real API.

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BrainError, BrainWriter, entityFields, noteBelowBlock, parseBlock, pubkbBlockOf } from '../src/core/brain.ts';
import { ensureLibraryDirs, libraryPaths } from '../src/core/library.ts';
import { type WorkMeta, writeMeta } from '../src/core/meta.ts';
import { OpenAlexClient } from '../src/core/openalex.ts';
import { FakeBrain } from './fake-brain.ts';
import { BRAIN_ID, fakeFetch, json } from './helpers.ts';

const P_ORCID = '0000-0001-5109-3700';
const OTHER_ORCID = '0000-0002-1694-233X';
const ADA_ORCID = '0000-0002-1825-0097';

/** OpenAlex's author records: one person split as A10, A11 and A12 (none with an ORCID), A20 listing another ORCID. */
const AUTHORS: Record<string, { id: string; display_name: string; orcid: string | null }> = {
  A1: { id: 'https://openalex.org/A1', display_name: 'Ada Lovelace', orcid: `https://orcid.org/${ADA_ORCID}` },
  A10: { id: 'https://openalex.org/A10', display_name: 'Pieter Boas', orcid: null },
  A11: { id: 'https://openalex.org/A11', display_name: 'Pieter Boas', orcid: null },
  A12: { id: 'https://openalex.org/A12', display_name: 'P. Boas', orcid: null },
  A13: { id: 'https://openalex.org/A13', display_name: 'P. van Boas', orcid: null },
  A20: { id: 'https://openalex.org/A20', display_name: 'Pieter Boas', orcid: `https://orcid.org/${OTHER_ORCID}` },
};

const meta = (key: string, authors: WorkMeta['authors']): WorkMeta => ({
  key,
  aliases: [],
  status: 'verified',
  version: 'published',
  ids: { openalex: key },
  title: `Synthetic work ${key}`,
  year: 1990,
  authors,
  references: [],
  text: { status: 'unavailable' },
});
const boas = (position: number, openalex: string, orcid?: string) => ({ position, name: 'Pieter Boas', openalex, ...(orcid ? { orcid } : {}) });
const ada = (position: number) => ({ position, name: 'Ada Lovelace', openalex: 'A1', orcid: ADA_ORCID });

async function harness(metas: WorkMeta[]) {
  const lib = await mkdtemp(path.join(tmpdir(), 'pubkb-merge-'));
  await ensureLibraryDirs(lib);
  for (const m of metas) await writeMeta(lib, m);
  const brain = new FakeBrain();
  const openalexFetch = fakeFetch((url) => {
    const m = /^\/authors\/(A\d+)$/.exec(url.pathname);
    return m && AUTHORS[m[1]!] ? json(200, AUTHORS[m[1]!]) : json(404, {});
  });
  const openalex = new OpenAlexClient({ apiKey: 'test-key', cacheDir: libraryPaths(lib).openalexCache, fetch: openalexFetch, sleep: async () => {} });
  const writer = () => new BrainWriter({ client: brain.client, brainId: BRAIN_ID, libraryDir: lib, config: { port: 8780, publicAbstracts: 'none' }, openalex });
  await writer().init();
  for (const m of metas) await writer().syncWork(m.key);
  const person = (openalexId: string) => {
    const ids = brain.attachments.filter((a) => a.location === `https://openalex.org/${openalexId}`).map((a) => a.sourceId);
    assert.equal(ids.length, 1, `one thought carries ${openalexId}`);
    return ids[0]!;
  };
  const pub = (key: string) => brain.attachments.find((a) => a.location === `https://openalex.org/${key}`)!.sourceId;
  const block = (id: string) => pubkbBlockOf(brain.notes.get(id) ?? '');
  return { lib, brain, writer, openalexFetch, person, pub, block, cleanup: () => rm(lib, { recursive: true, force: true }) };
}

const W1 = () => meta('W1', [boas(1, 'A10'), ada(2)]);
const W2 = () => meta('W2', [ada(1), boas(2, 'A11')]);

// ---- addUrl and the fake brain ----------------------------------------------------

test('addUrl: added, present on this thought, and elsewhere only where TheBrain refuses a URL another thought carries', async () => {
  const brain = new FakeBrain();
  const a = brain.add({ name: 'A', kind: 1 });
  const b = brain.add({ name: 'B', kind: 1 });
  const url = 'https://openalex.org/A10';
  assert.equal(await brain.client.addUrl(BRAIN_ID, a, url, 'OpenAlex'), 'added');
  assert.equal(await brain.client.addUrl(BRAIN_ID, a, url.replace('https', 'http'), 'OpenAlex'), 'present');
  // As the local API answers: a URL another thought carries is accepted.
  assert.equal(await brain.client.addUrl(BRAIN_ID, b, url, 'OpenAlex'), 'added');
  // As TheBrain's MCP server answers: refused, and told apart from "already here".
  const c = brain.add({ name: 'C', kind: 1 });
  brain.urlsUniqueBrainWide = true;
  assert.equal(await brain.client.addUrl(BRAIN_ID, c, url, 'OpenAlex'), 'elsewhere');
  assert.equal(await brain.client.addUrl(BRAIN_ID, a, url, 'OpenAlex'), 'present');
  assert.deepEqual(brain.urlsOf(c), []);
});

// ---- The block lists every identifier ---------------------------------------------

test('entityFields: the IDs the thought carries, in the block order, a merge in progress keeping its claim', () => {
  const at = (...locs: string[]) => locs.map((location, i) => ({ id: String(i), sourceId: 't', type: 3, location }));
  const carried = at('https://openalex.org/A4', 'https://openalex.org/A3', 'https://orcid.org/0009-0002-8627-0126', 'https://openalex.org/A1');
  const current = { orcid: '0009-0002-8627-0126', openalex: 'A1, A2, A3, A4' };
  // A2 is in the block but not carried: it goes. The others keep the block's order, a new one comes last.
  assert.deepEqual(entityFields({ orcid: undefined, openalex: 'A9' }, current, [...carried, ...at('https://openalex.org/A9')], 'A'), {
    orcid: '0009-0002-8627-0126',
    openalex: 'A1, A3, A4, A9',
  });
  // A hand-merged block whose IDs are all carried, in another order, stays as it is.
  assert.deepEqual(entityFields({ orcid: undefined, openalex: undefined }, { ...current, openalex: 'A1, A3, A4' }, carried, 'A').openalex, 'A1, A3, A4');
  // While a merge is pending, the block's IDs stay even if not attached yet, and so does the merging line.
  assert.deepEqual(entityFields({ orcid: undefined, openalex: undefined }, { ...current, merging: 'x' }, carried, 'A'), {
    orcid: '0009-0002-8627-0126',
    openalex: 'A1, A2, A3, A4',
    merging: 'x',
  });
  assert.equal(noteBelowBlock('```pubkb\nopenalex: A1\n```\n\n***\n\nMet at ICALP.\n'), 'Met at ICALP.');
  assert.equal(noteBelowBlock('```pubkb\nopenalex: A1\n```\n\n---\n'), '');
});

// ---- Merging -------------------------------------------------------------------------

test('merge-persons: pending-delete, then merged once the other is deleted, then unchanged; sync finds the survivor by any ID', async () => {
  const h = await harness([W1(), W2()]);
  try {
    const keep = h.person('A10');
    const other = h.person('A11');
    const w1 = h.pub('W1');
    const w2 = h.pub('W2');
    assert.equal((await h.writer().verifyPerson(keep, P_ORCID)).result, 'verified');
    // What the human has on the other Person: a note, a tag and a link of their own.
    h.brain.notes.set(other, `${h.brain.notes.get(other)}\nMet at ICALP.\n`);
    const tag = await h.brain.client.createThought(BRAIN_ID, { name: 'Dutch', kind: 4 });
    await h.brain.client.createLink(BRAIN_ID, { thoughtIdA: other, thoughtIdB: tag, relation: 2 });
    const friend = h.brain.add({ name: 'A friend', kind: 1 });
    await h.brain.client.createLink(BRAIN_ID, { thoughtIdA: other, thoughtIdB: friend, relation: 3 });

    // Names aren't accepted, for either side.
    await assert.rejects(h.writer().mergePersons('Pieter Boas', [other]), BrainError);
    await assert.rejects(h.writer().mergePersons(keep, ['Pieter Boas']), /A name doesn't identify a person/);

    // Pass 1, by the survivor's ORCID.
    const first = await h.writer().mergePersons(P_ORCID, [other]);
    assert.equal(first.result, 'pending-delete');
    assert.equal(first.thoughtId, keep);
    assert.deepEqual([first.orcid, first.openalex, first.openalexOrcids], [P_ORCID, ['A10', 'A11'], { A10: null, A11: null }]);
    assert.deepEqual(first.toDelete, [{ thoughtId: other, name: 'Pieter Boas', orcid: null, openalex: ['A11'], works: [{ thoughtId: w2, name: 'Synthetic work W2' }] }]);
    assert.deepEqual(first.leftOnOthers, [
      { thoughtId: other, name: 'Pieter Boas', links: [{ thoughtId: friend, name: 'A friend', as: 'jump' }], tags: ['Dutch'], note: 'Met at ICALP.' },
    ]);
    // The survivor carries both IDs at once (the local API allows a URL on two thoughts), lists them in its
    // block with the pending merge, and is linked to the other's work with Authored.
    assert.ok(h.brain.urlsOf(keep).includes('OpenAlex https://openalex.org/A11'));
    assert.equal(h.block(keep), `orcid: ${P_ORCID}\nopenalex: A10, A11\nmerging: ${other}`);
    assert.equal(h.brain.linkTypeOf(keep, w2), 'Authored');
    assert.ok(h.brain.parentsOf(w2).some((p) => p.id === keep));
    // Nothing was taken off the other, and the human's part of the survivor's note is untouched.
    assert.deepEqual(h.brain.urlsOf(other), ['OpenAlex https://openalex.org/A11']);
    assert.equal(h.brain.linkTypeOf(other, w2), 'Authored');
    // The author's position stays in the Publication's block, by author ID: nothing to copy.
    assert.match(h.block(w2)!, /authors: A1 \(1\), A11 \(2\)/);

    // Between the passes, sync links no work to this person: several thoughts carry A11.
    const between = await h.writer().syncWork('W2');
    assert.ok(between.warnings.some((w) => /several thoughts carry https:\/\/openalex\.org\/A11/.test(w)));
    // Pass 1 again changes nothing.
    const writes = h.brain.client.usage.writes;
    const again = await h.writer().mergePersons(keep, [other]);
    assert.deepEqual([again.result, again.changes, h.brain.client.usage.writes], ['pending-delete', [], writes]);

    // The human deletes the other in TheBrain. Pass 2 (the survivor alone is enough) finishes.
    h.brain.remove(other);
    const second = await h.writer().mergePersons(keep, [other]);
    assert.deepEqual([second.result, second.changes, second.toDelete, second.missing], ['merged', ['note'], undefined, undefined]);
    assert.equal(h.block(keep), `orcid: ${P_ORCID}\nopenalex: A10, A11`);
    assert.deepEqual(h.brain.tagsOf(keep), ['Verified']);
    const writes2 = h.brain.client.usage.writes;
    const third = await h.writer().mergePersons(keep, [other]);
    assert.deepEqual([third.result, third.changes, h.brain.client.usage.writes], ['unchanged', [], writes2]);
    assert.match(third.note!, /Not in the brain/);

    // Sync after the merge: a work by the secondary ID links to the survivor, and one that brings a new
    // author ID with the ORCID adds it to the block, which keeps every ID.
    await writeMeta(h.lib, meta('W3', [boas(1, 'A11')]));
    await writeMeta(h.lib, meta('W4', [boas(1, 'A12', P_ORCID)]));
    const s3 = await h.writer().syncWork('W3');
    const s4 = await h.writer().syncWork('W4');
    assert.deepEqual([...s3.warnings, ...s4.warnings], []);
    assert.ok(h.brain.parentsOf(h.pub('W3')).some((p) => p.id === keep));
    assert.ok(h.brain.parentsOf(h.pub('W4')).some((p) => p.id === keep));
    assert.equal(h.brain.ofType('Person').filter((p) => p.name === 'Pieter Boas').length, 1);
    assert.equal(h.block(keep), `orcid: ${P_ORCID}\nopenalex: A10, A11, A12`);
    assert.deepEqual(parseBlock(h.block(keep)!).openalex?.split(', '), ['A10', 'A11', 'A12']);
    // verify-person's rewrite keeps the list too.
    assert.equal((await h.writer().verifyPerson(keep, P_ORCID)).result, 'exists');
    assert.equal(h.block(keep), `orcid: ${P_ORCID}\nopenalex: A10, A11, A12`);
    assert.ok(h.brain.links.some((l) => l.thoughtIdA === keep && l.thoughtIdB === w1));
  } finally {
    await h.cleanup();
  }
});

test('merge-persons: different ORCIDs, on the thoughts or in OpenAlex, are refused with no writes', async () => {
  const h = await harness([W1(), W2(), meta('W5', [boas(1, 'A20')])]);
  try {
    const keep = h.person('A10');
    const other = h.person('A11');
    const listed = h.person('A20');
    await h.writer().verifyPerson(keep, P_ORCID);
    await h.writer().verifyPerson(other, '0000-0002-8971-9171');
    const writes = h.brain.client.usage.writes;
    const notes = new Map(h.brain.notes);
    const r = await h.writer().mergePersons(keep, [other]);
    assert.equal(r.result, 'refused');
    assert.match(r.reason!, /different ORCIDs/);
    assert.deepEqual(r.orcids, [P_ORCID, '0000-0002-8971-9171']);
    // OpenAlex lists OTHER_ORCID for A20, the Person to merge in.
    const r2 = await h.writer().mergePersons(keep, [listed]);
    assert.equal(r2.result, 'refused');
    assert.match(r2.reason!, new RegExp(`OpenAlex lists a different ORCID than ${P_ORCID} for A20 \\(${OTHER_ORCID}\\)`));
    // A thought that isn't a Person.
    assert.match((await h.writer().mergePersons(keep, [h.pub('W1')])).reason!, /isn't a Person thought/);
    assert.equal(h.brain.client.usage.writes, writes);
    assert.deepEqual(h.brain.notes, notes);
    assert.ok(!h.brain.urlsOf(keep).some((u) => /A11|A20/.test(u)));
  } finally {
    await h.cleanup();
  }
});

test('merge-persons --ids: claims author IDs with no Person; refuses one OpenAlex lacks or another Person carries', async () => {
  const h = await harness([W1()]);
  try {
    const keep = h.person('A10');
    const adaId = h.person('A1');
    const r = await h.writer().mergePersons(keep, [], ['A12', 'https://openalex.org/A13']);
    assert.deepEqual([r.result, r.openalex, r.changes], ['merged', ['A10', 'A12', 'A13'], ['attachment OpenAlex A12', 'attachment OpenAlex A13', 'note']]);
    assert.equal(h.block(keep), 'openalex: A10, A12, A13');
    assert.equal((await h.writer().mergePersons(keep, [], ['A12'])).result, 'unchanged');

    const writes = h.brain.client.usage.writes;
    const missing = await h.writer().mergePersons(keep, [], ['A99']);
    assert.deepEqual([missing.result, missing.reason], ['refused', 'OpenAlex has no author A99. Nothing was changed.']);
    // A1 is on Ada's Person: claiming it would be a merge, so it's refused and that thought named.
    const taken = await h.writer().mergePersons(keep, [], ['A12', 'A1']);
    assert.equal(taken.result, 'refused');
    assert.match(taken.reason!, new RegExp(`A1 is already on Ada Lovelace \\(${adaId}\\)\\. Claiming it would be a merge`));
    assert.equal(h.brain.client.usage.writes, writes);
    assert.equal(h.block(keep), 'openalex: A10, A12, A13');
  } finally {
    await h.cleanup();
  }
});

test('merge-persons where TheBrain refuses a URL another thought carries: the IDs move in the second pass', async () => {
  const h = await harness([W1(), W2()]);
  try {
    h.brain.urlsUniqueBrainWide = true;
    const keep = h.person('A10');
    const other = h.person('A11');
    const first = await h.writer().mergePersons(keep, [other]);
    assert.equal(first.result, 'pending-delete');
    assert.ok(first.warnings.some((w) => /A11 wasn't attached yet/.test(w)));
    assert.deepEqual(h.brain.urlsOf(keep), ['OpenAlex https://openalex.org/A10']);
    // The block keeps the claim while the merge is pending.
    assert.equal(h.block(keep), `openalex: A10, A11\nmerging: ${other}`);
    h.brain.remove(other);
    const second = await h.writer().mergePersons(keep);
    assert.deepEqual([second.result, second.changes], ['merged', ['attachment OpenAlex A11', 'note']]);
    assert.equal(h.block(keep), 'openalex: A10, A11');
    assert.equal((await h.writer().mergePersons(keep)).result, 'unchanged');
  } finally {
    await h.cleanup();
  }
});
