// `pubkb serve`: serves the library at the local URLs stored in the brain.
// Routes are in docs/DATA-MODEL.md ("Local URL routes").
//
// It listens on the loopback addresses only, and answers only requests whose
// Host is localhost, 127.0.0.1 or [::1], so a web page can't reach the library
// by pointing its own domain at 127.0.0.1 (DNS rebinding).

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { CHART_PAGE_PATH, CHART_PATH, CHART_SCRIPT_PATH, chartPage, citationChart, GraphvizError, HOVER_JS } from './core/chart.ts';
import { type Config, localBaseUrl } from './core/config.ts';
import { libraryPaths } from './core/library.ts';
import { AliasIndex, listMetaKeys, readMeta, type WorkMeta } from './core/meta.ts';
import { publicWorkUrls, WORK_FILES, type WorkFile, workPath } from './core/urls.ts';

export const LOOPBACK_HOSTS = ['127.0.0.1', '::1'] as const;
const ALLOWED_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface HandlerOptions {
  libraryDir: string;
  /** The brain: with it, the chart's dots open their thoughts in TheBrain. */
  brainId?: string;
  log?: (line: string) => void;
}

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

const FILE_TYPES: Record<WorkFile, { type: string; path: (paths: ReturnType<typeof libraryPaths>, key: string) => string }> = {
  pdf: { type: 'application/pdf', path: (p, key) => p.pdf(key) },
  abstract: { type: 'text/markdown; charset=utf-8', path: (p, key) => p.abstract(key) },
  text: { type: 'text/plain; charset=utf-8', path: (p, key) => p.text(key) },
  meta: { type: 'application/json; charset=utf-8', path: (p, key) => p.meta(key) },
};

const WORK_ROUTE = /^\/w\/([^/]+)(?:\/([a-z]+))?\/?$/;

export function createHandler({ libraryDir, brainId, log }: HandlerOptions): Handler {
  const paths = libraryPaths(libraryDir);
  const index = new AliasIndex(libraryDir);

  return async (req, res) => {
    res.on('finish', () => log?.(`${req.method} ${req.url} ${res.statusCode}`));

    if (!hostAllowed(req.headers.host)) return sendText(res, 403, 'Forbidden: pubkb serve answers only to localhost.\n');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return sendText(res, 405, 'Method not allowed.\n');
    }

    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    if (pathname === '/') return sendHtml(res, 200, await indexPage(libraryDir));
    if (pathname === '/health') return sendJson(res, 200, { service: 'pubkb' });
    if (pathname === CHART_SCRIPT_PATH) return send(res, 200, 'text/javascript; charset=utf-8', HOVER_JS);
    if (pathname === CHART_PATH || pathname === CHART_PAGE_PATH || pathname === `${CHART_PAGE_PATH}/`) {
      let chart;
      try {
        chart = await citationChart(libraryDir, { brainId });
      } catch (err) {
        if (!(err instanceof GraphvizError)) throw err;
        return sendHtml(res, 500, page('No chart', `<p>The chart couldn't be drawn: ${esc(err.message)}</p>`));
      }
      // Graphviz escapes the titles. The SVG runs no script; the page runs only /chart/hover.js.
      if (pathname === CHART_PATH) {
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
        return send(res, 200, 'image/svg+xml; charset=utf-8', chart.svg.toString('utf8'));
      }
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'");
      return send(res, 200, 'text/html; charset=utf-8', chartPage(chart.svg.toString('utf8')));
    }

    const match = WORK_ROUTE.exec(pathname);
    let key: string;
    try {
      key = decodeURIComponent(match?.[1] ?? '');
    } catch {
      key = '';
    }
    const file = match?.[2];
    if (!match || (file !== undefined && !(WORK_FILES as readonly string[]).includes(file))) {
      return sendHtml(res, 404, page('Not found', `<p>No such page: <code>${esc(pathname)}</code></p>`));
    }

    const resolved = await index.resolve(key);
    if (resolved.kind === 'unknown') {
      return sendHtml(res, 404, page('Unknown work', `<p>No work in the library has the key <code>${esc(key)}</code>.</p>`));
    }
    if (resolved.kind === 'alias') {
      res.setHeader('Location', workPath(resolved.key, file as WorkFile | undefined));
      return sendText(res, 301, `${key} is now ${resolved.key}.\n`);
    }

    if (file === undefined) return sendHtml(res, 200, await workPage(libraryDir, key));
    const spec = FILE_TYPES[file as WorkFile];
    const sent = await sendFile(req, res, spec.path(paths, key), spec.type, file === 'pdf' ? `${key}.pdf` : undefined);
    if (!sent) {
      sendHtml(res, 404, page('Not in the library', `<p>The library has no ${esc(file)} for <a href="${workPath(key)}">${esc(key)}</a>.</p>`));
    }
  };
}

function hostAllowed(host: string | undefined): boolean {
  if (!host) return false;
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
  return ALLOWED_HOSTNAMES.has((hostname ?? '').toLowerCase());
}

async function sendFile(req: IncomingMessage, res: ServerResponse, file: string, type: string, pdfName?: string): Promise<boolean> {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return false;
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': info.size,
    'Last-Modified': info.mtime.toUTCString(),
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    ...(pdfName ? { 'Content-Disposition': `inline; filename="${pdfName}"` } : {}),
  });
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  await new Promise<void>((resolve) => {
    const stream = createReadStream(file);
    stream.on('error', () => (res.destroy(), resolve()));
    res.on('close', () => (stream.destroy(), resolve()));
    stream.pipe(res);
  });
  return true;
}

function sendText(res: ServerResponse, status: number, body: string): void {
  send(res, status, 'text/plain; charset=utf-8', body);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  send(res, status, 'application/json; charset=utf-8', `${JSON.stringify(body)}\n`);
}

function sendHtml(res: ServerResponse, status: number, body: string): void {
  // Titles and names come from OpenAlex and are escaped, and the page runs no scripts at all.
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  send(res, status, 'text/html; charset=utf-8', body);
}

function send(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(res.req.method === 'HEAD' ? undefined : body);
}

// ---- Pages ----------------------------------------------------------------

async function workPage(libraryDir: string, key: string): Promise<string> {
  let meta: WorkMeta;
  try {
    meta = await readMeta(libraryDir, key);
  } catch (err) {
    return page(key, `<p class="problem">The meta file for ${esc(key)} can't be read: ${esc((err as Error).message)}</p>${await fileList(libraryDir, key)}`);
  }

  const urls = publicWorkUrls(meta.ids);
  const authors = (meta.authors ?? [])
    .slice()
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((a) => esc(a.name))
    .join(', ');
  const byline = [authors, meta.year, meta.venue?.name && esc(meta.venue.name)].filter(Boolean).join(' · ');
  const rows: [string, string | undefined][] = [
    ['Key', `<code>${esc(key)}</code>`],
    ['Status', meta.status && esc(meta.status)],
    ['PDF version', meta.version && esc(meta.version)],
    ['Reprinted in', meta.reprint && reprintCell(meta.reprint)],
    ['DOI', urls.doi && link(urls.doi, meta.ids!.doi!)],
    ['arXiv', urls.arxiv && link(urls.arxiv, meta.ids!.arxiv!)],
    ['OpenAlex', urls.openalex && link(urls.openalex, meta.ids!.openalex!)],
    ['HAL', urls.hal && link(urls.hal, meta.ids!.hal!)],
    ['Also known as', meta.aliases?.length ? meta.aliases.map((a) => `<code>${esc(a)}</code>`).join(', ') : undefined],
    [
      'Text',
      meta.text?.status === 'unavailable'
        ? 'unavailable (no usable text layer: scanned, or undecodable fonts)'
        : meta.text?.garbled
          ? `garbled, on the human's word (${esc(meta.text.garbled.at.slice(0, 10))}${meta.text.garbled.note ? `: ${esc(meta.text.garbled.note)}` : ''}): read the PDF`
          : undefined,
    ],
  ];
  const table = rows
    .filter((r): r is [string, string] => Boolean(r[1]))
    .map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`)
    .join('');

  return page(
    meta.title ?? key,
    `<h1>${esc(meta.title ?? key)}</h1>${byline ? `<p class="byline">${byline}</p>` : ''}<table>${table}</table>${await fileList(libraryDir, key)}`,
  );
}

async function fileList(libraryDir: string, key: string): Promise<string> {
  const paths = libraryPaths(libraryDir);
  const labels: Record<WorkFile, string> = { pdf: 'PDF', abstract: 'Abstract', text: 'Extracted text', meta: 'Meta (JSON)' };
  const items = await Promise.all(
    WORK_FILES.map(async (f) => {
      const exists = await stat(FILE_TYPES[f].path(paths, key)).then((s) => s.isFile(), () => false);
      return exists ? `<li><a href="${workPath(key, f)}">${labels[f]}</a></li>` : `<li class="missing">${labels[f]}: none</li>`;
    }),
  );
  return `<ul class="files">${items.join('')}</ul>`;
}

async function indexPage(libraryDir: string): Promise<string> {
  const keys = await listMetaKeys(libraryDir);
  if (keys.length === 0) {
    return page('PubKB library', '<h1>PubKB library</h1><p>The library is empty. Drop PDFs into <code>ingest/</code> and ingest them.</p>');
  }
  const works = await Promise.all(keys.map((key) => readMeta(libraryDir, key).catch(() => ({ key }) as WorkMeta)));
  works.sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999) || (a.title ?? a.key).localeCompare(b.title ?? b.key));
  const rows = works
    .map((w) => `<tr><td>${w.year ?? ''}</td><td><a href="${workPath(w.key)}">${esc(w.title ?? w.key)}</a></td><td>${esc(w.status ?? '')}</td></tr>`)
    .join('');
  return page(
    'PubKB library',
    `<h1>PubKB library</h1><p>${works.length} work${works.length === 1 ? '' : 's'}</p><table class="index"><tr><th>Year</th><th>Title</th><th>Status</th></tr>${rows}</table>`,
  );
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
body { font: 16px/1.5 system-ui, sans-serif; max-width: 46rem; margin: 2rem auto; padding: 0 1rem; color: #222; }
h1 { font-size: 1.4rem; line-height: 1.3; margin-bottom: .25rem; }
.byline { color: #555; margin-top: 0; }
table { border-collapse: collapse; margin: 1rem 0; }
th, td { text-align: left; vertical-align: top; padding: .2rem .8rem .2rem 0; }
th { color: #555; font-weight: 500; }
.index td:first-child { color: #555; }
.files .missing, .problem { color: #888; }
a { color: #1a5fb4; }
@media (prefers-color-scheme: dark) { body { background: #1b1b1b; color: #ddd; } th, .byline { color: #aaa; } a { color: #8cb4ff; } }
</style></head>
<body>${body}<p class="byline"><a href="/">Library</a></p></body></html>
`;
}

/** The record a reprint PDF is: venue and year, then its DOI (or W-id) as a link. */
function reprintCell(r: NonNullable<WorkMeta['reprint']>): string {
  const where = [r.venue && esc(r.venue), r.year].filter(Boolean).join(' ');
  const id = r.doi ? link(publicWorkUrls({ doi: r.doi }).doi!, r.doi) : link(publicWorkUrls({ openalex: r.openalex }).openalex!, r.openalex);
  return [where, id].filter(Boolean).join(' · ');
}

function link(href: string, text: string): string {
  return `<a href="${esc(href)}">${esc(text)}</a>`;
}

function esc(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// ---- Listening ------------------------------------------------------------

export class PortInUseError extends Error {
  override name = 'PortInUseError';
}

export interface RunningServer {
  addresses: string[];
  close(): Promise<void>;
}

/**
 * Listens on 127.0.0.1 and ::1 at the configured port, so that "localhost"
 * works whichever address it resolves to. A machine without IPv6 gets only
 * 127.0.0.1.
 */
export async function startServer(
  config: Pick<Config, 'port' | 'libraryDir'> & Partial<Pick<Config, 'brainId'>>,
  opts: { log?: (line: string) => void } = {},
): Promise<RunningServer> {
  const handler = createHandler({ libraryDir: config.libraryDir, brainId: config.brainId, log: opts.log });
  const servers: Server[] = [];
  const addresses: string[] = [];
  const closeAll = () =>
    Promise.all(
      servers.map(
        (s) =>
          new Promise<void>((r) => {
            s.close(() => r());
            s.closeAllConnections();
          }),
      ),
    ).then(() => undefined);

  for (const host of LOOPBACK_HOSTS) {
    const server = createServer((req, res) => {
      handler(req, res).catch((err: unknown) => {
        opts.log?.(`error: ${(err as Error).stack ?? err}`);
        if (!res.headersSent) sendText(res, 500, 'Internal error.\n');
        else res.destroy();
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, host, () => (server.off('error', reject), resolve()));
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (host === '::1' && (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT')) continue;
      await closeAll();
      if (code === 'EADDRINUSE') {
        throw new PortInUseError(`Port ${config.port} on ${host} is already in use. Is pubkb serve already running?`);
      }
      throw err;
    }
    servers.push(server);
    addresses.push(host.includes(':') ? `[${host}]:${config.port}` : `${host}:${config.port}`);
  }
  return { addresses, close: closeAll };
}

export function serveBanner(config: Pick<Config, 'port' | 'libraryDir'>, running: RunningServer): string {
  return `pubkb serve: ${localBaseUrl(config)}/ (listening on ${running.addresses.join(', ')})\nlibrary: ${config.libraryDir}`;
}
