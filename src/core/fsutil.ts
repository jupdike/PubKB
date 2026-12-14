// Small filesystem helpers shared by the meta files and the OpenAlex cache.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Writes JSON atomically: a temporary file in the same folder, then a rename.
 * Readers never see half a file, and the folder's modification time changes on
 * every write. Creates the folder when `mkdirs` is set.
 */
export async function writeJsonAtomic(file: string, value: unknown, opts: { mkdirs?: boolean } = {}): Promise<void> {
  const dir = path.dirname(file);
  if (opts.mkdirs) await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}

/** Parsed JSON, or undefined when the file is missing or isn't valid JSON. */
export async function readJsonIfExists<T>(file: string): Promise<T | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}
