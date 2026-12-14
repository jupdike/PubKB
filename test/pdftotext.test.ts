import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { extractText, popplerVersion } from '../src/core/pdftotext.ts';
import { makePdf } from '../src/core/synthetic-pdf.ts';

const version = await popplerVersion();
const skip = version ? false : 'pdftotext is not installed';

test('synthetic PDFs are well-formed', () => {
  const pdf = makePdf({ pages: [['Hello (world)'], ['Page two']] }).toString('latin1');
  assert.ok(pdf.startsWith('%PDF-1.4\n'));
  assert.ok(pdf.endsWith('%%EOF\n'));
  assert.match(pdf, /\/Count 2/);
  assert.match(pdf, /\(Hello \\\(world\\\)\) Tj/);
  // startxref must point at the xref table.
  const at = Number(/startxref\n(\d+)/.exec(pdf)?.[1]);
  assert.equal(pdf.slice(at, at + 4), 'xref');
  assert.throws(() => makePdf({ pages: [['café']] }), /printable ASCII/);
});

test('pdftotext reads a synthetic multi-page PDF', { skip }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pubkb-pdf-'));
  try {
    const pdf = path.join(dir, '-starts-with-dash.pdf');
    await writeFile(pdf, makePdf({ pages: [['A Synthetic Paper', 'Abstract', 'We prove nothing.'], ['1 Introduction']] }));

    const text = await extractText('pdftotext -layout', pdf);
    assert.match(text, /A Synthetic Paper/);
    assert.match(text, /We prove nothing\./);
    assert.match(text, /\f/, 'pages are separated by form feeds');

    const out = path.join(dir, 'out.txt');
    await extractText('pdftotext', pdf, out);
    assert.match(await readFile(out, 'utf8'), /1 Introduction/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rejects unknown extraction settings', async () => {
  await assert.rejects(extractText('pdftotext -layout; rm -rf ~', '/x.pdf'), /Unknown textExtraction/);
});
