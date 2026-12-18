// Meta files (data/meta/<key>.json), work keys and alias resolution.
// The schema is in docs/DATA-MODEL.md.

import { randomInt } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { writeJsonAtomic } from './fsutil.ts';
import { libraryPaths } from './library.ts';

/**
 * Which version the PDF on disk is. A reprint is the published text, published again elsewhere. A
 * techreport is a technical report (a long version, say), only ever on the human's word.
 */
export type PdfVersion = 'preprint' | 'published' | 'reprint' | 'techreport';
export const PDF_VERSIONS: readonly PdfVersion[] = ['preprint', 'published', 'reprint', 'techreport'];

/**
 * The human's word that a work's text layer is garbled (DATA-MODEL.md, "A garbled text layer"). `by` is who
 * recorded it: the human, at the shell (`pubkb garbled`), or an agent through MCP, which may only on the
 * human's word. `at` is when (ISO 8601); `note`, the human's reason.
 */
export interface GarbledMark {
  at: string;
  by: 'human' | 'agent';
  note?: string;
}

/** Where an abstract that isn't in a garbled text layer came from: the page images (an agent), or the human. */
export type Transcribed = 'pages' | 'human';
export const TRANSCRIBED: readonly Transcribed[] = ['pages', 'human'];

export interface WorkMeta {
  key: string;
  aliases?: string[];
  status?: 'verified' | 'resolved' | 'unresolved';
  version?: PdfVersion;
  /** How `version` was decided, from the PDF's first page (or why it couldn't be). */
  versionFrom?: string;
  /** When `version` is `reprint`: the record the PDF on disk is (an anthology chapter, say). Its W-id is also an alias. */
  reprint?: { openalex: string; doi?: string; year?: number; venue?: string };
  /** How ingest identified the PDF: which identifier, found where, or the title search. */
  identifiedBy?: string;
  /** `hal`: a HAL ID without its version (hal-00637048), for a work HAL has. */
  ids?: { openalex?: string; doi?: string; arxiv?: string; hal?: string };
  title?: string;
  year?: number;
  years?: Record<string, number>;
  /**
   * `surname`: ORCID's family name (`surnameFrom: 'orcid'`), or a guess from `name` (`'guess'`); see
   * DATA-MODEL.md, "Surnames".
   */
  authors?: {
    position?: number;
    name: string;
    surname?: string;
    surnameFrom?: 'orcid' | 'guess';
    openalex?: string;
    orcid?: string;
    institutions?: string[];
  }[];
  /** A PKB- work only: where its authors came from (the human's word; DATA-MODEL.md, "New works"). */
  authorsFrom?: string;
  /** The authors' institutions by OpenAlex ID: names and ROR IDs for Organization thoughts. */
  institutions?: Record<string, { name?: string; ror?: string }>;
  venue?: { openalex?: string; name?: string; type?: string; issn_l?: string };
  references?: string[];
  pdf?: { file?: string; sha256?: string; source?: string; addedAt?: string; pages?: number };
  /** `garbled`: the human's word that the text layer is there but wrong (a scan's poor OCR, say). */
  text?: { file?: string; status?: 'ok' | 'unavailable'; tool?: string; poppler?: string; garbled?: GarbledMark };
  /**
   * `clippedBy: 'hand'`: clipped by the human or an agent (`pubkb abstract` with text), not by pubkb, and
   * found in the text word for word. `transcribed`: not in the text, whose layer is marked garbled: an agent
   * transcribed it from the PDF's page images (`pages`), or the human gave it (`human`).
   */
  abstract?: { file?: string; source?: string; public?: boolean; clippedBy?: 'hand'; transcribed?: Transcribed };
  brain?: { thoughtId?: string };
  discrepancies?: string[];
}

/** An OpenAlex work ID, or PKB- plus 10 Crockford base32 characters. */
export const WORK_KEY = /^(?:W\d{1,15}|PKB-[0-9A-HJKMNP-TV-Z]{10})$/;

export function isWorkKey(value: string): boolean {
  return WORK_KEY.test(value);
}

/** Crockford base32: digits and capitals without I, L, O and U. */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A random PKB- key: PKB- and 10 Crockford base32 characters (50 bits). */
export function randomPkbKey(random: (max: number) => number = randomInt): string {
  let s = 'PKB-';
  for (let i = 0; i < 10; i++) s += CROCKFORD[random(CROCKFORD.length)];
  return s;
}

/**
 * Mints a PKB- key for a work OpenAlex doesn't have (a tech report, a thesis): one that is neither a
 * work key nor an alias in the library, nor an orphan PDF from a run that crashed before its meta file.
 */
export async function mintPkbKey(libraryDir: string, random?: (max: number) => number): Promise<string> {
  const index = new AliasIndex(libraryDir);
  for (let tries = 0; tries < 20; tries++) {
    const key = randomPkbKey(random);
    const pdf = await stat(libraryPaths(libraryDir).pdf(key)).then(() => true, () => false);
    if (!pdf && (await index.resolve(key)).kind === 'unknown') return key;
  }
  throw new Error('Could not mint an unused PKB- key in 20 tries.');
}

export async function readMeta(libraryDir: string, key: string): Promise<WorkMeta> {
  if (!isWorkKey(key)) throw new Error(`Not a work key: ${key}`);
  const parsed = JSON.parse(await readFile(libraryPaths(libraryDir).meta(key), 'utf8')) as WorkMeta;
  if (!parsed || typeof parsed !== 'object' || parsed.key !== key) {
    throw new Error(`data/meta/${key}.json doesn't describe ${key}`);
  }
  return parsed;
}

/**
 * Writes a meta file atomically: a temporary file in the same folder, then a
 * rename. Readers never see half a file, and the meta folder's modification
 * time changes on every write, which AliasIndex relies on.
 */
export async function writeMeta(libraryDir: string, meta: WorkMeta): Promise<void> {
  if (!isWorkKey(meta.key)) throw new Error(`Not a work key: ${meta.key}`);
  await writeJsonAtomic(libraryPaths(libraryDir).meta(meta.key), meta);
}

/** The keys of every meta file in the library, sorted. */
export async function listMetaKeys(libraryDir: string): Promise<string[]> {
  const names = await readdir(libraryPaths(libraryDir).metaDir).catch(() => [] as string[]);
  return names
    .filter((n) => n.endsWith('.json'))
    .map((n) => n.slice(0, -'.json'.length))
    .filter(isWorkKey)
    .sort();
}

export type Resolution = { kind: 'canonical'; key: string } | { kind: 'alias'; key: string } | { kind: 'unknown' };

/**
 * Resolves a work key to the key its files are stored under. A key with its
 * own meta file is canonical. Otherwise it may be listed in some meta file's
 * `aliases` (an old PKB- key, or a preprint's W-id). The alias map is rebuilt
 * only when the meta folder changes, which every writeMeta() call guarantees.
 */
export class AliasIndex {
  readonly #libraryDir: string;
  #aliases = new Map<string, string>();
  #builtAt = -1;
  /** Problems found while building: unreadable meta files and clashing aliases. */
  problems: string[] = [];

  constructor(libraryDir: string) {
    this.#libraryDir = libraryDir;
  }

  async resolve(key: string): Promise<Resolution> {
    if (!isWorkKey(key)) return { kind: 'unknown' };
    const metaFile = libraryPaths(this.#libraryDir).meta(key);
    if (await stat(metaFile).then((s) => s.isFile(), () => false)) return { kind: 'canonical', key };
    await this.#refresh();
    const target = this.#aliases.get(key);
    return target ? { kind: 'alias', key: target } : { kind: 'unknown' };
  }

  async #refresh(): Promise<void> {
    const metaDir = libraryPaths(this.#libraryDir).metaDir;
    const mtime = await stat(metaDir).then((s) => s.mtimeMs, () => 0);
    if (mtime === this.#builtAt) return;

    const aliases = new Map<string, string>();
    const problems: string[] = [];
    const keys = await listMetaKeys(this.#libraryDir);
    const canonical = new Set(keys);
    for (const key of keys) {
      let meta: WorkMeta;
      try {
        meta = await readMeta(this.#libraryDir, key);
      } catch (err) {
        problems.push(`${key}: ${(err as Error).message}`);
        continue;
      }
      for (const alias of meta.aliases ?? []) {
        if (canonical.has(alias)) problems.push(`${key}: alias ${alias} is also a work key of its own`);
        else if (aliases.has(alias)) problems.push(`${key}: alias ${alias} is already an alias of ${aliases.get(alias)}`);
        else aliases.set(alias, key);
      }
    }
    this.#aliases = aliases;
    this.problems = problems;
    this.#builtAt = mtime;
  }
}
