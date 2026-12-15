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

/** An arXiv API Atom entry, as export.arxiv.org shapes it (trimmed). */
export function atomEntry(id: string, extra: { title?: string; summary?: string; doi?: string; published?: string; version?: number } = {}): string {
  return `<entry>
    <id>http://arxiv.org/abs/${id}v${extra.version ?? 2}</id>
    <updated>2021-02-03T00:00:00Z</updated>
    <published>${extra.published ?? '2021-01-04T18:00:00Z'}</published>
    <title>${extra.title ?? 'A Synthetic Study of\n  Imaginary Graphs'}</title>
    <summary>  ${extra.summary ?? 'We study imaginary graphs &amp; their\n  absent edges.'}\n</summary>
    <author><name>Ada Lovelace</name></author>
    <author><name>Alan Turing</name><arxiv:affiliation>Somewhere</arxiv:affiliation></author>
    ${extra.doi ? `<arxiv:doi>${extra.doi}</arxiv:doi>` : ''}
    <arxiv:primary_category xmlns:arxiv="http://arxiv.org/schemas/atom" term="cs.LG" scheme="http://arxiv.org/schemas/atom"/>
  </entry>`;
}

export function atomFeed(...entries: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <title>arXiv Query</title>
  ${entries.join('\n')}
</feed>`;
}

/** Text as an undecodable font gives it: each glyph comes out as some other character. */
export function scramble(text: string): string {
  const from = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const to = 'yZ|fc4Je_ia8Rm2pdeEgiv7Ük8Q@Ö3BGp9Ñ2/0ÍXWÕ$IRS>.13K';
  return [...text].map((c) => (from.includes(c) ? to[from.indexOf(c)] : c)).join('');
}
