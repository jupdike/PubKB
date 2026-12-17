// Reading a PDF's own identifiers, title, abstract and version from its first
// pages and metadata. Pure functions over text: the ingest pipeline
// (ingest.ts) runs Poppler and the API lookups.
//
// The rule that shapes all of this: a PDF names many papers besides itself.
// DOIs and arXiv IDs in the reference list belong to other works, so the
// search stops at the references heading and prefers page 1, where a paper
// prints its own identifiers (arXiv's margin stamp, a journal's DOI line).
// Every match is then checked against the title printed on page 1, except
// arXiv's dated margin stamp, which arXiv prints only on the paper it belongs
// to (it carries a translation whose title is in another language, say).

import { normalizeArxiv, normalizeDoi, normalizeTitle } from './ids.ts';
import type { PdfInfo } from './pdftotext.ts';

export type IdSource =
  | 'arXiv stamp on page 1'
  | 'DOI in the PDF metadata'
  | 'DOI on page 1'
  | 'arXiv ID on page 1'
  | 'DOI on page 2'
  | 'arXiv ID on page 2';

export type IdCandidate = (
  | {
      kind: 'arxiv';
      id: string;
      version?: number;
      /** Found as arXiv's own margin stamp: alone on its line and dated, as arXiv prints it. */
      marginStamp?: boolean;
    }
  | { kind: 'doi'; doi: string }
) & { from: IdSource };

/** Pages of pdftotext output, which separates them with form feeds. */
export function splitPages(text: string): string[] {
  const pages = text.split('\f');
  if (pages.length > 1 && pages.at(-1)!.trim() === '') pages.pop();
  return pages;
}

const REFERENCES_HEADING = /^\s*(?:\d+\.?\s+|[IVX]+\.\s+)?(?:references|bibliography|works cited|literature cited)\s*$/im;

/** The part of a page before the reference list starts, if it starts there. */
export function beforeReferences(page: string): string {
  const m = REFERENCES_HEADING.exec(page);
  return m ? page.slice(0, m.index) : page;
}

// arXiv:1706.03762v7 [cs.CL] 2 Aug 2023, or old-style arXiv:hep-th/9711200v2.
const ARXIV_ID = String.raw`(\d{4}\.\d{4,5}|[a-z]+(?:-[a-z]+)*(?:\.[A-Z]{2})?\/\d{7})(?:v(\d+))?`;
const ARXIV_STAMP = new RegExp(String.raw`arXiv:\s*${ARXIV_ID}\s*\[[^\]\n]{2,20}\]`, 'g');
// A line that is nothing but the stamp, as pdftotext -layout prints the rotated margin text.
const STAMP_LINE = new RegExp(String.raw`^\s*arXiv:\s*${ARXIV_ID}\s*\[[^\]\n]{2,20}\][\s\w]{0,20}$`);

/** Text without the lines that are nothing but arXiv's margin stamp. */
export function withoutStampLines(text: string): string {
  return text
    .split('\n')
    .filter((line) => !STAMP_LINE.test(line.replace(/\f/g, '')))
    .join('\n');
}

// arXiv's margin stamp exactly as arXiv prints it: alone on its line, with the category and the date.
// A reference to a paper ("arXiv:1706.03762 [cs.CL], 2017.") isn't dated this way.
const MONTH = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)';
const MARGIN_STAMP = new RegExp(String.raw`^[ \t]*arXiv:\s*${ARXIV_ID}\s*\[[^\]\n]{2,20}\][ \t]+\d{1,2}[ \t]+${MONTH}[ \t]+\d{4}[ \t]*$`, 'gm');
const ARXIV_MENTION = new RegExp(String.raw`arXiv:\s*${ARXIV_ID}\b`, 'gi');
const DOI = /\b10\.\d{4,9}\/[^\s"'<>]+/g;

/** DOIs in running text, with trailing punctuation trimmed (keeping balanced parentheses). */
export function doisIn(text: string): string[] {
  const found: string[] = [];
  for (const [raw] of text.matchAll(DOI)) {
    let doi = raw;
    for (;;) {
      const trimmed = doi.replace(/[.,;:'\]}>]+$/, '');
      const unbalanced = trimmed.endsWith(')') && (trimmed.match(/\(/g)?.length ?? 0) < (trimmed.match(/\)/g)?.length ?? 0);
      const next = unbalanced ? trimmed.slice(0, -1) : trimmed;
      if (next === doi) break;
      doi = next;
    }
    const n = normalizeDoi(doi);
    if (n) found.push(n);
  }
  return found;
}

function arxivIn(text: string, re: RegExp): { id: string; version?: number }[] {
  const out: { id: string; version?: number }[] = [];
  for (const m of text.matchAll(re)) {
    const id = normalizeArxiv(m[1]!);
    if (id) out.push({ id, ...(m[2] ? { version: Number(m[2]) } : {}) });
  }
  return out;
}

/**
 * The identifiers a PDF might carry for itself, strongest first: arXiv's
 * margin stamp, a DOI in the PDF's metadata, DOIs and arXiv IDs on page 1,
 * then on page 2. Text after a references heading is ignored.
 *
 * `pages` may hold more than one extraction of a page (layout and reading
 * order): each entry is one page's text, numbered from 1.
 */
export function findIdentifiers(pages: { page: number; text: string }[], meta?: PdfInfo): IdCandidate[] {
  const out: IdCandidate[] = [];
  const seen = new Set<string>();
  const add = (c: IdCandidate) => {
    const k = c.kind === 'arxiv' ? `arxiv:${c.id}` : `doi:${c.doi}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(c);
  };
  const addDoi = (doi: string, from: IdSource) => {
    const a = normalizeArxiv(doi);
    if (a) add({ kind: 'arxiv', id: a, from });
    else add({ kind: 'doi', doi, from });
  };
  const text = (n: number) => pages.filter((p) => p.page === n).map((p) => beforeReferences(p.text)).join('\n');

  const margin = new Set(arxivIn(text(1), MARGIN_STAMP).map((a) => a.id));
  for (const a of arxivIn(text(1), ARXIV_STAMP)) {
    add({ kind: 'arxiv', ...a, ...(margin.has(a.id) ? { marginStamp: true } : {}), from: 'arXiv stamp on page 1' });
  }
  for (const doi of metadataDois(meta)) addDoi(doi, 'DOI in the PDF metadata');
  for (const doi of doisIn(text(1))) addDoi(doi, 'DOI on page 1');
  for (const a of arxivIn(text(1), ARXIV_MENTION)) add({ kind: 'arxiv', ...a, from: 'arXiv ID on page 1' });
  for (const doi of doisIn(text(2))) addDoi(doi, 'DOI on page 2');
  for (const a of arxivIn(text(2), ARXIV_MENTION)) add({ kind: 'arxiv', ...a, from: 'arXiv ID on page 2' });
  return out;
}

/** DOIs in the information dictionary (a doi key, Subject, Keywords) and the XMP packet. */
export function metadataDois(meta?: PdfInfo): string[] {
  if (!meta) return [];
  const fields = Object.entries(meta.info)
    .filter(([k]) => /^(doi|subject|keywords|title|identifier)$/i.test(k))
    .map(([, v]) => v);
  const xmp = meta.xmp ? [...meta.xmp.matchAll(/<(?:prism:doi|pdfx:doi|dc:identifier|crossmark:DOI)\b[^>]*>([\s\S]*?)<\//gi)].map((m) => m[1]!) : [];
  return [...new Set([...fields, ...xmp].flatMap(doisIn))];
}

/**
 * Whether a title is printed on a page: 'exact' when its normalized form is a
 * substring of the page's, 'words' when nearly all its words are there (math
 * and line breaks can spoil an exact match), or false.
 */
export function titleOnPage(title: string, page: string): 'exact' | 'words' | false {
  const t = normalizeTitle(title);
  if (!t) return false;
  // Rejoin words hyphenated across lines, and letter-spaced words, before comparing.
  const p = normalizeTitle(joinSpacedLetters(page.replace(/(\p{L})-\n\s*(\p{L})/gu, '$1$2')));
  if (` ${p} `.includes(` ${t} `)) return 'exact';
  const words = t.split(' ').filter((w) => w.length >= 3);
  if (words.length < 4) return false;
  const onPage = new Set(p.split(' '));
  const present = words.filter((w) => onPage.has(w)).length;
  return present / words.length >= 0.85 ? 'words' : false;
}

/**
 * Closes up letter-spaced words, as typeset or OCR'd headings have them:
 * "P r o g r a m m i n g" becomes "Programming". Only runs of four or more
 * single letters, so ordinary text such as "a b" is left alone.
 */
export function joinSpacedLetters(text: string): string {
  return text.replace(/(?<![\p{L}\p{N}])\p{L}(?: \p{L}){3,}(?![\p{L}\p{N}])/gu, (run) => run.replace(/ /g, ''));
}

const NOT_A_TITLE = /^(untitled|microsoft (word|powerpoint)|title)\b|\.(dvi|tex|docx?|pdf|ps|indd)$|^[\w.-]+$/i;
const NOT_A_TITLE_LINE = /arxiv:|doi|https?:|www\.|@|©|\(c\)|copyright|journal|proceedings|vol\.|volume|issn|preprint|submitted|accepted/i;

/**
 * A title to search for when no identifier matched: the PDF's Title field if
 * it looks like one, otherwise the first line of page 1 that looks like a
 * title (several words, no stamp, DOI, URL, e-mail or copyright line). A title
 * broken across lines continues on lines that start in lower case ("Computer
 * Programming / as an Art").
 */
export function guessTitle(page1: string, meta?: PdfInfo): string | undefined {
  const fromMeta = meta?.info.Title?.trim();
  if (fromMeta && !NOT_A_TITLE.test(fromMeta) && fromMeta.split(/\s+/).length >= 3 && fromMeta.length <= 300) return fromMeta;
  const lines = page1.split('\n').map((raw) => joinSpacedLetters(raw.replace(/\s+/g, ' ').trim()));
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    if (!line || NOT_A_TITLE_LINE.test(line)) continue;
    if (!/\p{Lu}/u.test(line[0]!) && !/^\d/.test(line)) continue;
    for (let j = i + 1; j < Math.min(lines.length, i + 3) && /^\p{Ll}/u.test(lines[j]!) && !NOT_A_TITLE_LINE.test(lines[j]!); j++) {
      line = `${line} ${lines[j]}`;
    }
    if (line.split(' ').length < 3 || line.length > 300) continue;
    return line;
  }
  return undefined;
}

// 1 Introduction, 2. Results, I. INTRODUCTION: short lines, case-sensitive.
const NUMBERED_HEADING = /^\s*(?:\d+|[IVX]+)\.?\s+\p{Lu}[\p{L}\s,:-]{2,60}$/u;
const NAMED_HEADING =
  /^\s*(?:introduction\s*$|keywords\b|key words\b|index terms\b|ccs concepts\b|categories and subject descriptors\b|(?:\d{4}\s+)?acm subject classification\b|acm reference format\b|(?:\d{4}\s+)?mathematics subject classification\b|ams subject classification\b|msc\b)/i;
const isHeading = (line: string) => NUMBERED_HEADING.test(line) || NAMED_HEADING.test(line) || REFERENCES_HEADING.test(line);
// "Abstract" alone, "Abstract. …", "Abstract—…", "ABSTRACT …" — but not a title such as "Abstract Interpretation: …".
const ABSTRACT_HEADING = /^\s*(?:abstract|a b s t r a c t)\s*(?:[.:\u2014\u2013-]\s*(.*))?$/i;
const ABSTRACT_CAPS = /^\s*ABSTRACT\s+(.*)$/;
const abstractStart = (line: string) => ABSTRACT_HEADING.exec(line) ?? ABSTRACT_CAPS.exec(line);
const MAX_ABSTRACT = 5000;

/**
 * Clips the abstract from extracted text: the block between an "Abstract"
 * heading (or run-in "Abstract. …") and the first section heading or keyword
 * line. Reading-order text (pdftotext without -layout) works best for
 * two-column papers. Undefined when there's no such block, or it doesn't end
 * within a few thousand characters.
 */
export function clipAbstract(text: string): string | undefined {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => abstractStart(l));
  if (start < 0) return undefined;
  const body: string[] = [abstractStart(lines[start]!)![1] ?? ''];
  let ended = false;
  for (const raw of lines.slice(start + 1)) {
    const line = raw.replace(/\f/g, '');
    if (isHeading(line)) {
      ended = true;
      break;
    }
    if (STAMP_LINE.test(line)) {
      // The margin stamp lands mid-abstract with blank lines around it: drop it and rejoin the sentence it cut.
      while (body.length > 1 && !body[body.length - 1]!.trim()) body.pop();
      continue;
    }
    body.push(line);
    if (body.join(' ').length > MAX_ABSTRACT) return undefined;
  }
  if (!ended) return undefined;
  const abstract = body
    .join('\n')
    .replace(/(\p{L})-\n\s*(\p{Ll})/gu, '$1$2')
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n');
  return abstract.length >= 50 ? abstract : undefined;
}

/**
 * A token that reads as a word: lower case, Capitalised or ALL CAPS (or a run of
 * CJK and other caseless letters), with an apostrophe or hyphen inside, opening
 * brackets or quotes before and closing punctuation after. "iZcfeQt4" is not one.
 */
const WORD = /^[("'[“‘]*(?:\p{Lu}?\p{Ll}+|\p{Lu}+|\p{Lo}+)(?:['’-]\p{L}+)*[-)"'\].,;:!?”’]*$/u;

/**
 * False when pdftotext found no real text layer: too little text, mostly
 * symbols and replacement characters (a scanned PDF), or letters that don't
 * form words (fonts whose encoding pdftotext can't decode, which turn
 * "Introduction" into "Ã Ä8ÅÂÆ:ÇHÈÉ"). Real papers, math-heavy ones included,
 * have two words in three or more; undecodable fonts, about one in ten.
 */
export function textUsable(text: string): boolean {
  const chars = text.replace(/\s+/g, '');
  if (chars.length < 100) return false;
  const letters = chars.match(/\p{L}/gu)?.length ?? 0;
  const replacement = chars.match(/�/g)?.length ?? 0;
  if (letters / chars.length < 0.5 || replacement / chars.length >= 0.05) return false;
  const tokens = text.split(/\s+/).filter(Boolean);
  const words = tokens.filter((t) => WORD.test(t)).length;
  return words / tokens.length >= 0.4;
}
