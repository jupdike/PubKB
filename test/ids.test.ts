import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  arxivDoi,
  likelySameWork,
  normalizeArxiv,
  normalizeDoi,
  normalizeOpenAlexId,
  normalizeOrcid,
  normalizeTitle,
  parseHal,
  parseWorkRef,
} from '../src/core/ids.ts';

test('OpenAlex IDs: bare, lower case and URL forms; the prefix must match', () => {
  assert.equal(normalizeOpenAlexId('W2741809807', 'W'), 'W2741809807');
  assert.equal(normalizeOpenAlexId('w2741809807', 'W'), 'W2741809807');
  assert.equal(normalizeOpenAlexId('https://openalex.org/W2741809807', 'W'), 'W2741809807');
  assert.equal(normalizeOpenAlexId('https://api.openalex.org/works/W2741809807', 'W'), 'W2741809807');
  assert.equal(normalizeOpenAlexId('A5023888391', 'W'), undefined);
  assert.equal(normalizeOpenAlexId('A5023888391', 'A'), 'A5023888391');
  assert.equal(normalizeOpenAlexId('W', 'W'), undefined);
});

test('DOIs: prefixes stripped, lower case', () => {
  assert.equal(normalizeDoi('10.7717/peerj.4375'), '10.7717/peerj.4375');
  assert.equal(normalizeDoi('https://doi.org/10.1109/MCSE.2011.37'), '10.1109/mcse.2011.37');
  assert.equal(normalizeDoi('http://dx.doi.org/10.7717/peerj.4375'), '10.7717/peerj.4375');
  assert.equal(normalizeDoi('doi:10.7717/peerj.4375'), '10.7717/peerj.4375');
  assert.equal(normalizeDoi('DOI: 10.7717/peerj.4375'), '10.7717/peerj.4375');
  assert.equal(normalizeDoi('11.7717/peerj.4375'), undefined);
  assert.equal(normalizeDoi('peerj.4375'), undefined);
});

test('arXiv IDs: version dropped, every form accepted', () => {
  for (const form of [
    '1706.03762',
    '1706.03762v5',
    'arXiv:1706.03762v1',
    'https://arxiv.org/abs/1706.03762v7',
    'https://arxiv.org/pdf/1706.03762v7.pdf',
    '10.48550/arXiv.1706.03762',
    'https://doi.org/10.48550/ARXIV.1706.03762',
  ]) {
    assert.equal(normalizeArxiv(form), '1706.03762', form);
  }
  assert.equal(normalizeArxiv('0704.0001'), '0704.0001');
  assert.equal(normalizeArxiv('2305.18290'), '2305.18290');
  assert.equal(normalizeArxiv('hep-th/9711200v3'), 'hep-th/9711200');
  assert.equal(normalizeArxiv('arXiv:math.ag/0309136'), 'math.AG/0309136');
  assert.equal(normalizeArxiv('10.7717/peerj.4375'), undefined);
  assert.equal(normalizeArxiv('1706.0376'), undefined);
  assert.equal(arxivDoi('1706.03762'), '10.48550/arxiv.1706.03762');
});

test('ORCIDs: URL or bare, check digit verified', () => {
  assert.equal(normalizeOrcid('0000-0002-1825-0097'), '0000-0002-1825-0097');
  assert.equal(normalizeOrcid('https://orcid.org/0000-0002-1694-233x'), '0000-0002-1694-233X');
  assert.equal(normalizeOrcid('0000-0002-1825-0098'), undefined);
  assert.equal(normalizeOrcid('0000-0002-1825'), undefined);
});

test('work references are read in the documented order', () => {
  assert.deepEqual(parseWorkRef('W2741809807'), { kind: 'openalex', id: 'W2741809807' });
  assert.deepEqual(parseWorkRef('https://doi.org/10.7717/peerj.4375'), { kind: 'doi', doi: '10.7717/peerj.4375' });
  // An arXiv DOI is read as the arXiv ID, so both forms share one cache entry.
  assert.deepEqual(parseWorkRef('10.48550/arXiv.1706.03762'), { kind: 'arxiv', id: '1706.03762' });
  assert.deepEqual(parseWorkRef('arXiv:1706.03762v2'), { kind: 'arxiv', id: '1706.03762' });
  assert.equal(parseWorkRef('Attention Is All You Need'), undefined);
});

test('titles normalize away case, accents, markup and punctuation', () => {
  assert.equal(normalizeTitle('  Attention Is All You Need! '), 'attention is all you need');
  assert.equal(normalizeTitle('Über <i>p</i>-adic   Gödel—numbers'), 'uber p adic godel numbers');
});

test('HAL IDs: bare, versioned and URL forms; kept without the version', () => {
  assert.deepEqual(parseHal('hal-00637048'), { id: 'hal-00637048' });
  assert.deepEqual(parseHal('hal-00637048v1'), { id: 'hal-00637048', version: 1 });
  assert.deepEqual(parseHal('https://hal.science/hal-00637048v1'), { id: 'hal-00637048', version: 1 });
  assert.deepEqual(parseHal('https://hal.science/hal-00637048/document'), { id: 'hal-00637048' });
  assert.deepEqual(parseHal('https://hal.archives-ouvertes.fr/hal-00637048v2/'), { id: 'hal-00637048', version: 2 });
  assert.deepEqual(parseHal('https://theses.hal.science/tel-01234567'), { id: 'tel-01234567' });
  assert.deepEqual(parseHal('HAL-LIRMM-00123456'), { id: 'hal-lirmm-00123456' });
  for (const bad of ['hal-0063704', 'https://example.org/hal-00637048', '10.1145/2103656.2103713', 'W4241544125', 'hal00637048']) {
    assert.equal(parseHal(bad), undefined, bad);
  }
  // Not an OpenAlex reference: ingest's --id never sends it there.
  assert.equal(parseWorkRef('hal-00637048'), undefined);
});

test('likelySameWork: identical normalized title and a shared author (ID, or surname)', () => {
  const a = { title: 'A Unified Approach to Fully Lazy Sharing', authors: [{ openalex: 'A1', name: 'Thibaut Balabonski' }] };
  assert.ok(likelySameWork(a, { title: 'A unified approach to fully lazy sharing.', authors: [{ openalex: 'A1' }] }));
  assert.ok(likelySameWork(a, { title: 'A unified approach to fully lazy sharing', authors: [{ openalex: 'A9', name: 'T. Balabonski' }] }), 'by surname');
  assert.ok(!likelySameWork(a, { title: 'A unified approach to fully lazy sharing', authors: [{ openalex: 'A9', name: 'Someone Else' }] }), 'no shared author');
  assert.ok(!likelySameWork(a, { title: 'Fully lazy sharing, unified', authors: [{ openalex: 'A1' }] }), 'another title');
  assert.ok(!likelySameWork({ authors: a.authors }, { authors: a.authors }), 'no titles');
  assert.ok(!likelySameWork(a, { title: a.title }), 'no authors');
});
