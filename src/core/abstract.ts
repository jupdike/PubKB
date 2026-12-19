// Setting a work's abstract after ingest (DATA-MODEL.md, "Abstracts after ingest"). Ingest takes arXiv's
// abstract when the work has an arXiv ID and clips one from the PDF otherwise, but arXiv can time out and
// the clipper needs an "Abstract" heading (EPTCS papers, among others, have none). This fills the gap:
//
// - With no text: arXiv's abstract, when the work has an arXiv ID (it replaces one clipped from the PDF);
//   otherwise the clipper runs again on the PDF.
// - With text: an abstract clipped by hand (the human, or an agent reading the extracted text). It's
//   written only when it is in the PDF's text word for word (CLAUDE.md, rule 6: nothing made up), and it
//   is never public. It never replaces arXiv's abstract, and replaces an earlier clipping only when asked.
// - With text and `transcribed`, for a work whose text layer the human marked garbled (src/core/garbled.ts)
//   or whose PDF has none (pdftotext's finding, text.status "unavailable"): an abstract an agent transcribed
//   from the page images, or the human gave. The text can't have it word for word, so it's filed as
//   transcribed, not clipped. A garbled layer gets a weak check: most of its words must be on the first
//   pages (TRANSCRIBED_SHARE), which catches another paper's abstract but not a paraphrase. With no text
//   layer there is nothing to check it against: it's filed unchecked, and the result says so. A text layer
//   with no words of the page counts as none (pageless): its first pages have none of the words of the
//   work's title nor of the transcription, as undecodable fonts that happen to form word-like tokens give.
//
// Order of writes: data/abstract/<key>.md, then the meta file (the commit point), then the brain.

import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from './fsutil.ts';
import { clipAbstract, splitPages, withoutStampLines } from './identify.ts';
import { normalizeArxiv, normalizeDoi, normalizeHal } from './ids.ts';
import type { BrainOutcome, IngestContext } from './ingest.ts';
import { libraryPaths } from './library.ts';
import { AliasIndex, isWorkKey, listMetaKeys, readMeta, type Transcribed, type WorkMeta, writeMeta } from './meta.ts';
import { extractText } from './pdftotext.ts';

export const MIN_ABSTRACT = 50;
export const MAX_ABSTRACT = 5000;
/** Pages of the PDF a hand-clipped abstract is looked for on, in reading order. */
const CHECK_PAGES = 3;
/**
 * A transcribed abstract's distinct words of four letters or more that must be words of the first pages'
 * text. On a real scan (W2092727913) a clean transcription scored 0.97, another abstract from the same
 * field 0.48, and an unrelated one 0.09; the margin below 0.97 is for OCR worse than that scan's.
 */
export const TRANSCRIBED_SHARE = 0.75;

export type AbstractSource = 'arxiv' | 'pdf';

export type SetAbstractResult = {
  /** `added`: the work had no abstract. `replaced`: arXiv's replaced a clipping, or `replace` was given. */
  result: 'added' | 'replaced' | 'unchanged';
  key: string;
  title?: string;
  source: AbstractSource;
  /** `hand` when the text was given and found in the text; absent when pubkb clipped it or arXiv gave it. */
  clippedBy?: 'hand';
  /** When the text was given for a garbled text layer: transcribed from the page images, or the human's. */
  transcribed?: Transcribed;
  /** With `transcribed`, when it was checked: the share of its words found on the first pages. */
  wordsFound?: number;
  /** With `transcribed`, when the PDF has no text layer to check it against: it rests on the transcriber alone. */
  unchecked?: true;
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
  /**
   * With text, only for a work whose text layer the human marked garbled or whose PDF has none: where the
   * text came from, the page images (`pages`, an agent reading the PDF) or the human (`human`). It needn't
   * be in a garbled text word for word, only mostly made of its words; with no text layer it isn't checked.
   */
  transcribed?: Transcribed;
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

  const garbled = meta.text?.garbled;
  // pdftotext's own finding that the PDF has no usable text layer: no mark is needed to transcribe from its pages.
  const noTextLayer = Boolean(meta.pdf?.file) && meta.text?.status === 'unavailable';
  if (opts.transcribed !== undefined && opts.text === undefined) throw new Error('transcribed goes with text: the abstract transcribed. Nothing was changed.');

  let next: { text: string; source: AbstractSource; clippedBy?: 'hand'; transcribed?: Transcribed };
  let wordsFound: number | undefined;
  let unchecked = false;
  if (opts.text !== undefined) {
    const text = tidy(opts.text);
    if (text.length < MIN_ABSTRACT) throw new Error(`That abstract is ${text.length} characters; an abstract has at least ${MIN_ABSTRACT}.`);
    if (text.length > MAX_ABSTRACT) throw new Error(`That abstract is ${text.length} characters; pubkb keeps at most ${MAX_ABSTRACT}.`);
    if (current === 'arxiv') {
      throw new Error(`${key} has arXiv's abstract, which a clipping never replaces. Nothing was changed.`);
    }
    if (current && text === currentText) {
      return finish(ctx, { result: 'unchanged', ...head, source: current, ...byHand(meta), abstract: currentText, warnings });
    }
    if (current && !opts.replace) {
      throw new Error(`${key} already has an abstract from the PDF (clipped or transcribed). Pass replace to replace it. Nothing was changed.`);
    }
    // A text layer with none of the page's words, as far as pubkb knows them (the title's, and this text's), counts as
    // none. Looked for here only for a transcription; a clipping that isn't in the text looks for it below.
    const pageless = opts.transcribed !== undefined && !noTextLayer ? await pagelessLayer(ctx, key, meta, text) : undefined;
    const noText = noTextLayer || pageless !== undefined;
    if (opts.transcribed !== undefined && !garbled && !noText) {
      throw new Error(
        `transcribed is only for a work whose PDF has no text layer, or whose text layer the human marked garbled, and ${key}'s ` +
          `has one that isn't marked (its first ${CHECK_PAGES} pages have words of its title or of that abstract). Copy the ` +
          `abstract from its text (pubkb_read_text) and leave transcribed out. Nothing was changed.`,
      );
    }
    if (noText && !opts.transcribed) {
      throw new Error(
        `${key}'s PDF has no text layer (pdftotext found none), so a clipping can't be checked against it. If the abstract was ` +
          `transcribed from its pages (pdfPath) as printed, or given by the human, say so with transcribed (pages or human). Nothing was changed.`,
      );
    }
    if (!noText && (meta.text?.status !== 'ok' || !meta.pdf?.file)) {
      throw new Error(`${key} has no usable text, so a clipping can't be checked against the PDF. Nothing was changed.`);
    }
    if (opts.transcribed && noText) {
      // Nothing to check it against: the result says it's unchecked (with wordsFound 0 for a pageless layer).
      unchecked = true;
      if (pageless) wordsFound = 0;
      warnings.push(
        noTextLayer
          ? `${key}'s PDF has no text layer, so this abstract wasn't checked against it: it rests on the transcription alone.`
          : `${key}'s text layer counts as none (${pagelessWhy(pageless!)}), so this abstract wasn't checked against it: it rests ` +
              `on the transcription alone.`,
      );
      next = { text, source: 'pdf', transcribed: opts.transcribed };
    } else if (opts.transcribed) {
      const share = await wordShare(ctx, key, text);
      if (share.of === 0) throw new Error(`That abstract has no words of four letters or more to check against ${key}'s pages. Nothing was changed.`);
      wordsFound = Math.round((share.found / share.of) * 100) / 100;
      if (share.found / share.of < TRANSCRIBED_SHARE) {
        throw new Error(
          `Only ${share.found} of that abstract's ${share.of} words (of four letters or more) are on ${key}'s first ${CHECK_PAGES} pages, ` +
            `even garbled as they are; a transcription of its abstract has at least ${Math.round(TRANSCRIBED_SHARE * 100)}%. ` +
            `Is it this paper's abstract, transcribed as printed (pdfPath)? Nothing was changed.`,
        );
      }
      next = { text, source: 'pdf', transcribed: opts.transcribed };
    } else {
      if (!(await inPdf(ctx, key, text))) {
        const none = garbled ? undefined : await pagelessLayer(ctx, key, meta, text);
        throw new Error(
          `That abstract isn't in ${key}'s text word for word (case, spacing, punctuation and line-break hyphens aside). ` +
            (garbled
              ? `The human marked ${key}'s text layer garbled: if the abstract was transcribed from the page images or given by ` +
                `the human, say so with transcribed (pages or human). Nothing was changed.`
              : none
                ? `Its text layer counts as none (${pagelessWhy(none)}): if the abstract was transcribed from the page images ` +
                  `(pdfPath) as printed, or given by the human, say so with transcribed (pages or human). Nothing was changed.`
                : `Copy it from the extracted text (pubkb_read_text, or data/text/${key}.txt). Nothing was changed.`),
        );
      }
      next = { text, source: 'pdf', clippedBy: 'hand' };
    }
    if (meta.ids?.arxiv) warnings.push(`${key} has an arXiv ID (${meta.ids.arxiv}): without text, pubkb abstract would take arXiv's abstract instead.`);
  } else if (meta.ids?.arxiv) {
    if (current === 'arxiv') return finish(ctx, { result: 'unchanged', ...head, source: 'arxiv', abstract: currentText, warnings });
    const entry = await ctx.arxiv.getEntry(meta.ids.arxiv);
    if (!entry) throw new Error(`arXiv doesn't know ${meta.ids.arxiv}. Nothing was changed.`);
    if (!entry.summary.trim()) throw new Error(`arXiv has no abstract for ${meta.ids.arxiv}. Nothing was changed.`);
    next = { text: entry.summary.trim(), source: 'arxiv' };
  } else {
    if (current) return finish(ctx, { result: 'unchanged', ...head, source: current, ...byHand(meta), abstract: currentText, warnings });
    if (garbled) {
      throw new Error(
        `The human marked ${key}'s text layer garbled, so pubkb won't clip an abstract from it, and it has no arXiv ID. ` +
          `Read the abstract from the PDF's pages (pdfPath) and pass it as text, with transcribed: pages. Nothing was changed.`,
      );
    }
    if (noTextLayer) {
      throw new Error(
        `${key}'s PDF has no text layer (pdftotext found none), so pubkb can't clip an abstract from it, and it has no arXiv ID. ` +
          `Read the abstract from the PDF's pages (pdfPath) and pass it as text, with transcribed: pages. Nothing was changed.`,
      );
    }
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
    abstract: {
      file: `abstract/${key}.md`,
      source: next.source,
      public: isPublic,
      ...(next.clippedBy ? { clippedBy: next.clippedBy } : {}),
      ...(next.transcribed ? { transcribed: next.transcribed } : {}),
    },
  };
  await writeMeta(lib, updated);
  return finish(ctx, {
    result: current ? 'replaced' : 'added',
    ...head,
    source: next.source,
    ...(next.clippedBy ? { clippedBy: next.clippedBy } : {}),
    ...(next.transcribed ? { transcribed: next.transcribed } : {}),
    ...(wordsFound !== undefined ? { wordsFound } : {}),
    ...(unchecked ? { unchecked: true as const } : {}),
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

/** How an abstract already filed was set by hand, if it was. */
const byHand = (meta: WorkMeta): { clippedBy?: 'hand'; transcribed?: Transcribed } => ({
  ...(meta.abstract?.clippedBy === 'hand' ? { clippedBy: 'hand' as const } : {}),
  ...(meta.abstract?.transcribed ? { transcribed: meta.abstract.transcribed } : {}),
});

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

/** Words of a text, compatibility-normalized and lower case, with words split across lines by a hyphen joined. */
export function wordsOf(text: string): string[] {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/-[ \t]*\n\s*/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/**
 * How many of `abstract`'s distinct words of four letters or more are words of the work's first pages: the
 * stored text's (pdftotext's configured mode) and in reading order, which joins words hyphenated across
 * the lines of a column. Whole words, not substrings, and only the first pages, where the abstract is.
 */
async function wordShare(ctx: IngestContext, key: string, abstract: string): Promise<{ found: number; of: number }> {
  return shareIn(await firstPageWords(ctx, key), abstract);
}

/** The words of the work's first pages: the stored text's (pdftotext's configured mode) and in reading order. */
async function firstPageWords(ctx: IngestContext, key: string): Promise<Set<string>> {
  const paths = libraryPaths(ctx.libraryDir);
  const stored = (await readFile(paths.text(key), 'utf8').catch(() => '')).split('\f').slice(0, CHECK_PAGES).join('\n');
  const reading = await extractText('pdftotext', paths.pdf(key), '-', { first: 1, last: CHECK_PAGES });
  return new Set([...wordsOf(stored), ...wordsOf(reading)]);
}

/** How many of `text`'s distinct words of four letters or more are in `have`. */
function shareIn(have: Set<string>, text: string): { found: number; of: number } {
  const want = [...new Set(wordsOf(text).filter((w) => [...w].length >= 4))];
  return { found: want.filter((w) => have.has(w)).length, of: want.length };
}

type Pageless = { titleWords: number; abstractWords: number };

/**
 * When the work's text layer has none of the words pubkb knows are on its pages: none of its title's words
 * (of four letters or more) and none of `abstract`'s are words of its first pages. A layer of real text
 * has the title on page 1, so this isn't one; undecodable fonts can still pass ingest's test (textUsable)
 * when their glyphs happen to form word-like tokens. Such a layer counts as no text layer. Undefined when
 * the layer has any of those words, when the title or the abstract has no word to look for, or when the
 * work has no text layer pubkb reads.
 */
async function pagelessLayer(ctx: IngestContext, key: string, meta: WorkMeta, abstract: string): Promise<Pageless | undefined> {
  if (meta.text?.status !== 'ok' || !meta.pdf?.file || !meta.title) return undefined;
  // A PDF pdftotext can't read now can't be judged: the refusals stand.
  const have = await firstPageWords(ctx, key).catch(() => undefined);
  if (!have) return undefined;
  const title = shareIn(have, meta.title);
  const text = shareIn(have, abstract);
  if (title.of === 0 || text.of === 0 || title.found > 0 || text.found > 0) return undefined;
  return { titleWords: title.of, abstractWords: text.of };
}

const pagelessWhy = (p: Pageless): string =>
  `its first ${CHECK_PAGES} pages have none of the ${p.titleWords} words of its title, nor of the ${p.abstractWords} of that abstract, ` +
  `of four letters or more`;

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
