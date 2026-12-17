import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  beforeReferences,
  clipAbstract,
  doisIn,
  findIdentifiers,
  guessTitle,
  joinSpacedLetters,
  metadataDois,
  splitPages,
  textUsable,
  titleOnPage,
} from '../src/core/identify.ts';
import { decideVersion } from '../src/core/ingest.ts';
import type { Work } from '../src/core/openalex.ts';
import { scramble } from './helpers.ts';

test('splitPages splits on form feeds and drops the empty tail', () => {
  assert.deepEqual(splitPages('one\ftwo\f'), ['one', 'two']);
  assert.deepEqual(splitPages('only'), ['only']);
});

test('beforeReferences cuts at the references heading', () => {
  assert.equal(beforeReferences('Body text\nReferences\n[1] doi:10.1/x'), 'Body text\n');
  assert.equal(beforeReferences('Body\n  7. Bibliography  \n[1] x'), 'Body\n');
  assert.equal(beforeReferences('We cite references below.\n[1] x'), 'We cite references below.\n[1] x');
});

test('doisIn trims trailing punctuation but keeps balanced parentheses', () => {
  assert.deepEqual(doisIn('see doi:10.1000/ABC.123. And (https://doi.org/10.1000/x(2)y), 10.1000/z;'), [
    '10.1000/abc.123',
    '10.1000/x(2)y',
    '10.1000/z',
  ]);
});

test('findIdentifiers prefers the arXiv stamp, then metadata, then page 1, and ignores the reference list', () => {
  const ids = findIdentifiers(
    [
      { page: 1, text: 'arXiv:2101.00001v2 [cs.LG] 3 Feb 2021\nA Title\nPublished as doi:10.5555/own.1\nsee arXiv:1801.00002' },
      { page: 2, text: 'More text, doi 10.5555/page2\nReferences\n[1] doi:10.9999/cited.1 arXiv:1901.00003' },
    ],
    { info: { Subject: 'J. Synth. 2021, doi:10.5555/meta.1' } },
  );
  assert.deepEqual(
    ids.map((c) => [c.kind === 'arxiv' ? c.id : c.doi, c.from]),
    [
      ['2101.00001', 'arXiv stamp on page 1'],
      ['10.5555/meta.1', 'DOI in the PDF metadata'],
      ['10.5555/own.1', 'DOI on page 1'],
      ['1801.00002', 'arXiv ID on page 1'],
      ['10.5555/page2', 'DOI on page 2'],
    ],
  );
  assert.equal(ids[0]!.kind === 'arxiv' && ids[0]!.version, 2);
});

test("findIdentifiers marks arXiv's dated margin stamp, alone on its line, and nothing like it", () => {
  const stamp = (text: string) => findIdentifiers([{ page: 1, text }]).find((c) => c.from === 'arXiv stamp on page 1');
  const margin = (text: string) => {
    const c = stamp(text);
    return c?.kind === 'arxiv' && c.marginStamp === true;
  };
  // As pdftotext -layout prints the rotated stamp: indented, alone on its line.
  assert.equal(margin('Модели вычислений\n\n         arXiv:1304.1309v2 [cs.LO] 5 Apr 2013\nАннотация'), true);
  assert.equal(margin('arXiv:hep-th/9711200v2 [hep-th] 18 Nov 1997'), true);
  // A stamp-like reference counts as a stamp candidate, but not as the margin stamp.
  assert.ok(stamp('[3] B. Other, arXiv:1304.1309 [cs.LO], 2013.'));
  assert.equal(margin('[3] B. Other, arXiv:1304.1309 [cs.LO], 2013.'), false);
  assert.equal(margin('arXiv:1304.1309 [cs.LO]'), false, 'undated');
  assert.equal(margin('see arXiv:1304.1309v2 [cs.LO] 5 Apr 2013'), false, 'not alone on its line');
});

test('an arXiv DOI counts as an arXiv ID', () => {
  const ids = findIdentifiers([{ page: 1, text: 'https://doi.org/10.48550/arXiv.2101.00001' }]);
  assert.deepEqual(ids, [{ kind: 'arxiv', id: '2101.00001', from: 'DOI on page 1' }]);
});

test('metadataDois reads the information dictionary and XMP', () => {
  assert.deepEqual(
    metadataDois({ info: { doi: '10.1000/A', Title: 'x' }, xmp: '<x><prism:doi>10.1000/b</prism:doi><dc:title>t</dc:title></x>' }),
    ['10.1000/a', '10.1000/b'],
  );
});

test('titleOnPage matches exactly, by words, or not at all', () => {
  const page = 'arXiv:2101.00001\nA Synthetic Study of Imag-\ninary Graphs\nAda Lovelace';
  assert.equal(titleOnPage('A synthetic study of imaginary graphs', page), 'exact');
  assert.equal(titleOnPage('A Synthetic Study of Imaginary Graphs with $x^2$ Edges', 'A Synthetic Study of Imaginary Graphs with x2 Edges'), 'words');
  assert.equal(titleOnPage('Completely Different Paper About Trees', page), false);
  // Not part of a longer word.
  assert.equal(titleOnPage('Graph', 'Graphs everywhere'), false);
});

test('guessTitle uses a plausible Title field, else the first title-like line', () => {
  assert.equal(guessTitle('x', { info: { Title: 'A Synthetic Study of Graphs' } }), 'A Synthetic Study of Graphs');
  const page = 'arXiv:2101.00001v1 [cs.LG]\nJournal of Things, vol. 3\nA Synthetic Study of Graphs\nAda Lovelace';
  assert.equal(guessTitle(page, { info: { Title: 'paper.dvi' } }), 'A Synthetic Study of Graphs');
  assert.equal(guessTitle(page, { info: { Title: 'Microsoft Word - draft3.docx' } }), 'A Synthetic Study of Graphs');
});

test('joinSpacedLetters closes up letter-spaced words only', () => {
  assert.equal(joinSpacedLetters('Imaginary G r a p h s of Things'), 'Imaginary Graphs of Things');
  assert.equal(joinSpacedLetters('a b and x y z'), 'a b and x y z');
});

test('guessTitle and titleOnPage read a letter-spaced title broken across lines', () => {
  // As OCR gives a scanned page: a spaced-out word, the title's second line in lower case.
  const page = 'Imaginary G r a p h s\nof the Second Kind\nA D A L O V E L A C E\n\n[An editorial note on 1hese graphs.]';
  assert.equal(guessTitle(page), 'Imaginary Graphs of the Second Kind');
  assert.equal(titleOnPage('Imaginary graphs of the second kind', page), 'exact');
});

test('clipAbstract takes the block between Abstract and the first heading', () => {
  const text = [
    'A Synthetic Study',
    'Ada Lovelace',
    'Abstract',
    'We study imaginary graphs that exist only in test suites. They are',
    'remarkably well-behaved and entirely uninterest-',
    'ing.',
    '',
    'A second paragraph of the abstract.',
    '1 Introduction',
    'Body.',
  ].join('\n');
  assert.equal(
    clipAbstract(text),
    'We study imaginary graphs that exist only in test suites. They are remarkably well-behaved and entirely uninteresting.\n\nA second paragraph of the abstract.',
  );
  assert.equal(
    clipAbstract('Abstract. We prove that run-in abstracts are clipped too, up to the keywords.\nKeywords: tests\nBody'),
    'We prove that run-in abstracts are clipped too, up to the keywords.',
  );
  // ACM's classification line ends the abstract (Eurographics papers have no keywords line).
  assert.equal(
    clipAbstract('Abstract\nWe synthesize textures from patches and pixels, carefully.\nCategories and Subject Descriptors (according to ACM CCS): I.3.7\n1. Introduction'),
    'We synthesize textures from patches and pixels, carefully.',
  );
  // LIPIcs: the stamp lands mid-abstract in layout mode, and the ACM classification line ends it.
  assert.equal(
    clipAbstract(
      'Abstract\nWe refine an earlier result by introducing a machine and proving that\n\n\narXiv:2405.00001v2 [cs.LO] 14 May 2024\n   it runs within a linear overhead.\n\n2012 ACM Subject Classification Theory of computation\n1 Introduction',
    ),
    'We refine an earlier result by introducing a machine and proving that it runs within a linear overhead.',
  );
  // A title that starts with "Abstract" is not the abstract.
  assert.equal(clipAbstract('Abstract Interpretation of Programs\nAda\n1 Introduction'), undefined);
  // No end in sight.
  assert.equal(clipAbstract(`Abstract\n${'word '.repeat(2000)}`), undefined);
});

test('textUsable rejects near-empty and garbled text', () => {
  assert.equal(textUsable('A real paper. '.repeat(20)), true);
  assert.equal(textUsable('\f\f  \n'), false);
  assert.equal(textUsable('#$%^&*()!@'.repeat(30)), false);
  assert.equal(textUsable('�'.repeat(50) + 'abc'.repeat(30)), false);
  // Fonts pdftotext can't decode: letters, but not words.
  assert.equal(textUsable(scramble('A standard method for securing untrusted code is code rewriting. '.repeat(10))), false);
  // Math-heavy prose, and text with no case, still pass.
  assert.equal(textUsable('Let f(x) = x^2 + 1, so that f\'(x) = 2x for all x ∈ R. Then the map is proper. '.repeat(10)), true);
  assert.equal(textUsable('本文提出一种新的方法 用于验证不可信的二进制代码 '.repeat(10)), true);
});

const preprintOnly: Work = {
  id: 'https://openalex.org/W1',
  type: 'preprint',
  locations: [{ source: { id: 'https://openalex.org/S2', type: 'repository' }, is_published: false }],
};
const published: Work = {
  id: 'https://openalex.org/W2',
  type: 'article',
  doi: 'https://doi.org/10.5555/Own.1',
  locations: [{ source: { id: 'https://openalex.org/S1', type: 'journal' }, is_published: true, doi: 'https://doi.org/10.5555/own.1' }],
};

test('decideVersion reads the version off page 1', () => {
  assert.deepEqual(decideVersion([{ kind: 'arxiv', id: '2101.00001', version: 2, from: 'arXiv stamp on page 1' }], published), {
    version: 'preprint',
    from: 'arXiv stamp on page 1 (arXiv:2101.00001v2)',
  });
  assert.deepEqual(decideVersion([{ kind: 'doi', doi: '10.5555/own.1', from: 'DOI on page 1' }], published), {
    version: 'published',
    from: 'the published DOI 10.5555/own.1 is printed on page 1',
  });
  assert.equal(decideVersion([{ kind: 'doi', doi: '10.5555/own.1', from: 'DOI on page 2' }], published).version, undefined);
  assert.equal(decideVersion([], preprintOnly).version, 'preprint');
  assert.match(decideVersion([], published).from, /^not determined/);
});
