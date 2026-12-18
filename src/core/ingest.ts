// The ingest pipeline (PLAN.md phase 3), shared by `pubkb ingest` and the
// pubkb_ingest MCP tool: PDF → SHA-256 → its own DOI or arXiv ID → OpenAlex →
// text, abstract and meta → data/pdf/<key>.pdf. Then, when given a brain
// writer, the work goes to the brain (src/core/brain.ts).
//
// Order of writes, chosen so a crash at any point leaves nothing half-done:
//   1. Copy the PDF to a temporary file beside data/pdf/<key>.pdf, check its
//      hash, then link it into place, which fails rather than overwrite. A copy
//      (not a rename) works when the library is on another drive, and leaves
//      the source alone until the end.
//   2. Write data/text/<key>.txt and data/abstract/<key>.md atomically.
//   3. Write data/meta/<key>.json atomically. This is the commit point: until
//      the meta file exists the work isn't in the library, and `pubkb serve`
//      and the SHA-256 check don't see it.
//   4. Remove the source file, if it was in the inbox.
// A crash before 3 leaves files nobody points to. Running ingest again
// re-resolves the PDF, finds its own copy at data/pdf/<key>.pdf (same hash) and
// carries on. A crash between 3 and 4 leaves the PDF in the inbox; ingesting
// it again reports `exists`.

import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, link, open, readdir, readFile, realpath, rename, rm, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { ArxivClient, ArxivEntry } from './arxiv.ts';
import type { PublicAbstractPolicy } from './config.ts';
import { writeFileAtomic, tempName } from './fsutil.ts';
import {
  clipAbstract,
  findIdentifiers,
  guessTitle,
  type IdCandidate,
  splitPages,
  textUsable,
  titleOnPage,
} from './identify.ts';
import { normalizeArxiv, normalizeDoi, normalizeOrcid, normalizeTitle, parseHal, parseWorkRef } from './ids.ts';
import { libraryPaths } from './library.ts';
import { AUTHORS_FROM, type MetaAuthor, resolveAuthors } from './authors.ts';
import { type OrcidClient, withSurnames } from './surnames.ts';
import { AliasIndex, type GarbledMark, listMetaKeys, mintPkbKey, type PdfVersion, readMeta, type Transcribed, type WorkMeta, writeMeta } from './meta.ts';
import { isPreprintOnly, type OpenAlexClient, sharesAuthor, shortId, type Work } from './openalex.ts';
import type { SyncResult } from './brain.ts';
import { extractText, type PdfInfo, pdfInfo, popplerVersion } from './pdftotext.ts';

export interface IngestContext {
  libraryDir: string;
  publicAbstracts: PublicAbstractPolicy;
  textExtraction: string;
  openalex: OpenAlexClient;
  arxiv: ArxivClient;
  /** For authors' surnames. Without one, surnames are guessed (or kept from the meta file), and ORCID isn't asked. */
  orcid?: OrcidClient;
  /** When given, each added, replaced or known work is written to the brain after the library. */
  brain?: { syncWork(key: string): Promise<SyncResult> };
  now?: () => Date;
}

/** What writing a work to the brain did, or why it couldn't. The library is written either way. */
export type BrainOutcome = SyncResult | { error: string };

export interface IngestOptions {
  /** The human's choice of identifier (W-id, DOI or arXiv ID), for a PDF that went to review. */
  id?: string;
  /**
   * The human's word that the PDF is a reprint (of the work this names: W-id, DOI or arXiv ID). The work is
   * filed under the original's key, and the record the PDF was identified as becomes an alias.
   */
  reprintOf?: string;
  /**
   * The human's word that the PDF is a work OpenAlex doesn't have (a tech report, a thesis): it's filed
   * under a new PKB- key, with no OpenAlex lookup. Never chosen automatically (CLAUDE.md, rule 6).
   */
  newWork?: NewWork;
}

/** What the human says about a new PKB- work. */
export interface NewWork {
  /** The year the human gives: the work's earliest public date. */
  year: number;
  /** Default: the PDF's Title field, or else the title read from page 1 (noted in discrepancies). */
  title?: string;
  /** A HAL ID or URL (hal-00637048, https://hal.science/hal-00637048v1). */
  hal?: string;
  /** Which version the PDF is: techreport, preprint or published. */
  version?: PdfVersion;
  /** Its authors, in order, each by OpenAlex author ID (A…) or ORCID: looked up in OpenAlex, never by name. */
  authors?: string[];
}

/** The versions --new accepts: a reprint names an original, which a PKB- work doesn't have. */
export const NEW_WORK_VERSIONS: readonly PdfVersion[] = ['techreport', 'preprint', 'published'];

export interface Candidate {
  /** OpenAlex W-id, when OpenAlex knows the work. */
  key?: string;
  title?: string;
  year?: number;
  doi?: string;
  /** Where pubkb found it, and why it didn't count as a match. */
  note: string;
}

export type IngestResult =
  | {
      /** `upgraded`: added to the library, and an existing stub in the brain became Verified. */
      result: 'added' | 'replaced' | 'upgraded';
      file: string;
      key: string;
      title?: string;
      version?: PdfVersion;
      versionFrom: string;
      identifiedBy: string;
      aliases: string[];
      text: 'ok' | 'unavailable';
      abstract?: 'arxiv' | 'pdf';
      /** The PDF this one replaced (result `replaced`), kept in ingest/review/. */
      previous?: { sha256?: string; version?: string; keptAs: string };
      /** False when the source was outside the inbox: it's copied, never removed. */
      sourceRemoved: boolean;
      warnings: string[];
      brain?: BrainOutcome;
    }
  | { result: 'exists'; file: string; key: string; brain?: BrainOutcome }
  | {
      result: 'review';
      file: string;
      reason: string;
      /** Where the PDF is now, relative to the library. */
      movedTo: string;
      note: string;
      /** The work the library already has, when that's the reason. */
      key?: string;
      candidates: Candidate[];
    }
  | { result: 'error'; file: string; message: string };

/** Ingests one PDF, or every PDF in a folder (default: the inbox, not its review/ folder). */
export async function ingest(target: string | undefined, ctx: IngestContext, opts: IngestOptions = {}): Promise<IngestResult[]> {
  let newAuthors: MetaAuthor[] | undefined;
  const where = path.resolve(target ?? libraryPaths(ctx.libraryDir).ingest);
  const info = await stat(where).catch(() => null);
  if (!info) throw new Error(`No such file or folder: ${where}`);
  const files = info.isDirectory()
    ? (await readdir(where, { withFileTypes: true }))
        .filter((e) => e.isFile() && !e.name.startsWith('.') && /\.pdf$/i.test(e.name))
        .map((e) => path.join(where, e.name))
        .sort()
    : [where];
  if (opts.id && files.length !== 1) throw new Error('--id names one work, so give it one PDF.');
  if (opts.reprintOf && files.length !== 1) throw new Error('--reprint-of names one original, so give it one PDF.');
  if (opts.newWork) {
    if (info.isDirectory() || files.length !== 1) throw new Error('--new files one PDF as a new work, so give it one PDF, not a folder.');
    if (opts.id || opts.reprintOf) throw new Error('--new is for a work OpenAlex doesn\'t have, so it takes neither --id nor --reprint-of.');
    checkNewWork(opts.newWork, (ctx.now ?? (() => new Date()))());
    // The authors are looked up before anything is touched, so a wrong ID changes nothing.
    if (opts.newWork.authors?.length) newAuthors = await resolveAuthors(ctx.openalex, opts.newWork.authors);
  }
  const results: IngestResult[] = [];
  for (const file of files) {
    let r: IngestResult;
    try {
      r = await ingestFile(file, ctx, opts, newAuthors);
    } catch (err) {
      r = { result: 'error', file, message: (err as Error).message };
    }
    // The brain comes after the library is committed, so a brain failure loses nothing:
    // `pubkb sync` (or the next ingest of the same PDF) finishes the job.
    if (ctx.brain && (r.result === 'added' || r.result === 'replaced' || r.result === 'exists')) {
      try {
        r.brain = await ctx.brain.syncWork(r.key);
      } catch (err) {
        r.brain = { error: (err as Error).message };
      }
      // A Resolved (or Unresolved) stub got its PDF: the library added the work, the brain upgraded it.
      if (r.result === 'added' && 'upgradedFrom' in r.brain && r.brain.upgradedFrom) r.result = 'upgraded';
    }
    results.push(r);
  }
  return results;
}

type Identified = { work: Work; by: string; notes: string[]; extraAliases: string[]; arxivEntry?: ArxivEntry; matched?: IdCandidate };
type Unidentified = { reason: string; candidates: Candidate[] };

/**
 * Ingests one PDF. `newAuthors`: the authors of a new work, already looked up (ingest() does so before
 * touching anything); without them, ingestFile looks up `opts.newWork.authors` itself.
 */
export async function ingestFile(file: string, ctx: IngestContext, opts: IngestOptions = {}, newAuthors?: MetaAuthor[]): Promise<IngestResult> {
  const paths = libraryPaths(ctx.libraryDir);
  const now = ctx.now ?? (() => new Date());
  const warnings: string[] = [];
  file = path.resolve(file);

  if (!(await isPdf(file))) return { result: 'error', file, message: "This isn't a PDF (no %PDF- header)." };

  // 1. Same bytes already in the library: change nothing (CLAUDE.md, hard rule 5).
  const sha256 = await sha256File(file);
  const known = await findBySha(ctx.libraryDir, sha256);
  if (known) return { result: 'exists', file, key: known };

  // 2. Text: the whole PDF in the configured mode, and pages 1–2 in reading
  //    order, which reads two-column abstracts and margin stamps better.
  const poppler = (await popplerVersion()) ?? undefined;
  let meta: PdfInfo | undefined;
  try {
    meta = await pdfInfo(file);
  } catch (err) {
    warnings.push(`pdfinfo failed, so the PDF's metadata wasn't read: ${(err as Error).message}`);
  }
  const fullText = await extractText(ctx.textExtraction, file);
  const usable = textUsable(fullText);
  const layoutPages = usable ? splitPages(fullText) : [];
  const readingPages = usable ? splitPages(await extractText('pdftotext', file, '-', { first: 1, last: 2 })) : [];
  const page1 = [layoutPages[0] ?? '', readingPages[0] ?? ''].join('\n');
  const pages = [layoutPages, readingPages].flatMap((ps) => ps.slice(0, 2).map((text, i) => ({ page: i + 1, text })));
  const ids = findIdentifiers(pages, meta);

  // 2a. The human's word: a new PKB- work, not looked up anywhere.
  if (opts.newWork) {
    const authors = newAuthors ?? (opts.newWork.authors?.length ? await resolveAuthors(ctx.openalex, opts.newWork.authors) : []);
    return fileNewWork(file, ctx, opts.newWork, authors, { sha256, meta, fullText, usable, layoutPages, readingPages, page1, poppler, warnings });
  }

  // 3. Identify the work.
  const found = await identify(ctx, { ids, page1, usable, readingPage1: readingPages[0] ?? layoutPages[0] ?? '', meta }, opts);
  if ('reason' in found) return toReview(file, ctx, sha256, meta, ids, found);

  // 3a. The key: the published version's W-id (or a preprint's, until there is one), or, for a
  //     reprint the human named, the original's.
  let key: string;
  let keyWork: Work;
  let preprintWork: Work | undefined;
  let reprintWork: Work | undefined;
  let aliases: string[];
  let pdfVersion: PdfVersion | undefined;
  let versionFrom: string;
  if (opts.reprintOf) {
    const original = await reprintOriginal(ctx.openalex, found.work, opts.reprintOf);
    key = shortId(original.id);
    keyWork = original;
    reprintWork = found.work;
    aliases = unique([shortId(found.work.id), ...found.extraAliases].filter((a) => a !== key));
    pdfVersion = 'reprint';
    versionFrom = reprintFrom(found.work, original);
  } else {
    const version = await ctx.openalex.findPublishedVersion(found.work);
    if (version.kind === 'ambiguous') {
      return toReview(file, ctx, sha256, meta, ids, {
        reason: 'OpenAlex has several published versions of this preprint; choose one and ingest again with --id.',
        candidates: [version.preprint, ...version.candidates].map((w) => candidateOf(w, w === version.preprint ? 'the preprint' : 'a published version')),
      });
    }
    key = version.key;
    keyWork = version.kind === 'found' ? version.published : version.kind === 'published' ? version.work : version.preprint;
    preprintWork = version.kind === 'found' || version.kind === 'preprint-only' ? version.preprint : undefined;
    aliases = unique([...version.aliases, ...found.extraAliases].filter((a) => a !== key));
    // 4. Which version this PDF is.
    ({ version: pdfVersion, from: versionFrom } = decideVersion(ids, keyWork));
  }
  const arxivId =
    (found.matched?.kind === 'arxiv' ? found.matched.id : undefined) ??
    workArxivId(keyWork) ??
    (preprintWork ? workArxivId(preprintWork) : undefined);

  // 5. Does the library already file this work, under this key or another?
  for (const alias of aliases) {
    if ((await new AliasIndex(ctx.libraryDir).resolve(alias)).kind === 'canonical') {
      return toReview(file, ctx, sha256, meta, ids, {
        reason: reprintWork
          ? `The library already files ${alias}, the record this PDF is. To file that work as a reprint of ${key}, run \`pubkb reprint ${alias} --of ${key}\`.`
          : `The library files this work under ${alias}, which is now an alias of ${key} (the published version). Renaming a work's files isn't built yet.`,
        candidates: [candidateOf(keyWork, reprintWork ? 'the original' : 'the published version')],
      }, alias);
    }
  }
  const resolved = await new AliasIndex(ctx.libraryDir).resolve(key);
  let previous: WorkMeta | undefined;
  if (resolved.kind !== 'unknown') {
    previous = await readMeta(ctx.libraryDir, resolved.key);
    // A PDF of unknown version (an extended abstract, a draft) is no better than a preprint, and a
    // reprint's page numbers aren't the ones people cite, so the published version replaces those too.
    const upgrade = previous.version !== 'published' && pdfVersion === 'published';
    if (!upgrade || resolved.key !== key) {
      return toReview(file, ctx, sha256, meta, ids, {
        reason:
          `The library already has a PDF of this work (${resolved.key}, ${previous.version ?? 'version unknown'}); ` +
          `this one is ${pdfVersion ?? 'of unknown version'} (${versionFrom}). ` +
          `Only a published version replaces a preprint, a reprint or a PDF of unknown version.`,
        candidates: [],
      }, resolved.key);
    }
  }

  // 6. Abstract: arXiv's when there's an arXiv ID, else clipped from the PDF.
  let abstract: { text: string; source: 'arxiv' | 'pdf' } | undefined;
  let arxivEntry = found.arxivEntry;
  if (arxivId) {
    try {
      arxivEntry ??= await ctx.arxiv.getEntry(arxivId);
      if (arxivEntry?.summary) abstract = { text: arxivEntry.summary, source: 'arxiv' };
      else if (!arxivEntry) warnings.push(`arXiv doesn't know ${arxivId}.`);
    } catch (err) {
      warnings.push(`arXiv lookup failed (${(err as Error).message}); the abstract was clipped from the PDF instead.`);
    }
  }
  if (!abstract && usable) {
    const clipped = clipAbstract(readingPages.slice(0, 2).join('\n')) ?? clipAbstract(layoutPages.slice(0, 2).join('\n'));
    if (clipped) abstract = { text: clipped, source: 'pdf' };
  }
  // A PDF that replaces another keeps the abstract set by hand for it (clipped, or transcribed from the
  // pages of a PDF whose text layer was garbled or missing), when nothing better was found.
  let clippedBy: 'hand' | undefined;
  let transcribed: Transcribed | undefined;
  const handSet = previous?.abstract?.clippedBy === 'hand' || previous?.abstract?.transcribed;
  if (!abstract && handSet && previous?.abstract?.file) {
    const kept = (await readFile(paths.abstract(key), 'utf8').catch(() => '')).trim();
    if (kept) {
      abstract = { text: kept, source: 'pdf' };
      if (previous.abstract.transcribed) {
        transcribed = previous.abstract.transcribed;
        warnings.push(
          `No abstract found in this PDF; the one ${transcribed === 'human' ? 'the human gave' : 'transcribed from the pages of'} the PDF it replaced is kept.`,
        );
      } else {
        clippedBy = 'hand';
        warnings.push('No abstract found in this PDF; the one clipped by hand from the PDF it replaced is kept.');
      }
    }
  }
  // The human's garbled mark was about the old PDF's text layer, not this one's.
  if (previous?.text?.garbled) {
    warnings.push("The human had marked the replaced PDF's text layer garbled; this PDF's text isn't marked. Mark it too if it's garbled as well.");
  }

  // 7. Meta.
  const workMeta = buildMeta({
    key,
    aliases: unique([...(previous?.aliases ?? []), ...aliases]),
    keyWork,
    preprintWork,
    reprintWork,
    arxivId,
    arxivEntry,
    pdfVersion,
    versionFrom,
    identifiedBy: found.by,
    notes: found.notes,
    pdf: { sha256, source: `file:${path.basename(file)}`, addedAt: now().toISOString(), pages: meta?.pages ?? (usable ? layoutPages.length : undefined) },
    text: usable ? 'ok' : 'unavailable',
    textTool: ctx.textExtraction,
    poppler,
    abstract: abstract && {
      source: abstract.source,
      public: abstract.source === 'arxiv' && ctx.publicAbstracts === 'arxiv-cc0',
      ...(clippedBy ? { clippedBy } : {}),
      ...(transcribed ? { transcribed } : {}),
    },
    brain: previous?.brain,
  });

  // Surnames: ORCID's family names (cached), else guesses.
  if (workMeta.authors?.length) {
    const s = await withSurnames(workMeta.authors, ctx.orcid, previous?.authors);
    workMeta.authors = s.authors;
    warnings.push(...s.warnings);
  }

  // 8. Write, in the order explained at the top of this file.
  let keptAs: string | undefined;
  if (previous) keptAs = await keepReplacedPdf(ctx.libraryDir, key, previous, sha256, now());
  await placePdf(file, paths.pdf(key), sha256, { replace: Boolean(previous) });
  if (usable) await writeFileAtomic(paths.text(key), fullText);
  else await rm(paths.text(key), { force: true });
  if (abstract) await writeFileAtomic(paths.abstract(key), `${abstract.text}\n`);
  else await rm(paths.abstract(key), { force: true });
  await writeMeta(ctx.libraryDir, workMeta);
  const sourceRemoved = await removeIfInbox(file, ctx.libraryDir);

  return {
    result: previous ? 'replaced' : 'added',
    file,
    key,
    ...(workMeta.title ? { title: workMeta.title } : {}),
    ...(pdfVersion ? { version: pdfVersion } : {}),
    versionFrom,
    identifiedBy: found.by,
    aliases: workMeta.aliases ?? [],
    text: usable ? 'ok' : 'unavailable',
    ...(abstract ? { abstract: abstract.source } : {}),
    ...(previous && keptAs ? { previous: { sha256: previous.pdf?.sha256, version: previous.version, keptAs } } : {}),
    sourceRemoved,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// A new PKB- work (the human's word)

/** Throws when the human's description of a new work can't be used; nothing has been touched yet. */
export function checkNewWork(n: NewWork, now: Date): void {
  if (!Number.isInteger(n.year) || n.year < 1000 || n.year > now.getUTCFullYear() + 1) {
    throw new Error(`--new needs the work's year from the human (--year), a whole year up to ${now.getUTCFullYear() + 1}.`);
  }
  if (n.version && !NEW_WORK_VERSIONS.includes(n.version)) {
    throw new Error(`--version for a new work is one of ${NEW_WORK_VERSIONS.join(', ')}, not ${n.version}.`);
  }
  if (n.hal && !parseHal(n.hal)) throw new Error(`${n.hal} isn't a HAL ID (hal-00637048) or a HAL URL.`);
  if (n.title !== undefined && !n.title.trim()) throw new Error('--title is empty.');
}

/**
 * Files the PDF under a newly minted PKB- key, on the human's word that OpenAlex doesn't have the
 * work. No lookup of the work: its identifiers, year, version and authors are the human's (the authors
 * named by OpenAlex author ID or ORCID and looked up as people, since a Person needs one of those). It
 * has no references and no venue. A HAL ID the library already files is refused, changing nothing.
 */
async function fileNewWork(
  file: string,
  ctx: IngestContext,
  n: NewWork,
  authors: MetaAuthor[],
  pdf: {
    sha256: string;
    meta?: PdfInfo;
    fullText: string;
    usable: boolean;
    layoutPages: string[];
    readingPages: string[];
    page1: string;
    poppler?: string;
    warnings: string[];
  },
): Promise<IngestResult> {
  const paths = libraryPaths(ctx.libraryDir);
  const now = ctx.now ?? (() => new Date());
  const hal = n.hal ? parseHal(n.hal) : undefined;
  if (hal) {
    for (const key of await listMetaKeys(ctx.libraryDir)) {
      const m = await readMeta(ctx.libraryDir, key).catch(() => undefined);
      if (m?.ids?.hal === hal.id) throw new Error(`The library already files ${hal.id} as ${key}. Nothing moved.`);
    }
  }

  const discrepancies: string[] = [];
  let title = n.title?.trim().replace(/\s+/g, ' ');
  if (!title) {
    const field = pdf.meta?.info.Title?.trim().replace(/\s+/g, ' ');
    const guess = pdf.usable ? guessTitle(pdf.readingPages[0] ?? pdf.layoutPages[0] ?? '', pdf.meta) : undefined;
    title = field || guess;
    if (!title) throw new Error("The PDF has no Title field and no title could be read from page 1: give the work's title.");
    discrepancies.push(`Title read from the PDF's ${field ? 'Title field' : 'page 1'}; the human gave none.`);
  }
  if (pdf.usable && !titleOnPage(title, pdf.page1)) discrepancies.push("The title isn't on page 1.");

  let abstract: string | undefined;
  if (pdf.usable) abstract = clipAbstract(pdf.readingPages.slice(0, 2).join('\n')) ?? clipAbstract(pdf.layoutPages.slice(0, 2).join('\n'));

  const key = await mintPkbKey(ctx.libraryDir);
  const halNote = hal ? `HAL ${hal.id}${hal.version ? `v${hal.version}` : ''}` : undefined;
  const versionFrom = n.version
    ? `the human's word: ${n.version}${halNote ? ` (${halNote})` : ''}`
    : "not given: filed as a new work on the human's word";
  const identifiedBy = `--new (the human's word: a work OpenAlex doesn't have)${halNote ? `, ${halNote}` : ''}`;
  const file_ = (dir: string, ext: string) => `${dir}/${key}.${ext}`;
  const named = await withSurnames(authors, ctx.orcid);
  pdf.warnings.push(...named.warnings);
  const workMeta: WorkMeta = {
    key,
    aliases: [],
    status: 'verified',
    ...(n.version ? { version: n.version } : {}),
    versionFrom,
    identifiedBy,
    ids: hal ? { hal: hal.id } : {},
    title,
    year: n.year,
    years: n.version ? { [n.version]: n.year } : {},
    authors: named.authors,
    ...(authors.length ? { authorsFrom: AUTHORS_FROM } : {}),
    references: [],
    pdf: {
      file: file_('pdf', 'pdf'),
      sha256: pdf.sha256,
      source: `file:${path.basename(file)}`,
      addedAt: now().toISOString(),
      ...(pdf.meta?.pages || pdf.usable ? { pages: pdf.meta?.pages ?? pdf.layoutPages.length } : {}),
    },
    text: {
      ...(pdf.usable ? { file: file_('text', 'txt') } : {}),
      status: pdf.usable ? 'ok' : 'unavailable',
      tool: ctx.textExtraction,
      ...(pdf.poppler ? { poppler: pdf.poppler } : {}),
    },
    ...(abstract ? { abstract: { file: file_('abstract', 'md'), source: 'pdf', public: false } } : {}),
    discrepancies,
  };

  // The same order of writes as any other work; the meta file is the commit point.
  await placePdf(file, paths.pdf(key), pdf.sha256, { replace: false });
  if (pdf.usable) await writeFileAtomic(paths.text(key), pdf.fullText);
  if (abstract) await writeFileAtomic(paths.abstract(key), `${abstract}\n`);
  await writeMeta(ctx.libraryDir, workMeta);
  const sourceRemoved = await removeIfInbox(file, ctx.libraryDir);
  return {
    result: 'added',
    file,
    key,
    title,
    ...(n.version ? { version: n.version } : {}),
    versionFrom,
    identifiedBy,
    aliases: [],
    text: pdf.usable ? 'ok' : 'unavailable',
    ...(abstract ? { abstract: 'pdf' as const } : {}),
    sourceRemoved,
    warnings: pdf.warnings,
  };
}

// ---------------------------------------------------------------------------
// Identification

async function identify(
  ctx: IngestContext,
  pdf: { ids: IdCandidate[]; page1: string; readingPage1: string; usable: boolean; meta?: PdfInfo },
  opts: IngestOptions,
): Promise<Identified | Unidentified> {
  const { openalex } = ctx;

  if (opts.id) {
    const work = await openalex.getWork(opts.id);
    if (!work) throw new Error(`OpenAlex doesn't know ${opts.id}.`);
    const ref = parseWorkRef(opts.id);
    const notes = pdf.usable && !titleOnPage(titleOf(work), pdf.page1) ? [`The title isn't on page 1; the human chose ${opts.id}.`] : [];
    const matched: IdCandidate | undefined = ref?.kind === 'arxiv' ? { kind: 'arxiv', id: ref.id, from: 'arXiv ID on page 1' } : undefined;
    return { work, by: `--id ${opts.id} (chosen by the human)`, notes, extraAliases: [], ...(matched ? { matched } : {}) };
  }

  const tried: Candidate[] = [];
  if (!pdf.usable) {
    return {
      reason: "The PDF has no usable text layer (scanned, or fonts pdftotext can't decode), so its title can't be checked against page 1. Ingest it with --id.",
      candidates: pdf.ids.map((c) => ({ note: `${label(c)} (${c.from})` })),
    };
  }

  // Identifiers, strongest first. Lookups by ID are free; at most six.
  for (const c of pdf.ids.slice(0, 6)) {
    const work = c.kind === 'arxiv' ? await openalex.getWorkByArxiv(c.id) : await openalex.getWorkByDoi(c.doi);
    if (!work) {
      tried.push({ ...(c.kind === 'doi' ? { doi: c.doi } : {}), note: `${label(c)} (${c.from}): not in OpenAlex` });
      continue;
    }
    const onPage = titleOnPage(titleOf(work), pdf.page1);
    if (onPage) {
      const notes = onPage === 'words' ? ["Page 1's title matches by its words, not exactly."] : [];
      return { work, by: `${c.from} (${label(c)})`, notes, extraAliases: [], matched: c };
    }
    // arXiv's own title may match where OpenAlex's (the published title) doesn't.
    if (c.kind === 'arxiv' && c.from === 'arXiv stamp on page 1') {
      const entry = await ctx.arxiv.getEntry(c.id);
      if (entry && titleOnPage(entry.title, pdf.page1)) {
        const notes = [`OpenAlex's title differs from page 1's, which matches arXiv's.`];
        return { work, by: `${c.from} (${label(c)})`, notes, extraAliases: [], arxivEntry: entry, matched: c };
      }
      // arXiv prints its dated margin stamp only on the paper it belongs to, so the stamp alone
      // identifies it: a translation, or a title in another script, can't match either title.
      if (c.marginStamp) {
        const notes = ["Neither OpenAlex's title nor arXiv's is on page 1; arXiv's dated margin stamp identifies it."];
        return { work, by: `${c.from} (${label(c)})`, notes, extraAliases: [], ...(entry ? { arxivEntry: entry } : {}), matched: c };
      }
    }
    tried.push(candidateOf(work, `${label(c)} (${c.from}): its title isn't on page 1`));
  }

  // A title search, only when no identifier matched ($0.001, ten times a filter).
  const guess = guessTitle(pdf.readingPage1, pdf.meta);
  if (!guess) return { reason: 'No identifier on pages 1–2 matched, and no title could be read from page 1.', candidates: tried };
  const results = await openalex.searchWorksByTitle(guess, { limit: 10 });
  const onPage = uniqueWorks(
    results.filter((w) => normalizeTitle(titleOf(w)).split(' ').length >= 3 && titleOnPage(titleOf(w), pdf.page1) === 'exact'),
  );
  // A title that is the guess beats one that only appears somewhere on the page (quoted in the text, say).
  const isGuess = onPage.filter((w) => normalizeTitle(titleOf(w)) === normalizeTitle(guess));
  const matches = isGuess.length ? isGuess : onPage;
  const by = `title search ("${guess}")`;
  const notes = ['Identified by title alone: no identifier on pages 1–2 matched.'];
  if (matches.length === 1) return { work: matches[0]!, by, notes, extraAliases: [] };
  if (matches.length > 1) {
    // A preprint and its published version, kept as two records: one work.
    const published = matches.filter((w) => !isPreprintOnly(w));
    const preprints = matches.filter((w) => isPreprintOnly(w));
    if (published.length === 1 && preprints.every((p) => sharesAuthor(p, published[0]!))) {
      return { work: published[0]!, by, notes, extraAliases: preprints.map((p) => shortId(p.id)) };
    }
  }
  return {
    reason:
      matches.length === 0
        ? `No identifier on pages 1–2 matched, and no title search result for "${guess}" has its title on page 1.`
        : `No identifier on pages 1–2 matched, and ${matches.length} title search results for "${guess}" have their title on page 1.`,
    candidates: [
      ...tried,
      ...(matches.length ? matches : results.slice(0, 5)).map((w) =>
        candidateOf(w, `title search: ${matches.includes(w) ? 'title on page 1' : "title isn't on page 1"}`),
      ),
    ],
  };
}

/** Which version the PDF is, and how that was decided, from what's on its first page. */
export function decideVersion(ids: IdCandidate[], keyWork: Work): { version?: 'preprint' | 'published'; from: string } {
  const stamp = ids.find((c) => c.from === 'arXiv stamp on page 1');
  if (stamp?.kind === 'arxiv') {
    return { version: 'preprint', from: `arXiv stamp on page 1 (arXiv:${stamp.id}${stamp.version ? `v${stamp.version}` : ''})` };
  }
  if (!isPreprintOnly(keyWork)) {
    const published = new Set<string>();
    for (const doi of [keyWork.doi, ...(keyWork.locations ?? []).filter((l) => l.source?.type !== 'repository').map((l) => l.doi)]) {
      const d = doi ? normalizeDoi(doi) : undefined;
      if (d && !normalizeArxiv(d)) published.add(d);
    }
    const shown = ids.find((c) => c.kind === 'doi' && published.has(c.doi) && (c.from === 'DOI on page 1' || c.from === 'DOI in the PDF metadata'));
    if (shown?.kind === 'doi') {
      return { version: 'published', from: `the published DOI ${shown.doi} is ${shown.from === 'DOI on page 1' ? 'printed on page 1' : "in the PDF's metadata"}` };
    }
  } else {
    return { version: 'preprint', from: 'OpenAlex knows only a preprint of this work' };
  }
  return { from: "not determined: page 1 has neither an arXiv stamp nor the published version's DOI" };
}

/**
 * The original of a reprint the human named: an OpenAlex work that isn't the reprint's own record and
 * isn't only a preprint. Throws, changing nothing, otherwise.
 */
export async function reprintOriginal(openalex: OpenAlexClient, reprint: Work, ref: string): Promise<Work> {
  const original = await openalex.getWork(ref);
  if (!original) throw new Error(`OpenAlex doesn't know ${ref}, the original this is a reprint of.`);
  if (shortId(original.id) === shortId(reprint.id)) throw new Error(`${ref} is the PDF's own record, so it can't be what the PDF reprints.`);
  if (isPreprintOnly(original)) throw new Error(`${shortId(original.id)} is a preprint; a reprint reprints a published work.`);
  return original;
}

/** The meta file's versionFrom for a reprint. */
export function reprintFrom(reprint: Work, original: Work): string {
  const venue = venueOf(reprint)?.name;
  return `the human named it a reprint of ${shortId(original.id)}: the PDF is ${shortId(reprint.id)}${venue ? ` (${venue}${reprint.publication_year ? ` ${reprint.publication_year}` : ''})` : ''}`;
}

/** The meta file's `reprint` field: the record the PDF on disk is. */
function reprintOf(w: Work): NonNullable<WorkMeta['reprint']> {
  const doi = w.doi ? normalizeDoi(w.doi) : undefined;
  const venue = venueOf(w)?.name;
  return { openalex: shortId(w.id), ...(doi ? { doi } : {}), ...(w.publication_year ? { year: w.publication_year } : {}), ...(venue ? { venue } : {}) };
}

// ---------------------------------------------------------------------------
// Meta

interface MetaInput {
  key: string;
  aliases: string[];
  keyWork: Work;
  preprintWork?: Work;
  /** The record the PDF is, when it's a reprint of keyWork. */
  reprintWork?: Work;
  arxivId?: string;
  arxivEntry?: ArxivEntry;
  pdfVersion?: PdfVersion;
  versionFrom: string;
  identifiedBy: string;
  notes: string[];
  pdf: { sha256: string; source: string; addedAt: string; pages?: number };
  text: 'ok' | 'unavailable';
  textTool: string;
  poppler?: string;
  abstract?: { source: 'arxiv' | 'pdf'; public: boolean; clippedBy?: 'hand'; transcribed?: Transcribed };
  /** The human's garbled mark on the text layer, kept only when the PDF stays the same one (a reprint re-filed). */
  textGarbled?: GarbledMark;
  brain?: WorkMeta['brain'];
}

export function buildMeta(m: MetaInput): WorkMeta {
  const w = m.keyWork;
  const doi = w.doi ? normalizeDoi(w.doi) : undefined;

  // Dates: arXiv v1, a separate preprint record, the published version. The year is the earliest.
  const dates: { label: string; kind: 'arxiv' | 'preprint' | 'published' | 'reprint'; date: string }[] = [];
  if (m.arxivEntry?.published) dates.push({ label: 'arXiv v1', kind: 'arxiv', date: m.arxivEntry.published.slice(0, 10) });
  const preprint = m.preprintWork ?? (isPreprintOnly(w) ? w : undefined);
  if (preprint && !m.arxivEntry?.published) {
    const d = preprint.publication_date ?? (preprint.publication_year ? String(preprint.publication_year) : undefined);
    if (d) dates.push({ label: 'preprint', kind: 'preprint', date: d });
  }
  if (!isPreprintOnly(w)) {
    const d = w.publication_date ?? (w.publication_year ? String(w.publication_year) : undefined);
    if (d) dates.push({ label: 'published', kind: 'published', date: d });
  }
  const r = m.reprintWork;
  const reprintDate = r && (r.publication_date ?? (r.publication_year ? String(r.publication_year) : undefined));
  if (reprintDate) dates.push({ label: 'reprint', kind: 'reprint', date: reprintDate });
  const years: Record<string, number> = {};
  for (const d of dates) years[d.kind] = Number(d.date.slice(0, 4));
  const yearValues = Object.values(years).filter(Number.isFinite);

  const venue = venueOf(w);
  const discrepancies = [...m.notes];
  // OpenAlex gives a date it only knows the year of as YYYY-01-01: then compare years alone.
  const yearOnly = dates.some((d) => d.date.length < 7 || (d.kind !== 'arxiv' && d.date.endsWith('-01-01')));
  if (dates.length > 1 && new Set(dates.map((d) => d.date.slice(0, yearOnly ? 4 : 7))).size > 1) {
    const where = (d: (typeof dates)[number]) =>
      d.kind === 'published' && venue?.name ? ` (${venue.name})` : d.kind === 'reprint' && r && venueOf(r)?.name ? ` (${venueOf(r)!.name})` : '';
    discrepancies.push(dates.map((d) => `${d.label} ${d.date}${where(d)}`).join('; '));
  }
  if (m.arxivEntry && normalizeTitle(m.arxivEntry.title) !== normalizeTitle(titleOf(w))) {
    discrepancies.push(`arXiv's title: "${m.arxivEntry.title}"`);
  }

  const references = unique([...(w.referenced_works ?? []), ...(m.preprintWork?.referenced_works ?? [])].map(shortId));
  const file = (dir: string, ext: string) => `${dir}/${m.key}.${ext}`;

  return {
    key: m.key,
    aliases: m.aliases,
    status: 'verified',
    ...(m.pdfVersion ? { version: m.pdfVersion } : {}),
    versionFrom: m.versionFrom,
    ...(r ? { reprint: reprintOf(r) } : {}),
    identifiedBy: m.identifiedBy,
    ids: { openalex: shortId(w.id), ...(doi ? { doi } : {}), ...(m.arxivId ? { arxiv: m.arxivId } : {}) },
    title: titleOf(w),
    ...(yearValues.length ? { year: Math.min(...yearValues) } : {}),
    years,
    ...workParties(w),
    references,
    pdf: { file: file('pdf', 'pdf'), sha256: m.pdf.sha256, source: m.pdf.source, addedAt: m.pdf.addedAt, ...(m.pdf.pages ? { pages: m.pdf.pages } : {}) },
    text: {
      ...(m.text === 'ok' ? { file: file('text', 'txt') } : {}),
      status: m.text,
      tool: m.textTool,
      ...(m.poppler ? { poppler: m.poppler } : {}),
      ...(m.textGarbled && m.text === 'ok' ? { garbled: m.textGarbled } : {}),
    },
    ...(m.abstract ? { abstract: { file: file('abstract', 'md'), ...m.abstract } } : {}),
    ...(m.brain ? { brain: m.brain } : {}),
    discrepancies,
  };
}

/**
 * The authors, their institutions and the venue, as the meta file records them: everything the brain
 * needs for Person, Organization and Venue thoughts, so it can be rebuilt from the meta files alone.
 */
export function workParties(w: Work): Pick<WorkMeta, 'authors' | 'institutions' | 'venue'> {
  const institutions: NonNullable<WorkMeta['institutions']> = {};
  const authors = (w.authorships ?? []).map((a, i) => {
    const orcid = a.author.orcid ? normalizeOrcid(a.author.orcid) : undefined;
    const ids: string[] = [];
    for (const x of a.institutions ?? []) {
      if (!x.id) continue;
      const id = shortId(x.id);
      ids.push(id);
      institutions[id] ??= { ...(x.display_name ? { name: x.display_name } : {}), ...(x.ror ? { ror: shortRor(x.ror) } : {}) };
    }
    return {
      position: i + 1,
      name: a.author.display_name ?? a.raw_author_name ?? '',
      ...(a.author.id ? { openalex: shortId(a.author.id) } : {}),
      ...(orcid ? { orcid } : {}),
      ...(ids.length ? { institutions: ids } : {}),
    };
  });
  const venue = venueOf(w);
  return { authors, ...(Object.keys(institutions).length ? { institutions } : {}), ...(venue ? { venue } : {}) };
}

/** A ROR ID without its https://ror.org/ prefix. */
function shortRor(ror: string): string {
  return ror.replace(/^https?:\/\/ror\.org\//i, '');
}

/**
 * The journal or conference, only when it has an OpenAlex source ID and isn't a repository such as arXiv.
 * Looks at the primary location, then published locations, then the location of the work's own DOI
 * (OpenAlex doesn't always mark that one published: LIPIcs papers, for one).
 */
function venueOf(w: Work): WorkMeta['venue'] | undefined {
  const doi = w.doi ? normalizeDoi(w.doi) : undefined;
  const ownDoi = (l: NonNullable<Work['locations']>[number]) => !!doi && !!l.doi && normalizeDoi(l.doi) === doi;
  const locations = [w.primary_location, ...(w.locations ?? []).filter((l) => l.is_published), ...(w.locations ?? []).filter(ownDoi)];
  for (const l of locations) {
    const s = l?.source;
    if (!s?.id || s.type === 'repository' || s.is_preprint_repository) continue;
    return {
      openalex: shortId(s.id),
      ...(s.display_name ? { name: s.display_name } : {}),
      ...(s.type ? { type: s.type } : {}),
      ...(s.issn_l ? { issn_l: s.issn_l } : {}),
    };
  }
  return undefined;
}

/** A work's arXiv ID, from its IDs, DOIs or arXiv locations. */
export function workArxivId(w: Work): string | undefined {
  for (const v of [w.ids?.arxiv, w.doi, ...(w.locations ?? []).flatMap((l) => [l.doi, l.landing_page_url, l.pdf_url])]) {
    const a = v ? normalizeArxiv(v) : undefined;
    if (a) return a;
  }
  return undefined;
}

/** A work's title, without OpenAlex's markup. */
export function titleOf(w: Work): string {
  return (w.title ?? w.display_name ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

function candidateOf(w: Work, note: string): Candidate {
  const doi = w.doi ? normalizeDoi(w.doi) : undefined;
  return {
    key: shortId(w.id),
    title: titleOf(w),
    ...(w.publication_year ? { year: w.publication_year } : {}),
    ...(doi ? { doi } : {}),
    note,
  };
}

function label(c: IdCandidate): string {
  return c.kind === 'arxiv' ? `arXiv:${c.id}` : `doi:${c.doi}`;
}

// ---------------------------------------------------------------------------
// Review

async function toReview(
  file: string,
  ctx: IngestContext,
  sha256: string,
  meta: PdfInfo | undefined,
  ids: IdCandidate[],
  why: Unidentified,
  key?: string,
): Promise<IngestResult> {
  const paths = libraryPaths(ctx.libraryDir);
  const owner = await inboxOwner(file, ctx.libraryDir);
  let dest: string;
  if (owner === 'review') {
    dest = file;
  } else {
    dest = await freeName(paths.review, path.basename(file, path.extname(file)));
    if (owner === 'inbox') await moveFile(file, dest);
    else await copyFile(file, dest, constants.COPYFILE_EXCL);
  }
  const noteFile = dest.replace(/\.pdf$/i, '') + '.md';
  const rel = (p: string) => path.relative(ctx.libraryDir, p).split(path.sep).join('/');
  const lines = [
    `# Review: ${path.basename(file)}`,
    '',
    why.reason,
    '',
    `- SHA-256: ${sha256}`,
    ...(meta?.pages ? [`- Pages: ${meta.pages}`] : []),
    ...(meta?.info.Title ? [`- PDF Title field: ${meta.info.Title}`] : []),
    ...(key ? [`- In the library as: ${key}`] : []),
    '',
    '## Identifiers found in the PDF',
    '',
    ...(ids.length ? ids.map((c) => `- ${label(c)} (${c.from})`) : ['- none']),
    '',
    '## Candidates',
    '',
    ...(why.candidates.length
      ? why.candidates.map((c) => `- ${[c.key, c.title && `"${c.title}"`, c.year, c.doi && `doi:${c.doi}`].filter(Boolean).join(', ') || '—'}: ${c.note}`)
      : ['- none']),
    '',
    'To ingest it as a particular work:',
    '',
    `    pubkb ingest "${rel(dest)}" --id <W-id, DOI or arXiv ID>`,
    '',
  ];
  await writeFileAtomic(noteFile, lines.join('\n'));
  return { result: 'review', file, reason: why.reason, movedTo: rel(dest), note: rel(noteFile), ...(key ? { key } : {}), candidates: why.candidates };
}

/** A name in `dir` for which neither <name>.pdf nor <name>.md exists. */
async function freeName(dir: string, stem: string): Promise<string> {
  for (let n = 1; ; n++) {
    const name = n === 1 ? stem : `${stem} (${n})`;
    const taken = await Promise.all(['.pdf', '.md'].map((ext) => exists(path.join(dir, name + ext))));
    if (!taken.includes(true)) return path.join(dir, `${name}.pdf`);
  }
}

// ---------------------------------------------------------------------------
// Files

async function isPdf(file: string): Promise<boolean> {
  const handle = await open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(1024), 0, 1024, 0);
    return buffer.subarray(0, bytesRead).includes('%PDF-');
  } finally {
    await handle.close();
  }
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** The key of the work whose meta file records this PDF hash. */
export async function findBySha(libraryDir: string, sha256: string): Promise<string | undefined> {
  for (const key of await listMetaKeys(libraryDir)) {
    const meta = await readMeta(libraryDir, key).catch(() => undefined);
    if (meta?.pdf?.sha256 === sha256) return key;
  }
  return undefined;
}

/**
 * Copies the PDF into place: a temporary copy beside the destination (so this
 * works across drives), its hash checked, then a hard link to the final name,
 * which fails instead of overwriting. Where the file system has no hard links
 * (exFAT, say), it checks and renames. If the destination already holds these
 * exact bytes (an earlier run that crashed), that's fine. `replace` allows
 * overwriting, for a published version replacing a preprint.
 */
async function placePdf(src: string, dest: string, sha256: string, opts: { replace: boolean }): Promise<void> {
  const tmp = tempName(dest);
  try {
    await copyFile(src, tmp);
    if ((await sha256File(tmp)) !== sha256) throw new Error(`The copy of ${path.basename(src)} doesn't match the original.`);
    if (opts.replace) {
      await rename(tmp, dest);
      return;
    }
    try {
      await link(tmp, dest);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        if ((await sha256File(dest)) === sha256) return;
        throw new Error(`${path.basename(dest)} already exists with different content and no meta file. Look at it before ingesting again.`);
      }
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'ENOSYS') throw err;
      if (await exists(dest)) {
        if ((await sha256File(dest)) === sha256) return;
        throw new Error(`${path.basename(dest)} already exists with different content and no meta file. Look at it before ingesting again.`);
      }
      await rename(tmp, dest);
    }
  } finally {
    await rm(tmp, { force: true });
  }
}

/**
 * Before a published version replaces a preprint (or a PDF of unknown
 * version), keeps the old PDF in ingest/review/ with a note. Skipped when data/pdf/<key>.pdf already holds
 * the new PDF (a replace that crashed before its meta file was written).
 */
async function keepReplacedPdf(libraryDir: string, key: string, previous: WorkMeta, newSha: string, now: Date): Promise<string | undefined> {
  const paths = libraryPaths(libraryDir);
  const current = paths.pdf(key);
  if (!(await exists(current))) return undefined;
  const sha = await sha256File(current);
  if (sha === newSha) return undefined;
  const dest = path.join(paths.review, `${key}-${previous.version ?? 'previous'}-${sha.slice(0, 8)}.pdf`);
  if (!(await exists(dest))) await copyFile(current, dest, constants.COPYFILE_EXCL);
  await writeFileAtomic(
    dest.replace(/\.pdf$/, '.md'),
    [
      `# Replaced: ${key} (${previous.version ?? 'version unknown'})`,
      '',
      `On ${now.toISOString().slice(0, 10)} the published version of ${key} replaced this PDF in data/pdf/.`,
      `It's kept here in case you want it. Delete it when you don't.`,
      '',
      `- SHA-256: ${sha}`,
      ...(previous.pdf?.source ? [`- Source: ${previous.pdf.source}`] : []),
      ...(previous.pdf?.addedAt ? [`- Added: ${previous.pdf.addedAt}`] : []),
      '',
    ].join('\n'),
  );
  return path.relative(libraryDir, dest).split(path.sep).join('/');
}

/** 'inbox' or 'review' when the file sits directly in ingest/ or ingest/review/, else undefined. */
async function inboxOwner(file: string, libraryDir: string): Promise<'inbox' | 'review' | undefined> {
  const paths = libraryPaths(libraryDir);
  const dir = await realpath(path.dirname(file)).catch(() => path.dirname(file));
  if (dir === (await realpath(paths.ingest).catch(() => paths.ingest))) return 'inbox';
  if (dir === (await realpath(paths.review).catch(() => paths.review))) return 'review';
  return undefined;
}

/** Removes the source once the work is in the library, if pubkb owns it (inbox or review). Files elsewhere are left alone. */
async function removeIfInbox(file: string, libraryDir: string): Promise<boolean> {
  const owner = await inboxOwner(file, libraryDir);
  if (!owner) return false;
  await unlink(file);
  if (owner === 'review') await rm(file.replace(/\.pdf$/i, '') + '.md', { force: true });
  return true;
}

async function moveFile(src: string, dest: string): Promise<void> {
  try {
    await link(src, dest);
    await unlink(src);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw err;
    // Another device, or no hard links: copy, then remove.
    await copyFile(src, dest, constants.COPYFILE_EXCL);
    await unlink(src);
  }
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function uniqueWorks(works: Work[]): Work[] {
  const seen = new Set<string>();
  return works.filter((w) => !seen.has(shortId(w.id)) && Boolean(seen.add(shortId(w.id))));
}
