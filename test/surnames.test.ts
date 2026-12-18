// Surnames: the guess from a display name, the ORCID client and its cache, and the library backfill.

import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BrainWriter, pubkbBlockOf } from '../src/core/brain.ts';
import { ensureLibraryDirs, libraryPaths } from '../src/core/library.ts';
import { readMeta, type WorkMeta, writeMeta } from '../src/core/meta.ts';
import { firstAuthorLabel, guessSurname, librarySurnames, OrcidClient, sortableName, spelledAsName, withSurnames } from '../src/core/surnames.ts';
import { FakeBrain } from './fake-brain.ts';
import { BRAIN_ID, fakeFetch, json, refused } from './helpers.ts';

const SPJ = '0000-0002-6085-1435';
const CSC = '0000-0002-4360-6016';
const HIDDEN = '0000-0001-0000-0001';
const GONE = '0000-0001-0000-0002';

/** ORCID's public API, for four iDs: two public names, one private, one unknown. */
function orcidApi() {
  return fakeFetch((url) => {
    const id = /v3\.0\/([\dX-]+)\/personal-details$/.exec(url.pathname)?.[1];
    if (id === SPJ) return json(200, { name: { 'given-names': { value: 'Simon' }, 'family-name': { value: 'Peyton Jones' } } });
    if (id === CSC) return json(200, { name: { 'given-names': { value: 'Claudio' }, 'family-name': { value: 'Sacerdoti Coen' } } });
    if (id === HIDDEN) return json(200, { name: null });
    return json(404, { 'response-code': 404 });
  });
}

async function tempDir(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pubkb-surnames-'));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('guessSurname: the last word, or from a particle on; a suffix set aside', () => {
  assert.equal(guessSurname('Robert Endre Tarjan'), 'Tarjan');
  assert.equal(guessSurname('Manuel M. T. Chakravarty'), 'Chakravarty');
  assert.equal(guessSurname('Peter van Emde Boas'), 'van Emde Boas');
  assert.equal(guessSurname('Ugo Dal Lago'), 'Dal Lago');
  assert.equal(guessSurname('Amir M. Ben-Amram'), 'Ben-Amram');
  assert.equal(guessSurname('Guy L. Steele Jr.'), 'Steele');
  assert.equal(guessSurname('Knuth, Donald E.'), 'Knuth');
  assert.equal(guessSurname('Plato'), 'Plato');
  assert.equal(guessSurname('  '), undefined);
  // A guess can't know a two-word family name without a particle: that's what ORCID is for.
  assert.equal(guessSurname('Simon Peyton Jones'), 'Jones');
});

test("spelledAsName: ORCID's family name in the display name's spelling, when the name has it", () => {
  assert.equal(spelledAsName('asperti', 'Andrea Asperti'), 'Asperti');
  assert.equal(spelledAsName('Simon', 'Janoš Šimon'), 'Šimon');
  assert.equal(spelledAsName('peyton jones', 'Simon Peyton Jones'), 'Peyton Jones');
  assert.equal(spelledAsName('Magliocca', 'Magliocca, Francesco'), 'Magliocca');
  // Not in the name (a married name, say): ORCID's, as given.
  assert.equal(spelledAsName('Smith', 'Jane Doe'), 'Smith');
});

test('OrcidClient: reads the family name, caches every answer, and caches no failure', async () => {
  const t = await tempDir();
  try {
    const api = orcidApi();
    const orcid = new OrcidClient({ cacheDir: t.dir, fetch: api, minIntervalMs: 0 });
    assert.deepEqual(await orcid.name(SPJ), { given: 'Simon', family: 'Peyton Jones' });
    assert.deepEqual(await orcid.name(HIDDEN), {});
    assert.deepEqual(await orcid.name(GONE), {});
    assert.equal(api.calls.length, 3);
    assert.equal(api.calls[0]!.url, `https://pub.orcid.org/v3.0/${SPJ}/personal-details`);

    // From the cache, the private and unknown records included: no second request.
    assert.deepEqual(await orcid.name(SPJ), { given: 'Simon', family: 'Peyton Jones' });
    assert.deepEqual(await orcid.name(GONE), {});
    assert.equal(api.calls.length, 3);
    assert.equal(orcid.requests, 3);

    // Unreachable: an error, and nothing cached.
    const down = new OrcidClient({ cacheDir: t.dir, fetch: fakeFetch(() => refused()), minIntervalMs: 0 });
    await assert.rejects(down.name(CSC), /fetch failed/);
    assert.ok(!(await readdir(t.dir)).includes(`${CSC}.json`));
  } finally {
    await t.cleanup();
  }
});

test("withSurnames: ORCID's family name, else a guess; an ORCID surname survives when ORCID can't be asked", async () => {
  const t = await tempDir();
  try {
    const orcid = new OrcidClient({ cacheDir: t.dir, fetch: orcidApi(), minIntervalMs: 0 });
    const authors = [
      { position: 1, name: 'Simon Peyton Jones', orcid: SPJ, openalex: 'A1' },
      { position: 2, name: 'Hidden Person', orcid: HIDDEN },
      { position: 3, name: 'Ugo Dal Lago', openalex: 'A3' },
    ];
    const r = await withSurnames(authors, orcid);
    assert.deepEqual(
      r.authors.map((a) => [a.surname, a.surnameFrom]),
      [['Peyton Jones', 'orcid'], ['Person', 'guess'], ['Dal Lago', 'guess']],
    );
    assert.equal(r.changed, 3);
    assert.deepEqual(r.warnings, []);
    assert.equal((await withSurnames(r.authors, orcid)).changed, 0, 'a second pass changes nothing');

    // Rebuilt from OpenAlex (no surnames), with no client: the meta file's ORCID surname is kept.
    const kept = await withSurnames(authors, undefined, r.authors);
    assert.equal(kept.authors[0]!.surname, 'Peyton Jones');
    assert.equal(kept.authors[0]!.surnameFrom, 'orcid');

    // ORCID unreachable: a warning, and the author keeps what they had.
    const down = new OrcidClient({ cacheDir: path.join(t.dir, 'empty'), fetch: fakeFetch(() => refused()), minIntervalMs: 0 });
    const offline = await withSurnames([{ name: 'Claudio Sacerdoti Coen', orcid: CSC }], down);
    assert.equal(offline.authors[0]!.surname, 'Coen');
    assert.equal(offline.authors[0]!.surnameFrom, 'guess');
    assert.match(offline.warnings[0]!, /couldn't ask ORCID for 0000-0002-4360-6016/);
  } finally {
    await t.cleanup();
  }
});

test('firstAuthorLabel: the first author by position, with "et al." when there are more', () => {
  assert.equal(firstAuthorLabel([{ position: 1, name: 'Simon Peyton Jones', surname: 'Peyton Jones', surnameFrom: 'orcid' }]), 'Peyton Jones');
  assert.equal(
    firstAuthorLabel([
      { position: 2, name: 'Ugo Dal Lago' },
      { position: 1, name: 'Claudio Sacerdoti Coen', surname: 'Sacerdoti Coen', surnameFrom: 'orcid' },
    ]),
    'Sacerdoti Coen et al.',
  );
  assert.equal(firstAuthorLabel([{ position: 1, name: 'Ugo Dal Lago' }]), 'Dal Lago', 'no surname yet: guessed on the spot');
  assert.equal(firstAuthorLabel([]), undefined);
});

test('sortableName: the given names in parentheses, before the surname; nothing when the name has no such split', () => {
  assert.equal(sortableName('Simon Peyton Jones', 'Peyton Jones'), '(Simon) Peyton Jones');
  assert.equal(sortableName('Robert Endre Tarjan', 'Tarjan'), '(Robert Endre) Tarjan');
  assert.equal(sortableName('Peter van Emde Boas', 'van Emde Boas'), '(Peter) van Emde Boas');
  assert.equal(sortableName('Guy L. Steele Jr.', 'Steele'), '(Guy L.) Steele Jr.', 'a suffix stays after the surname');
  assert.equal(sortableName('Peyton Jones, Simon', 'Peyton Jones'), '(Simon) Peyton Jones');
  assert.equal(sortableName('Šimon Peyton jones', 'Peyton Jones'), '(Šimon) Peyton jones', 'matched ignoring case and accents; spelled as the name has it');
  // Idempotent: a name already in this form is returned as it is.
  assert.equal(sortableName('(Simon) Peyton Jones', 'Peyton Jones'), '(Simon) Peyton Jones');
  assert.equal(sortableName(sortableName('Ugo Dal Lago', 'Dal Lago')!, 'Dal Lago'), '(Ugo) Dal Lago');
  // No given names, or the surname isn't in the name: nothing to do.
  assert.equal(sortableName('Plato', 'Plato'), undefined);
  assert.equal(sortableName('Simon Peyton Jones', 'Marlow'), undefined);
  assert.equal(sortableName('Simon Peyton Jones', undefined), undefined);
});

test('librarySurnames: fills the meta files, then each Person block, once; a second run writes nothing', async () => {
  const lib = await mkdtemp(path.join(tmpdir(), 'pubkb-surnames-lib-'));
  try {
    await ensureLibraryDirs(lib);
    const work = (key: string, authors: NonNullable<WorkMeta['authors']>): WorkMeta => ({
      key,
      aliases: [],
      status: 'verified',
      ids: { openalex: key },
      title: `Work ${key}`,
      year: 2020,
      authors,
      references: [],
    });
    const spj = { name: 'Simon Peyton Jones', openalex: 'A1', orcid: SPJ };
    const csc = { name: 'Claudio Sacerdoti Coen', openalex: 'A2', orcid: CSC };
    await writeMeta(lib, work('W1', [{ position: 1, ...spj }, { position: 2, ...csc }]));
    await writeMeta(lib, work('W2', [{ position: 1, ...csc }, { position: 2, name: 'Ugo Dal Lago', openalex: 'A3' }]));

    const brain = new FakeBrain();
    const writer = () => new BrainWriter({ client: brain.client, brainId: BRAIN_ID, libraryDir: lib, config: { port: 8780, publicAbstracts: 'none' } });
    await writer().syncWork('W1');
    await writer().syncWork('W2');
    const api = orcidApi();
    const orcid = () => new OrcidClient({ cacheDir: libraryPaths(lib).orcidCache, fetch: api, minIntervalMs: 0 });

    const r = await librarySurnames(lib, orcid(), writer());
    assert.deepEqual(r.authors, { total: 4, orcid: 3, guess: 1, none: 0 });
    assert.equal(r.worksChanged, 2);
    assert.equal(r.orcidRequests, 2, 'one request per ORCID, not per authorship');
    assert.deepEqual(r.persons, {
      updated: 3,
      unchanged: 0,
      none: 0,
      ambiguous: [],
      renamed: [
        { from: 'Simon Peyton Jones', to: '(Simon) Peyton Jones' },
        { from: 'Claudio Sacerdoti Coen', to: '(Claudio) Sacerdoti Coen' },
        { from: 'Ugo Dal Lago', to: '(Ugo) Dal Lago' },
      ],
      kept: [],
    });
    assert.deepEqual(
      (await readMeta(lib, 'W2')).authors!.map((a) => [a.name, a.surname, a.surnameFrom]),
      [
        ['Claudio Sacerdoti Coen', 'Sacerdoti Coen', 'orcid'],
        ['Ugo Dal Lago', 'Dal Lago', 'guess'],
      ],
    );
    const person = brain.byName('(Claudio) Sacerdoti Coen', 1)[0]!.id;
    assert.equal(pubkbBlockOf(brain.notes.get(person)!), `orcid: ${CSC}\nopenalex: A2\nsurname: Sacerdoti Coen\nsurname_from: orcid`);

    const writes = brain.client.usage.writes;
    const again = await librarySurnames(lib, orcid(), writer());
    assert.equal(again.worksChanged, 0);
    assert.equal(again.orcidRequests, 0);
    assert.deepEqual(again.persons, { updated: 0, unchanged: 3, none: 0, ambiguous: [], renamed: [], kept: [] });
    assert.equal(brain.client.usage.writes, writes, 'idempotent: nothing renamed or written twice');
    assert.deepEqual(brain.ofType('Person').map((p) => p.name).sort(), ['(Claudio) Sacerdoti Coen', '(Simon) Peyton Jones', '(Ugo) Dal Lago']);

    // A name the human gave a Person is theirs: reported, never renamed.
    const ugo = brain.byName('(Ugo) Dal Lago', 1)[0]!.id;
    brain.thoughts.get(ugo)!.name = 'Ugo Dal Lago (Bologna)';
    const hand = await librarySurnames(lib, orcid(), writer());
    assert.deepEqual(hand.persons?.renamed, []);
    assert.deepEqual(hand.persons?.kept, ['Ugo Dal Lago (Bologna)']);
    assert.equal(brain.thoughts.get(ugo)!.name, 'Ugo Dal Lago (Bologna)');

    // A Person made after the backfill gets the surname in its block at sync.
    await writeMeta(lib, work('W3', [{ position: 1, name: 'Ada Lovelace', openalex: 'A9', surname: 'Lovelace', surnameFrom: 'guess' }]));
    await writer().syncWork('W3');
    const ada = brain.byName('(Ada) Lovelace', 1)[0]!.id;
    assert.match(pubkbBlockOf(brain.notes.get(ada)!)!, /surname: Lovelace\nsurname_from: guess/, 'and the sortable name, at creation');
  } finally {
    await rm(lib, { recursive: true, force: true });
  }
});
