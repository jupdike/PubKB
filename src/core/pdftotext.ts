// Runs Poppler's pdftotext. Always execFile with an argument array, never a shell.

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
export async function extractText(textExtraction: string, pdfFile: string, outFile = '-'): Promise<string> {
  const modeArgs = TEXT_EXTRACTION_ARGS[textExtraction];
  if (!modeArgs) throw new Error(`Unknown textExtraction setting: ${textExtraction}`);
  // Absolute paths, so a file name starting with "-" can't be read as an option.
  const out = outFile === '-' ? '-' : path.resolve(outFile);
  const { stdout } = await run('pdftotext', [...modeArgs, '-enc', 'UTF-8', path.resolve(pdfFile), out], {
    timeout: TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}
