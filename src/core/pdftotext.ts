// Runs Poppler's pdftotext and pdfinfo. Always execFile with an argument array, never a shell.

import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { TEXT_EXTRACTION_ARGS } from './config.ts';

const run = promisify(execFile);
const TIMEOUT_MS = 60_000;

/** Poppler's version (e.g. "26.04.0"), or null when pdftotext isn't installed. */
export async function popplerVersion(): Promise<string | null> {
  let output: string;
  try {
    const { stdout, stderr } = await run('pdftotext', ['-v'], { timeout: TIMEOUT_MS });
    output = `${stdout}${stderr}`;
  } catch (err) {
    // Some Poppler builds print the version and exit non-zero.
    const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    if (e.code === 'ENOENT') return null;
    output = `${e.stdout ?? ''}${e.stderr ?? ''}`;
  }
  return /pdftotext version (\S+)/.exec(output)?.[1] ?? null;
}

/**
 * Extracts text with the configured mode. With outFile '-' the text is
 * returned instead of written.
 */
export async function extractText(
  textExtraction: string,
  pdfFile: string,
  outFile = '-',
  pages: { first?: number; last?: number } = {},
): Promise<string> {
  const modeArgs = TEXT_EXTRACTION_ARGS[textExtraction];
  if (!modeArgs) throw new Error(`Unknown textExtraction setting: ${textExtraction}`);
  // Absolute paths, so a file name starting with "-" can't be read as an option.
  const out = outFile === '-' ? '-' : path.resolve(outFile);
  const range = [...(pages.first ? ['-f', String(pages.first)] : []), ...(pages.last ? ['-l', String(pages.last)] : [])];
  const { stdout } = await run('pdftotext', [...modeArgs, ...range, '-enc', 'UTF-8', path.resolve(pdfFile), out], {
    timeout: TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

const STANDARD_INFO_KEYS = new Set(['Title', 'Subject', 'Keywords', 'Author', 'Creator', 'Producer', 'CreationDate', 'ModDate']);

export interface PdfInfo {
  pages?: number;
  /** The document information dictionary: Title, Subject, Keywords, Author, … and custom keys (e.g. doi). */
  info: Record<string, string>;
  /** The XMP metadata packet, when there is one. */
  xmp?: string;
}

/**
 * Reads a PDF's metadata with pdfinfo: the page count, the information
 * dictionary (with custom keys, where this Poppler supports -custom) and the
 * XMP packet.
 */
export async function pdfInfo(pdfFile: string): Promise<PdfInfo> {
  const file = path.resolve(pdfFile);
  const opts = { timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 };
  const parse = (stdout: string) => {
    const fields: Record<string, string> = {};
    for (const line of stdout.split('\n')) {
      const m = /^([^:]+?):\s*(.*)$/.exec(line);
      if (m && m[2]!.trim()) fields[m[1]!.trim()] = m[2]!.trim();
    }
    return fields;
  };
  const plain = parse((await run('pdfinfo', ['-enc', 'UTF-8', file], opts)).stdout);
  // -custom prints the whole information dictionary, custom keys included, and nothing else.
  // Older Poppler doesn't have it; the plain output then has to do.
  const custom = await run('pdfinfo', ['-custom', '-enc', 'UTF-8', file], opts).then((r) => parse(r.stdout), () => undefined);
  const info: Record<string, string> = custom ?? Object.fromEntries(Object.entries(plain).filter(([k]) => STANDARD_INFO_KEYS.has(k)));
  const pages = Number(plain.Pages);
  let xmp: string | undefined;
  try {
    xmp = (await run('pdfinfo', ['-meta', file], opts)).stdout.trim() || undefined;
  } catch {
    // No XMP, or pdfinfo couldn't read it: not needed.
  }
  return { ...(Number.isInteger(pages) && pages > 0 ? { pages } : {}), info, ...(xmp ? { xmp } : {}) };
}
