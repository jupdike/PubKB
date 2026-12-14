import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FetchFn } from '../src/core/http.ts';

export const BRAIN_ID = '267c47a6-f4dc-4daa-8632-51d0a8156514';

/** A temporary repo root with pubkb.config.json, pubkb-brain.txt and optionally .env. */
export async function makeRepo(
  files: { config?: unknown; brain?: string; env?: string } = {},
): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), 'pubkb-test-'));
  const config = files.config ?? { port: 8780, libraryDir: 'library', publicAbstracts: 'none', textExtraction: 'pdftotext -layout' };
  await writeFile(path.join(root, 'pubkb.config.json'), typeof config === 'string' ? config : JSON.stringify(config));
  await writeFile(path.join(root, 'pubkb-brain.txt'), files.brain ?? `${BRAIN_ID}\n`);
  if (files.env !== undefined) await writeFile(path.join(root, '.env'), files.env);
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

type Route = (url: URL, init?: RequestInit) => Response | Promise<Response>;

/** A fetch that answers from a handler and records the requests it saw. */
export function fakeFetch(route: Route): FetchFn & { calls: { url: string; headers: Headers }[] } {
  const calls: { url: string; headers: Headers }[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    calls.push({ url: url.href, headers: new Headers(init?.headers) });
    return route(url, init);
  }) as FetchFn & { calls: typeof calls };
  fn.calls = calls;
  return fn;
}

export const json = (status: number, body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** What fetch throws when nothing is listening. */
export function refused(): never {
  throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
}
