// Setting a work's abstract after ingest (DATA-MODEL.md, "Abstracts after ingest"). Ingest takes arXiv's
// abstract when the work has an arXiv ID and clips one from the PDF otherwise, but arXiv can time out and
// the clipper needs an "Abstract" heading (EPTCS papers, among others, have none). This fills the gap:
//
// - With no text: arXiv's abstract, when the work has an arXiv ID (it replaces one clipped from the PDF);
//   otherwise the clipper runs again on the PDF.
// - With text: an abstract clipped by hand (the human, or an agent reading the extracted text). It's
//   written only when it is in the PDF's text word for word (CLAUDE.md, rule 6: nothing made up), and it
//   is never public. It never replaces arXiv's abstract, and replaces an earlier clipping only when asked.
//
// Order of writes: data/abstract/<key>.md, then the meta file (the commit point), then the brain.

import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from './fsutil.ts';
import { clipAbstract, splitPages, withoutStampLines } from './identify.ts';
import { normalizeArxiv, normalizeDoi, normalizeHal } from './ids.ts';
import type { BrainOutcome, IngestContext } from './ingest.ts';
import { libraryPaths } from './library.ts';
import { AliasIndex, isWorkKey, listMetaKeys, readMeta, type WorkMeta, writeMeta } from './meta.ts';
import { extractText } from './pdftotext.ts';

export const MIN_ABSTRACT = 50;
export const MAX_ABSTRACT = 5000;
/** Pages of the PDF a hand-clipped abstract is looked for on, in reading order. */
const CHECK_PAGES = 3;

export type AbstractSource = 'arxiv' | 'pdf';

export type SetAbstractResult = {
  /** `added`: the work had no abstract. `replaced`: arXiv's replaced a clipping, or `replace` was given. */
  result: 'added' | 'replaced' | 'unchanged';
  key: string;
  title?: string;
  source: AbstractSource;
  /** `hand` when the text was given; absent when pubkb clipped it or arXiv gave it. */
  clippedBy?: 'hand';
  /** The source of the abstract this one replaced. */
  previous?: AbstractSource;
  abstract: string;
  warnings: string[];
  brain?: BrainOutcome;
};

export interface SetAbstractOptions {
  /** An abstract clipped by hand from the work's extracted text. Paragraphs are separated by blank lines. */
  text?: string;
  /** With text: replace an abstract already clipped from the PDF. Never arXiv's. */
  replace?: boolean;
}

/**
 * Sets the abstract of a work in the library (`workRef`: its key, an alias, or its DOI, arXiv ID or HAL
 * ID), then writes the work to the brain. Throws, having changed nothing, when it refuses.
 */
export async function setAbstract(ctx: IngestContext, workRef: string, opts: SetAbstractOptions = {}): Promise<SetAbstractResult> {
  const lib = ctx.libraryDir;
  const key = await libraryKey(lib, workRef);
  const meta = await readMeta(lib, key);
  const paths = libraryPaths(lib);
  const current = meta.abstract?.file && meta.abstract.source ? (meta.abstract.source as AbstractSource) : undefined;
  const currentText = current ? (await readFile(paths.abstract(key), 'utf8').catch(() => '')).trim() : '';
  const warnings: string[] = [];
  const head = { key, ...(meta.title ? { title: meta.title } : {}) };

  let next: { text: string; source: AbstractSource; clippedBy?: 'hand' };
  if (opts.text !== undefined) {
    const text = tidy(opts.text);
    if (text.length < MIN_ABSTRACT) throw new Error(`That abstract is ${text.length} characters; an abstract has at least ${MIN_ABSTRACT}.`);
    if (text.length > MAX_ABSTRACT) throw new Error(`That abstract is ${text.length} characters; pubkb keeps at most ${MAX_ABSTRACT}.`);
    if (current === 'arxiv') {
      throw new Error(`${key} has arXiv's abstract, which a clipping never replaces. Nothing was changed.`);
    }
    if (current && text === currentText) {
      return finish(ctx, { result: 'unchanged', ...head, source: current, ...clipped(meta), abstract: currentText, warnings });
    }
    if (current && !opts.replace) {
      throw new Error(`${key} already has an abstract clipped from the PDF. Pass replace to replace it. Nothing was changed.`);
    }
    if (meta.text?.status !== 'ok' || !meta.pdf?.file) {
      throw new Error(`${key} has no usable text, so a clipping can't be checked against the PDF. Nothing was changed.`);
    }
    if (!(await inPdf(ctx, key, text))) {
      throw new Error(
        `That abstract isn't in ${key}'s text word for word (case, spacing, punctuation and line-break hyphens aside). ` +
          `Copy it from the extracted text (pubkb_read_text, or data/text/${key}.txt). Nothing was changed.`,
      );
    }
    if (meta.ids?.arxiv) warnings.push(`${key} has an arXiv ID (${meta.ids.arxiv}): without text, pubkb abstract would take arXiv's abstract instead.`);
    next = { text, source: 'pdf', clippedBy: 'hand' };
  } else if (meta.ids?.arxiv) {
    if (current === 'arxiv') return finish(ctx, { result: 'unchanged', ...head, source: 'arxiv', abstract: currentText, warnings });
    const entry = await ctx.arxiv.getEntry(meta.ids.arxiv);
    if (!entry) throw new Error(`arXiv doesn't know ${meta.ids.arxiv}. Nothing was changed.`);
    if (!entry.summary.trim()) throw new Error(`arXiv has no abstract for ${meta.ids.arxiv}. Nothing was changed.`);
    next = { text: entry.summary.trim(), source: 'arxiv' };
  } else {
    if (current) return finish(ctx, { result: 'unchanged', ...head, source: current, ...clipped(meta), abstract: currentText, warnings });
    const text = await clipFromPdf(ctx, key, meta);
    if (!text) {
      throw new Error(
        `No abstract heading in ${key}'s first pages, and it has no arXiv ID. Read the text (pubkb_read_text) and pass the ` +
          `abstract as text. Nothing was changed.`,
      );
    }
    next = { text, source: 'pdf' };
  }

  await writeFileAtomic(paths.abstract(key), `${next.text}\n`);
  const isPublic = next.source === 'arxiv' && ctx.publicAbstracts === 'arxiv-cc0';
  const updated: WorkMeta = {
    ...meta,
    abstract: { file: `abstract/${key}.md`, source: next.source, public: isPublic, ...(next.clippedBy ? { clippedBy: next.clippedBy } : {}) },
  };
  await writeMeta(lib, updated);
  return finish(ctx, {
    result: current ? 'replaced' : 'added',
    ...head,
    source: next.source,
    ...(next.clippedBy ? { clippedBy: next.clippedBy } : {}),
    ...(current ? { previous: current } : {}),
    abstract: next.text,
    warnings,
  });
}

async function finish(ctx: IngestContext, r: SetAbstractResult): Promise<SetAbstractResult> {
  if (ctx.brain) {
    try {
      r.brain = await ctx.brain.syncWork(r.key);
    } catch (err) {
      r.brain = { error: (err as Error).message };
    }
  }
  return r;
}

const clipped = (meta: WorkMeta): { clippedBy?: 'hand' } => (meta.abstract?.clippedBy === 'hand' ? { clippedBy: 'hand' } : {});

/** Paragraphs separated by one blank line, each on one line, with no space at either end. */
export function tidy(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n');
}

/** Letters and digits only, compatibility-normalized and lower case: what "word for word" compares. */
export function letters(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * Whether `abstract` is in the work's text: the stored text (pdftotext's configured mode), then the first
 * pages in reading order, which keeps two-column abstracts together. arXiv's margin stamp is dropped.
 */
async function inPdf(ctx: IngestContext, key: string, abstract: string): Promise<boolean> {
  const paths = libraryPaths(ctx.libraryDir);
  const want = letters(abstract);
  const stored = await readFile(paths.text(key), 'utf8').catch(() => '');
  if (letters(withoutStampLines(stored)).includes(want)) return true;
  const reading = await extractText('pdftotext', paths.pdf(key), '-', { first: 1, last: CHECK_PAGES });
  return letters(withoutStampLines(reading)).includes(want);
}

/** The clipper, as ingest runs it: pages 1–2 in reading order, then in the stored text's layout. */
async function clipFromPdf(ctx: IngestContext, key: string, meta: WorkMeta): Promise<string | undefined> {
  if (meta.text?.status !== 'ok' || !meta.pdf?.file) return undefined;
  const paths = libraryPaths(ctx.libraryDir);
  const reading = splitPages(await extractText('pdftotext', paths.pdf(key), '-', { first: 1, last: 2 }));
  const layout = splitPages(await readFile(paths.text(key), 'utf8').catch(() => ''));
  return clipAbstract(reading.slice(0, 2).join('\n')) ?? clipAbstract(layout.slice(0, 2).join('\n'));
}

/** The library key a reference names: a key or alias, or a DOI, arXiv ID or HAL ID in a meta file. */
export async function libraryKey(libraryDir: string, ref: string): Promise<string> {
  const trimmed = ref.trim();
  if (isWorkKey(trimmed)) {
    const r = await new AliasIndex(libraryDir).resolve(trimmed);
    if (r.kind !== 'unknown') return r.key;
  }
  const hal = normalizeHal(trimmed);
  const arxiv = hal ? undefined : normalizeArxiv(trimmed);
  const doi = hal || arxiv ? undefined : normalizeDoi(trimmed);
  if (hal || arxiv || doi) {
    for (const key of await listMetaKeys(libraryDir)) {
      const m = await readMeta(libraryDir, key).catch(() => undefined);
      if (!m?.ids) continue;
      if ((hal && m.ids.hal === hal) || (arxiv && m.ids.arxiv === arxiv) || (doi && m.ids.doi === doi)) return key;
    }
  }
  throw new Error(`The library has no work ${ref}.`);
}
