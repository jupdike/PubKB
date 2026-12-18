// The citation chart: the skeleton, the labels, the layout file and the cache.

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chartDot, chartGraph, chartPage, citationChart, graphvizPath, graphvizVersion, transitiveReduction, withHoverReveal } from '../src/core/chart.ts';
import { ensureLibraryDirs } from '../src/core/library.ts';
import { readMeta, type WorkMeta, writeMeta } from '../src/core/meta.ts';
import { thoughtLink } from '../src/core/urls.ts';

const noGraphviz = (await graphvizVersion()) ? false : 'Graphviz is not installed';

test('transitiveReduction: drops a citation a longer path implies, keeps the rest, and copes with a cycle', () => {
  const kept = transitiveReduction([
    ['C', 'B'],
    ['B', 'A'],
    ['C', 'A'], // C → B → A
    ['D', 'A'],
  ]);
  assert.deepEqual([...kept].sort(), ['B A', 'C B', 'D A']);
  // Two works citing each other: neither citation is implied by the other.
  assert.deepEqual([...transitiveReduction([['X', 'Y'], ['Y', 'X']])].sort(), ['X Y', 'Y X']);
});

test('thoughtLink: the brain:// link TheBrain itself writes for a thought', () => {
  // As TheBrain's own tools give it for this thought.
  assert.equal(
    thoughtLink('267c47a6-f4dc-4daa-8632-51d0a8156514', '124d0717-e998-4d46-818f-78b655a8742d', 'Distilling abstract machines'),
    'brain://api.thebrain.com/pkd8Jtz0qk2GMlHQqBVlFA/FwdNEpjpRk2Bj3i2Vah0LQ/DistillingAbstractMachines',
  );
  assert.throws(() => thoughtLink('not-a-guid', '124d0717-e998-4d46-818f-78b655a8742d'), /Not a GUID/);
});

async function library(): Promise<{ lib: string; cleanup: () => Promise<void> }> {
  const lib = await mkdtemp(path.join(tmpdir(), 'pubkb-chart-'));
  await ensureLibraryDirs(lib);
  const work = (key: string, year: number, references: string[], authors: WorkMeta['authors'], extra: Partial<WorkMeta> = {}): WorkMeta => ({
    key, aliases: [], status: 'verified', ids: { openalex: key }, title: `Work ${key}`, year, authors, references, ...extra,
  });
  const spj = { name: 'Simon Peyton Jones', surname: 'Peyton Jones', surnameFrom: 'orcid' as const, openalex: 'A1' };
  await writeMeta(lib, work('W1', 1990, [], [{ position: 1, ...spj }]));
  // W2 cites W1 by an alias of W1's (another record of it).
  await writeMeta(lib, { ...(await readMeta(lib, 'W1')), aliases: ['W11'] });
  await writeMeta(lib, work('W2', 2000, ['W11'], [{ position: 2, name: 'Ugo Dal Lago' }, { position: 1, ...spj }]));
  await writeMeta(lib, work('W3', 2010, ['W1', 'W2', 'W999'], [{ position: 1, name: 'Ada Lovelace' }]));
  await writeMeta(lib, work('W4', 2005, [], []));
  return { lib, cleanup: () => rm(lib, { recursive: true, force: true }) };
}

test('chartGraph: citations between library works (aliases too), and labels with the first author', async () => {
  const t = await library();
  try {
    const { works, edges } = await chartGraph(t.lib);
    assert.deepEqual(edges, [['W2', 'W1'], ['W3', 'W1'], ['W3', 'W2']]);
    assert.equal(works.get('W1')!.label, 'Peyton Jones 1990 Work W1 [W1] cited by 2');
    assert.equal(works.get('W2')!.label, 'Peyton Jones et al. 2000 Work W2 [W2] cited by 1');
    assert.equal(works.get('W3')!.label, 'Lovelace 2010 Work W3 [W3] cited by 0', 'no surname yet: guessed');
    assert.equal(works.get('W4')!.label, '2005 Work W4 [W4] cited by 0', 'no authors');

    const { dot, stats, linked } = await chartDot(t.lib);
    assert.deepEqual(stats, { works: 4, linked: 3, isolated: 1, citations: 3, skeleton: 2, years: 3, newer: [] });
    assert.deepEqual(linked, ['W1', 'W2', 'W3']);
    assert.match(dot, /"W3" -> "W1" \[class="dash c-W3 c-W1", style=dashed/, 'implied by W3 → W2 → W1');
    assert.match(dot, /"W3" -> "W2";/);
    assert.match(dot, /"W4" \[tooltip=.*fillcolor=white/, 'an isolated work: hollow (filled white, so hover reaches it), in the row below');
    assert.equal((await chartDot(t.lib)).dot, dot, 'the same library always gives the same chart');
    assert.doesNotMatch(dot, /href=/, 'no brain given: no links');

    // With the brain, a work with a thought links to it; one without (W4 here) doesn't.
    await writeMeta(t.lib, { ...(await readMeta(t.lib, 'W1')), brain: { thoughtId: '124d0717-e998-4d46-818f-78b655a8742d' } });
    const linkedDot = (await chartDot(t.lib, { brainId: '267c47a6-f4dc-4daa-8632-51d0a8156514' })).dot;
    assert.match(linkedDot, /"W1" \[id="n-W1", tooltip="[^"]*", href="brain:\/\/api\.thebrain\.com\/pkd8Jtz0qk2GMlHQqBVlFA\/FwdNEpjpRk2Bj3i2Vah0LQ\/WorkW1"/);
    assert.equal(linkedDot.match(/href=/g)!.length, 1);
  } finally {
    await t.cleanup();
  }
});

test('withHoverReveal: hides the dashed citations, and shows a work\'s while its dot is hovered', () => {
  const svg = withHoverReveal('<?xml version="1.0"?>\n<svg width="1pt">\n<g/></svg>', ['W1', 'W2']);
  assert.match(svg, /<svg width="1pt">\n<style>\n\.dash \{ visibility: hidden; \}/);
  assert.match(svg, /svg:has\(#n-W2:hover\) \.c-W2 \{ visibility: visible; \}/);
  assert.match(svg, /\.dash\.show \{ visibility: visible; \}/, 'what the page\'s hover script sets, for browsers without :has');
});

test('chartPage: the SVG inline, without its XML prolog, scaled to the window, with the hover script', () => {
  const html = chartPage('<?xml version="1.0"?>\n<!DOCTYPE svg>\n<svg viewBox="0 0 1 1"><g/></svg>\n');
  assert.match(html, /<body>\n<svg viewBox="0 0 1 1"><g\/><\/svg>\n<\/body>/);
  assert.doesNotMatch(html, /<\?xml|DOCTYPE svg/);
  assert.match(html, /svg \{ display: block; width: 100%; height: auto; max-height: 100vh; \}/);
});

test('citationChart: drawn once, then from data/chart/ until a meta file changes', { skip: noGraphviz }, async () => {
  const t = await library();
  try {
    const first = await citationChart(t.lib);
    assert.equal(first.drawn, true);
    assert.equal(first.file, path.join(t.lib, 'data', 'chart', 'citations.svg'));
    const svg = first.svg.toString();
    assert.match(svg, /svg:has\(#n-W1:hover\)/);
    assert.match(svg, /id="n&#45;W1"/, 'Graphviz writes the dot ids the hover rules name');
    assert.match(svg, /Peyton Jones et al\. 2000 Work W2 \[W2\] cited by 1/);

    const again = await citationChart(t.lib);
    assert.equal(again.drawn, false);
    assert.equal(again.svg.toString(), svg);

    await writeMeta(t.lib, { ...(await readMeta(t.lib, 'W4')), references: ['W1'] });
    const changed = await citationChart(t.lib);
    assert.equal(changed.drawn, true);
    assert.equal(changed.stats.isolated, 0);
    assert.equal((await citationChart(t.lib, { refresh: true })).drawn, true);
  } finally {
    await t.cleanup();
  }
});

test('graphvizPath: PATH first, then the usual install folders (launchd gives pubkb serve a minimal PATH)', { skip: noGraphviz }, async () => {
  const onPath = await graphvizPath('neato');
  assert.ok(path.isAbsolute(onPath), onPath);
  assert.ok(path.isAbsolute(await graphvizPath('neato', '/usr/bin:/bin')), 'found without Homebrew on PATH');
  assert.equal(await graphvizPath('no-such-graphviz-tool', ''), 'no-such-graphviz-tool');
});
