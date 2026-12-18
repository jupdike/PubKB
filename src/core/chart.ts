// The citation chart (DATA-MODEL.md, "The citation chart"): the library's works as dots on a ring of
// years, oldest at the top going clockwise, with an arrow from each citing work to each work it cites.
//
// Layout: each year with a linked work gets a fixed anchor on the ring. A work is pulled to its year's
// anchor by a spring, and toward the works it cites and is cited by (skeleton citations harder); works
// near each other push apart. Each dot links to its Publication thought (brain://). The skeleton is
// the transitive reduction: a citation A → C is left out of it when A reaches C through other
// citations. Skeleton citations are drawn thick; the others are dashed, and in the SVG they show only
// while the pointer is on one of their two dots.
//
// Graphviz's neato draws it (`neato -n2`: the positions are given, it routes the edges).

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { readJsonIfExists, writeFileAtomic, writeJsonAtomic } from './fsutil.ts';
import { libraryPaths } from './library.ts';
import { listMetaKeys, readMeta, type WorkMeta } from './meta.ts';
import { firstAuthorLabel } from './surnames.ts';
import { thoughtLink } from './urls.ts';

/** Bump when the drawing changes, so cached charts are drawn again. */
export const CHART_VERSION = 4;

// Layout knobs, in points (72 to the inch).
const SPACING = 30; // between consecutive years along the ring
const SPRING = 0.06; // a work's pull toward its year
const PULL_SKELETON = 0.01; // along a skeleton citation, divided by sqrt(the work's degree)
const PULL_DASHED = 0.003; // along any other citation, likewise
const REPEL = 400;
const REPEL_RANGE = 40; // works repel only while their edges are closer than this
const GAP = 4; // wanted clearance between two dots
const ITERATIONS = 800;
const RING_SWEEP = 330; // degrees of the ring used; the rest is the gap at the top
const SIZE_EXP = 2; // dot diameter grows as (citations / most citations) ** SIZE_EXP
const MIN_DOT = 0.12; // inches

const BLUE = '#3b6ea8';

export type ChartFormat = 'svg' | 'pdf' | 'png';

export interface ChartStats {
  works: number;
  /** Works with at least one citation to or from another work in the library. */
  linked: number;
  /** Works with none: a row under the ring. */
  isolated: number;
  citations: number;
  /** Citations in the transitive reduction, drawn thick. */
  skeleton: number;
  years: number;
  /** Citations of a newer work (a preprint cited before its record's year, say), drawn red. */
  newer: { citing: string; cited: string }[];
}

interface Work {
  key: string;
  year: number;
  label: string;
  citedBy: number;
  title?: string;
  /** The work's Publication thought, from its meta file: the dot links to it. */
  thoughtId?: string;
}

export interface ChartOptions {
  /** The brain the works' thoughts are in: with it, each dot is a brain:// link that opens its thought. */
  brainId?: string;
}

/** The library as the chart sees it: works, and citations between them (citing → cited). */
export async function chartGraph(libraryDir: string): Promise<{ works: Map<string, Work>; edges: [string, string][] }> {
  const metas: WorkMeta[] = [];
  // A meta file that can't be read is left out, as on the library's index page; doctor reports it.
  for (const key of await listMetaKeys(libraryDir)) {
    const m = await readMeta(libraryDir, key).catch(() => undefined);
    if (m) metas.push(m);
  }
  const byW = new Map<string, string>();
  for (const m of metas) for (const w of [m.ids?.openalex, ...(m.aliases ?? [])]) if (w) byW.set(w, m.key);
  const edges = new Map<string, [string, string]>();
  for (const m of metas) {
    for (const r of m.references ?? []) {
      const cited = byW.get(r);
      if (cited && cited !== m.key) edges.set(`${m.key} ${cited}`, [m.key, cited]);
    }
  }
  const citedBy = new Map<string, number>();
  for (const [, cited] of edges.values()) citedBy.set(cited, (citedBy.get(cited) ?? 0) + 1);
  const works = new Map<string, Work>();
  for (const m of metas) {
    const n = citedBy.get(m.key) ?? 0;
    const who = firstAuthorLabel(m.authors);
    const label = [who, m.year, m.title ?? '', `[${m.key}]`, `cited by ${n}`].filter((x) => x !== undefined && x !== '').join(' ');
    works.set(m.key, {
      key: m.key,
      year: m.year ?? 0,
      label,
      citedBy: n,
      ...(m.title ? { title: m.title } : {}),
      ...(m.brain?.thoughtId ? { thoughtId: m.brain.thoughtId } : {}),
    });
  }
  return { works, edges: [...edges.values()].sort((a, b) => (a[0] + a[1] < b[0] + b[1] ? -1 : 1)) };
}

/** The skeleton: the citations no longer path implies. A → C is left out when A reaches C through other citations. */
export function transitiveReduction(edges: [string, string][]): Set<string> {
  const out = new Map<string, string[]>();
  for (const [a, b] of edges) out.set(a, [...(out.get(a) ?? []), b]);
  const kept = new Set<string>();
  for (const [a, b] of edges) {
    // Is b reachable from a without the edge a → b itself?
    const seen = new Set<string>([a]);
    const stack = (out.get(a) ?? []).filter((c) => c !== b);
    let reached = false;
    while (stack.length && !reached) {
      const c = stack.pop()!;
      if (c === b) reached = true;
      else if (!seen.has(c)) {
        seen.add(c);
        for (const d of out.get(c) ?? []) if (!(c === a && d === b)) stack.push(d);
      }
    }
    if (!reached) kept.add(`${a} ${b}`);
  }
  return kept;
}

/** A dot's diameter in inches: a handful of hubs, the rest near the minimum. */
function diameter(n: number, top: number): number {
  if (!top) return MIN_DOT;
  return Math.round((MIN_DOT + 0.06 * Math.sqrt(top) * (n / top) ** SIZE_EXP) * 1000) / 1000;
}

/** Year anchors at equal distances along an open ring, clockwise from just right of 12 o'clock. */
function ringAnchors(years: number[]): { anchors: Map<number, [number, number]>; path: [number, number][] } {
  const sweep = (RING_SWEEP * Math.PI) / 180;
  const start = Math.PI / 2 - (2 * Math.PI - sweep) / 2;
  const R = years.length > 1 ? (SPACING * (years.length - 1)) / sweep : SPACING;
  const at = (t: number): [number, number] => [R * Math.cos(start - sweep * t), R * Math.sin(start - sweep * t)];
  const anchors = new Map(years.map((y, i) => [y, at(years.length > 1 ? i / (years.length - 1) : 0)] as const));
  const path = Array.from({ length: 101 }, (_, i) => at(i / 100));
  return { anchors, path };
}

/** A small seeded random generator (mulberry32), so the same library always gives the same chart. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function layout(
  papers: Work[],
  anchors: Map<number, [number, number]>,
  edges: [string, string][],
  skeleton: Set<string>,
  radius: Map<string, number>,
): Map<string, [number, number]> {
  const rnd = seeded(1);
  const pos = new Map<string, [number, number]>();
  for (const p of papers) {
    const [ax, ay] = anchors.get(p.year)!;
    pos.set(p.key, [ax + (rnd() * 10 - 5), ay + (rnd() * 10 - 5)]);
  }
  const degree = new Map<string, number>();
  for (const [a, b] of edges) {
    degree.set(a, (degree.get(a) ?? 0) + 1);
    degree.set(b, (degree.get(b) ?? 0) + 1);
  }
  const pulls = edges.map(([a, b]) => [a, b, skeleton.has(`${a} ${b}`) ? PULL_SKELETON : PULL_DASHED] as const);
  for (let it = 0; it < ITERATIONS; it++) {
    const temp = 12 * (1 - it / ITERATIONS) + 0.2; // the most a work moves in one step, cooling
    const force = new Map<string, [number, number]>(papers.map((p) => [p.key, [0, 0]]));
    for (const p of papers) {
      const [ax, ay] = anchors.get(p.year)!;
      const [x, y] = pos.get(p.key)!;
      const f = force.get(p.key)!;
      f[0] += SPRING * (ax - x);
      f[1] += SPRING * (ay - y);
    }
    for (let i = 0; i < papers.length; i++) {
      const a = papers[i]!.key;
      for (let j = i + 1; j < papers.length; j++) {
        const b = papers[j]!.key;
        const [ax, ay] = pos.get(a)!;
        const [bx, by] = pos.get(b)!;
        const dx = ax - bx;
        const dy = ay - by;
        const d = Math.hypot(dx, dy) || 0.01;
        const gap = d - radius.get(a)! - radius.get(b)!;
        if (gap > REPEL_RANGE) continue;
        let f = REPEL / Math.max(gap, 1) ** 2 - REPEL / REPEL_RANGE ** 2;
        if (gap < GAP) f += 0.5 * (GAP - gap);
        const fa = force.get(a)!;
        const fb = force.get(b)!;
        fa[0] += (f * dx) / d;
        fa[1] += (f * dy) / d;
        fb[0] -= (f * dx) / d;
        fb[1] -= (f * dy) / d;
      }
    }
    for (const [a, b, k] of pulls) {
      const [ax, ay] = pos.get(a)!;
      const [bx, by] = pos.get(b)!;
      const ka = k / Math.sqrt(degree.get(a)!);
      const kb = k / Math.sqrt(degree.get(b)!);
      const fa = force.get(a)!;
      const fb = force.get(b)!;
      fa[0] += ka * (bx - ax);
      fa[1] += ka * (by - ay);
      fb[0] -= kb * (bx - ax);
      fb[1] -= kb * (by - ay);
    }
    for (const p of papers) {
      let [fx, fy] = force.get(p.key)!;
      const m = Math.hypot(fx, fy);
      if (m > temp) [fx, fy] = [(fx * temp) / m, (fy * temp) / m];
      const at = pos.get(p.key)!;
      at[0] += fx;
      at[1] += fy;
    }
  }
  return pos;
}

const q = (s: string | number) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const f1 = (n: number) => n.toFixed(1);

/** The chart as a Graphviz file with every position given, and what it shows. */
export async function chartDot(libraryDir: string, opts: ChartOptions = {}): Promise<{ dot: string; stats: ChartStats; linked: string[] }> {
  const { works, edges } = await chartGraph(libraryDir);
  const linkedKeys = new Set(edges.flat());
  const byYear = (a: Work, b: Work) => a.year - b.year || (a.key < b.key ? -1 : 1);
  const papers = [...works.values()].filter((w) => linkedKeys.has(w.key)).sort(byYear);
  const isolated = [...works.values()].filter((w) => !linkedKeys.has(w.key)).sort(byYear);
  const years = [...new Set(papers.map((p) => p.year))].sort((a, b) => a - b);
  const skeleton = transitiveReduction(edges);
  const top = Math.max(0, ...[...works.values()].map((w) => w.citedBy));
  const radius = new Map([...works.values()].map((w) => [w.key, (diameter(w.citedBy, top) * 72) / 2]));
  const { anchors, path: ring } = ringAnchors(years);
  const pos = layout(papers, anchors, edges, skeleton, radius);

  const xs = [...pos].map(([k, [x]]) => x - radius.get(k)!).concat([...anchors.values()].map(([x]) => x));
  const ys = [...pos].map(([k, [, y]]) => y - radius.get(k)!).concat([...anchors.values()].map(([, y]) => y));
  const minx = xs.length ? Math.min(...xs) : 0;
  const miny = ys.length ? Math.min(...ys) : 0;

  /** A dot's link to its thought in TheBrain, when the brain and the thought are known. */
  const href = (w: Work) => {
    if (!opts.brainId || !w.thoughtId) return '';
    try {
      return `, href=${q(thoughtLink(opts.brainId, w.thoughtId, w.title))}`;
    } catch {
      return ''; // not a GUID: no link
    }
  };
  const L: string[] = [
    'digraph citations {',
    '  graph [bgcolor="white", splines=true, outputorder=edgesfirst, forcelabels=true];',
    `  node [shape=circle, fixedsize=true, label="", style=filled, fillcolor="${BLUE}", color="${BLUE}"];`,
    `  edge [color="${BLUE}c0", penwidth=2.6, arrowsize=0.4];`,
  ];
  // The ring: a faint traced line.
  if (years.length) {
    ring.forEach(([x, y], i) => L.push(`  c${i} [shape=point, width=0.01, style=invis, pos="${f1(x)},${f1(y)}!"];`));
    for (let i = 0; i + 1 < ring.length; i++) {
      const [a, b] = [ring[i]!, ring[i + 1]!];
      const p = `${f1(a[0])},${f1(a[1])} ${f1(a[0])},${f1(a[1])} ${f1(b[0])},${f1(b[1])} ${f1(b[0])},${f1(b[1])}`;
      L.push(`  c${i} -> c${i + 1} [dir=none, penwidth=1, color="#00000018", pos="${p}"];`);
    }
  }
  for (const p of papers) {
    const d = diameter(p.citedBy, top);
    const [x, y] = pos.get(p.key)!;
    L.push(`  ${q(p.key)} [id=${q(`n-${p.key}`)}, tooltip=${q(xml(p.label))}${href(p)}, width=${d}, height=${d}, pos="${f1(x)},${f1(y)}!"];`);
  }
  // Year points after the works, so their labels are drawn on top.
  for (const y of years) {
    const [x, yy] = anchors.get(y)!;
    L.push(
      `  y${y} [shape=point, width=0.03, color="#00000030", xlabel="${y}", fontname="Helvetica", fontsize=8, fontcolor="#888888", pos="${f1(x)},${f1(yy)}!"];`,
    );
  }
  if (isolated.length) {
    const row = miny - 40;
    L.push(
      `  ynone [shape=plaintext, style="", width=0.6, height=0.2, label="no links", fontname="Helvetica", fontsize=9, fontcolor="#999999", pos="${f1(minx - 24)},${f1(row)}!"];`,
    );
    isolated.forEach((w, i) => {
      const d = diameter(0, top);
      // Hollow, but filled white: an unfilled SVG shape takes the pointer only on its outline.
      L.push(`  ${q(w.key)} [tooltip=${q(xml(w.label))}${href(w)}, width=${d}, height=${d}, fillcolor=white, pos="${f1(minx + 10 + i * 16)},${f1(row)}!"];`);
    });
  }
  const newer: ChartStats['newer'] = [];
  for (const [a, b] of edges) {
    if (works.get(b)!.year > works.get(a)!.year) {
      newer.push({ citing: a, cited: b });
      L.push(`  ${q(a)} -> ${q(b)} [color="#d62728"];`);
    } else if (skeleton.has(`${a} ${b}`)) L.push(`  ${q(a)} -> ${q(b)};`);
    else L.push(`  ${q(a)} -> ${q(b)} [class=${q(`dash c-${a} c-${b}`)}, style=dashed, color="${BLUE}40", penwidth=0.7];`);
  }
  L.push('}');
  const stats: ChartStats = {
    works: works.size,
    linked: papers.length,
    isolated: isolated.length,
    citations: edges.length,
    skeleton: skeleton.size,
    years: years.length,
    newer,
  };
  return { dot: `${L.join('\n')}\n`, stats, linked: papers.map((p) => p.key) };
}

/**
 * In the SVG only: the dashed citations are hidden, and a work's show while the pointer is on its dot:
 * by CSS :has where the SVG itself is opened in a browser, and by HOVER_JS (the `show` class) on the
 * chart's page, for browsers without :has (TheBrain's content pane, for one).
 */
export function withHoverReveal(svg: string, keys: string[]): string {
  const rules = [
    '.dash { visibility: hidden; }',
    '.dash.show { visibility: visible; }',
    '.dash path { stroke-opacity: 0.6; }',
    '.dash polygon { fill-opacity: 0.6; stroke-opacity: 0.6; }',
    ...keys.map((k) => `svg:has(#n-${k}:hover) .c-${k} { visibility: visible; }`),
  ];
  const open = svg.indexOf('<svg');
  if (open < 0) return svg;
  const i = svg.indexOf('>', open) + 1;
  return `${svg.slice(0, i)}\n<style>\n${rules.join('\n')}\n</style>${svg.slice(i)}`;
}

/** Thrown when Graphviz isn't installed or fails. */
export class GraphvizError extends Error {
  override name = 'GraphvizError';
}

/**
 * Where Graphviz is installed, besides PATH: launchd starts `pubkb serve` with a minimal PATH, without
 * Homebrew's folders.
 */
const GRAPHVIZ_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];

/** A Graphviz tool's path: the first on PATH, then in GRAPHVIZ_DIRS; the bare name when it's in neither. */
export async function graphvizPath(tool: string, envPath = process.env.PATH ?? ''): Promise<string> {
  for (const dir of [...envPath.split(path.delimiter).filter(Boolean), ...GRAPHVIZ_DIRS]) {
    const candidate = path.join(dir, tool);
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
  return tool;
}

/** Runs a Graphviz tool with `input` on stdin; its stdout. */
export async function runGraphviz(tool: string, args: string[], input: string, timeoutMs = 60_000): Promise<Buffer> {
  const command = await graphvizPath(tool);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], timeout: timeoutMs });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.stderr.on('data', (b: Buffer) => err.push(b));
    child.on('error', (e: NodeJS.ErrnoException) =>
      reject(new GraphvizError(e.code === 'ENOENT' ? `${tool} not found. Install Graphviz: \`brew install graphviz\`` : `${tool}: ${e.message}`)),
    );
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new GraphvizError(`${tool} exited with ${code}: ${Buffer.concat(err).toString().trim().slice(0, 300)}`));
    });
    child.stdin.on('error', () => {}); // reported by 'close' instead
    child.stdin.end(input);
  });
}

/** Graphviz's version, from `neato -V` (which prints it to stderr); null when it isn't installed. */
export async function graphvizVersion(): Promise<string | null> {
  const command = await graphvizPath('neato');
  return new Promise((resolve) => {
    const child = spawn(command, ['-V'], { timeout: 10_000 });
    let text = '';
    child.stdout.on('data', (b: Buffer) => (text += b.toString()));
    child.stderr.on('data', (b: Buffer) => (text += b.toString()));
    child.on('error', () => resolve(null));
    child.on('close', () => resolve(/version (\S+)/.exec(text)?.[1] ?? null));
  });
}

/** Draws the chart now: an SVG (with hover), a PDF or a PNG. */
export async function renderChart(libraryDir: string, format: ChartFormat = 'svg', opts: ChartOptions = {}): Promise<{ data: Buffer; stats: ChartStats }> {
  const { dot, stats, linked } = await chartDot(libraryDir, opts);
  const args = ['-n2', `-T${format}`, ...(format === 'png' ? ['-Gdpi=110'] : [])];
  const out = await runGraphviz('neato', args, dot);
  const data = format === 'svg' ? Buffer.from(withHoverReveal(out.toString('utf8'), linked)) : out;
  return { data, stats };
}

interface ChartStamp {
  version: number;
  signature: string;
  renderedAt: string;
  stats: ChartStats;
}

/** A fingerprint of everything the chart is drawn from: every meta file, the brain, and the chart's version. */
async function librarySignature(libraryDir: string, brainId = ''): Promise<string> {
  const h = createHash('sha256').update(`chart v${CHART_VERSION}\nbrain ${brainId}\n`);
  const paths = libraryPaths(libraryDir);
  for (const key of await listMetaKeys(libraryDir)) h.update(`${key}\n`).update(await readFile(paths.meta(key)));
  return h.digest('hex');
}

export interface CitationChart {
  svg: Buffer;
  file: string;
  stats: ChartStats;
  /** True when it was drawn for this call; false when the cached one was still current. */
  drawn: boolean;
  renderedAt: string;
}

/**
 * The citation chart as an SVG, kept in data/chart/citations.svg. It's drawn again only when a meta
 * file has changed since (or `refresh`), so `pubkb serve` can answer from it.
 */
export async function citationChart(libraryDir: string, opts: ChartOptions & { refresh?: boolean; now?: () => Date } = {}): Promise<CitationChart> {
  const paths = libraryPaths(libraryDir);
  const file = paths.chart('citations.svg');
  const stampFile = paths.chart('citations.json');
  const signature = await librarySignature(libraryDir, opts.brainId);
  const stamp = await readJsonIfExists<ChartStamp>(stampFile);
  if (!opts.refresh && stamp?.signature === signature && stamp.version === CHART_VERSION) {
    const svg = await readFile(file).catch(() => undefined);
    if (svg) return { svg, file, stats: stamp.stats, drawn: false, renderedAt: stamp.renderedAt };
  }
  const { data, stats } = await renderChart(libraryDir, 'svg', opts);
  const renderedAt = (opts.now ?? (() => new Date()))().toISOString();
  await writeFileAtomic(file, data, { mkdirs: true });
  await writeJsonAtomic(stampFile, { version: CHART_VERSION, signature, renderedAt, stats } satisfies ChartStamp, { mkdirs: true });
  return { svg: data, file, stats, drawn: true, renderedAt };
}

/** The chart's routes in `pubkb serve`: the SVG, and the page that shows it with the hover script. */
export const CHART_PATH = '/chart/citations.svg';
export const CHART_PAGE_PATH = '/chart';
export const CHART_SCRIPT_PATH = '/chart/hover.js';

/** On the chart's page: shows a work's dashed citations while the pointer is on its dot. */
export const HOVER_JS = `// pubkb: on the citation chart, a work's dashed citations show while the pointer is on its dot.
function pubkbHover(event, on) {
  const node = event.target instanceof Element ? event.target.closest('g.node') : null;
  if (!node || !node.id.startsWith('n-')) return;
  for (const el of document.getElementsByClassName('c-' + node.id.slice(2))) el.classList.toggle('show', on);
}
document.addEventListener('mouseover', (e) => pubkbHover(e, true));
document.addEventListener('mouseout', (e) => pubkbHover(e, false));
`;

/**
 * The chart's page: the SVG inline (so it's a document, not a picture, wherever it's shown), scaled to
 * the window, with HOVER_JS. Everything in the SVG comes from Graphviz, which escapes the titles.
 */
export function chartPage(svg: string): string {
  const open = svg.indexOf('<svg');
  const inline = open < 0 ? svg : svg.slice(open);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Citation chart</title>
<style>
html, body { margin: 0; background: #fff; }
svg { display: block; width: 100%; height: auto; max-height: 100vh; }
g.node a { cursor: pointer; }
</style>
<script src="${CHART_SCRIPT_PATH}" defer></script>
</head><body>
${inline}</body></html>
`;
}

/** The name of the URL attachment on the Publication type thought. */
export const CHART_ATTACHMENT = 'Citation chart';

