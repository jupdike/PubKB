// Re-files a work already in the library as a reprint of another (DATA-MODEL.md, "Reprints"): its
// files move to the original's key, and its old key becomes an alias, which `pubkb serve` redirects.
//
// Order of writes, so a crash leaves nothing half-done:
//   1. Link (or copy) data/{pdf,text,abstract}/<old>.* to <new>.*. Nothing points to them yet.
//   2. Write data/meta/<new>.json, with <old> among its aliases. This is the commit point.
//   3. Remove data/meta/<old>.json, then the old files.
// Running it again after a crash between 2 and 3 finishes step 3.

import { constants } from 'node:fs';
import { copyFile, link, rename, rm, stat } from 'node:fs/promises';
import { tempName } from './fsutil.ts';
import { buildMeta, type BrainOutcome, type IngestContext, reprintFrom, reprintOriginal, sha256File, workArxivId } from './ingest.ts';
import { libraryPaths } from './library.ts';
import { AliasIndex, isWorkKey, readMeta, type WorkMeta, writeMeta } from './meta.ts';
import { withSurnames } from './surnames.ts';
import { shortId } from './openalex.ts';

export type ReprintResult =
  | {
      /** The work's files moved from `from` to `key`, the original's W-id. */
      result: 'refiled';
      from: string;
      key: string;
      title?: string;
      year?: number;
      versionFrom: string;
      aliases: string[];
      brain?: BrainOutcome;
    }
  /** Already filed as a reprint of this original: nothing changed in the library. */
  | { result: 'unchanged'; key: string; brain?: BrainOutcome };

/** A date line buildMeta writes into discrepancies; it's rebuilt from the new records. */
const DATE_LINE = /^(?:arXiv v1|preprint|published|reprint) \d{4}/;

/**
 * Files the library's work `workRef` (its key, an alias, or an identifier of its OpenAlex record) as a
 * reprint of `originalRef`. Refuses, changing nothing, when the library already has a PDF of the original.
 */
export async function fileAsReprint(ctx: IngestContext, workRef: string, originalRef: string): Promise<ReprintResult> {
  const result = await refile(ctx, workRef, originalRef);
  if (ctx.brain) {
    try {
      result.brain = await ctx.brain.syncWork(result.key);
    } catch (err) {
      result.brain = { error: (err as Error).message };
    }
  }
  return result;
}

async function refile(ctx: IngestContext, workRef: string, originalRef: string): Promise<ReprintResult> {
  const lib = ctx.libraryDir;
  const index = new AliasIndex(lib);
  const oldKey = await libraryKey(ctx, index, workRef);
  const meta = await readMeta(lib, oldKey);
  const recordId = meta.version === 'reprint' ? meta.reprint?.openalex : (meta.ids?.openalex ?? (oldKey.startsWith('W') ? oldKey : undefined));
  if (!recordId) throw new Error(`${oldKey} has no OpenAlex record, so there's nothing to name as the reprint.`);
  const reprintWork = await ctx.openalex.getWork(recordId);
  if (!reprintWork) throw new Error(`OpenAlex doesn't know ${recordId}.`);
  const original = await reprintOriginal(ctx.openalex, reprintWork, originalRef);
  const newKey = shortId(original.id);

  if (oldKey === newKey) {
    if (meta.version === 'reprint') return { result: 'unchanged', key: newKey };
    throw new Error(`${oldKey} is the original's own key, and its PDF isn't marked as a reprint.`);
  }
  const sha256 = meta.pdf?.sha256;
  if (!sha256) throw new Error(`${oldKey} has no PDF recorded, so there's nothing to re-file.`);

  const paths = libraryPaths(lib);
  const target = await index.resolve(newKey);
  if (target.kind === 'alias') throw new Error(`${newKey} is an alias of ${target.key} in the library. Look at that work first.`);
  if (target.kind === 'canonical') {
    const there = await readMeta(lib, newKey);
    // A run that crashed after its commit point: finish removing the old files.
    if (there.pdf?.sha256 === sha256 && there.aliases?.includes(oldKey)) {
      await removeOld(paths, oldKey);
      return refiled(oldKey, there);
    }
    throw new Error(`The library already has a PDF of ${newKey} (${there.version ?? 'version unknown'}). A work keeps one PDF; nothing changed.`);
  }

  const next = buildMeta({
    key: newKey,
    aliases: [...new Set([...(meta.aliases ?? []), oldKey])].filter((a) => a !== newKey),
    keyWork: original,
    reprintWork,
    arxivId: workArxivId(original) ?? meta.ids?.arxiv,
    pdfVersion: 'reprint',
    versionFrom: reprintFrom(reprintWork, original),
    identifiedBy: meta.identifiedBy ?? 'unknown',
    notes: (meta.discrepancies ?? []).filter((d) => !DATE_LINE.test(d)),
    pdf: { sha256, source: meta.pdf?.source ?? 'unknown', addedAt: meta.pdf?.addedAt ?? new Date(0).toISOString(), pages: meta.pdf?.pages },
    text: meta.text?.status === 'ok' ? 'ok' : 'unavailable',
    textTool: meta.text?.tool ?? ctx.textExtraction,
    poppler: meta.text?.poppler,
    abstract:
      meta.abstract?.file && meta.abstract.source
        ? {
            source: meta.abstract.source as 'arxiv' | 'pdf',
            public: Boolean(meta.abstract.public),
            ...(meta.abstract.clippedBy ? { clippedBy: meta.abstract.clippedBy } : {}),
            ...(meta.abstract.transcribed ? { transcribed: meta.abstract.transcribed } : {}),
          }
        : undefined,
    // The same PDF, re-filed: the human's word about its text layer still holds.
    ...(meta.text?.garbled ? { textGarbled: meta.text.garbled } : {}),
    brain: meta.brain,
  });

  // Surnames: the original's authors, named as ORCID names them (cached), else guessed.
  if (next.authors?.length) next.authors = (await withSurnames(next.authors, ctx.orcid, meta.authors)).authors;

  // 1. The files, under the new key.
  await linkInto(paths.pdf(oldKey), paths.pdf(newKey));
  if (next.text?.file) await linkInto(paths.text(oldKey), paths.text(newKey));
  if (next.abstract?.file) await linkInto(paths.abstract(oldKey), paths.abstract(newKey));
  // 2. The commit point.
  await writeMeta(lib, next);
  // 3. The old key's files.
  await removeOld(paths, oldKey);
  return refiled(oldKey, next);
}

function refiled(from: string, m: WorkMeta): ReprintResult {
  return {
    result: 'refiled',
    from,
    key: m.key,
    ...(m.title ? { title: m.title } : {}),
    ...(m.year ? { year: m.year } : {}),
    versionFrom: m.versionFrom ?? '',
    aliases: m.aliases ?? [],
  };
}

/** The library key a reference names: a key or alias, or any identifier OpenAlex resolves to one. */
async function libraryKey(ctx: IngestContext, index: AliasIndex, ref: string): Promise<string> {
  const direct = isWorkKey(ref) ? await index.resolve(ref) : { kind: 'unknown' as const };
  if (direct.kind !== 'unknown') return direct.key;
  const work = isWorkKey(ref) ? undefined : await ctx.openalex.getWork(ref);
  const viaOpenAlex = work ? await index.resolve(shortId(work.id)) : { kind: 'unknown' as const };
  if (viaOpenAlex.kind !== 'unknown') return viaOpenAlex.key;
  throw new Error(`The library has no work ${ref}.`);
}

/** Puts src's bytes at dest without overwriting: a hard link, or a copy where there are none. */
async function linkInto(src: string, dest: string): Promise<void> {
  try {
    await link(src, dest);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      if ((await sha256File(src)) === (await sha256File(dest))) return;
      throw new Error(`${dest} already exists with different content. Look at it before trying again.`);
    }
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'ENOSYS' && code !== 'EXDEV') throw err;
  }
  const tmp = tempName(dest);
  try {
    await copyFile(src, tmp, constants.COPYFILE_EXCL);
    if (await stat(dest).then(() => true, () => false)) throw new Error(`${dest} appeared while it was being copied.`);
    await rename(tmp, dest);
  } finally {
    await rm(tmp, { force: true });
  }
}

async function removeOld(paths: ReturnType<typeof libraryPaths>, oldKey: string): Promise<void> {
  await rm(paths.meta(oldKey), { force: true });
  for (const file of [paths.pdf(oldKey), paths.text(oldKey), paths.abstract(oldKey)]) await rm(file, { force: true });
}
