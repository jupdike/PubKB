#!/usr/bin/env node
// The `pubkb` command. Every subcommand shares src/core/.

import { stat } from 'node:fs/promises';
import path from 'node:path';
import { ArxivClient } from './core/arxiv.ts';
import { ConfigError, loadConfig } from './core/config.ts';
import { ingest, type IngestResult } from './core/ingest.ts';
import { ensureLibraryDirs, libraryPaths } from './core/library.ts';
import { openAlexClient } from './core/openalex.ts';
import { localWorkUrls } from './core/urls.ts';
import { formatChecks, runDoctor } from './doctor.ts';
import { PortInUseError, serveBanner, startServer } from './serve.ts';
import { install, restart, ServiceError, status, uninstall } from './service.ts';

const USAGE = `Usage: pubkb <command>

Commands:
  doctor [--json]   Check Node, config, library folders, pdftotext, the port,
                    OpenAlex and TheBrain.
  serve [--quiet]   Serve the library at the local URLs the brain links to.
  ingest [path] [--id <ref>] [--json]
                    Identify and file a PDF, or every PDF in a folder
                    (default: the inbox). --id names the work (W-id, DOI or
                    arXiv ID) for a PDF that went to ingest/review/.
  service <action>  macOS: run pubkb serve at login (launchd user agent).
    install [--node <path>] [--print]   write the plist and load it
                                        (--print: show the plist, change nothing)
    uninstall                           unload it and remove the plist
    restart                             restart it (after npm run build)
    status                              show the agent and the port

Planned (see PLAN.md): mcp, init.`;

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  switch (command) {
    case 'doctor': {
      const checks = await runDoctor();
      console.log(args.includes('--json') ? JSON.stringify(checks, null, 2) : formatChecks(checks));
      return checks.some((c) => c.status === 'fail') ? 1 : 0;
    }
    case 'serve':
      return serve(args.includes('--quiet'));
    case 'service':
      return service(args);
    case 'ingest':
      return ingestCommand(args);
    case 'mcp':
    case 'init':
      console.error(`pubkb ${command} isn't built yet. See PLAN.md.`);
      return 2;
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(USAGE);
      return 0;
    default:
      console.error(`Unknown command: ${command}\n\n${USAGE}`);
      return 2;
  }
}

async function serve(quiet: boolean): Promise<number> {
  const config = loadConfig();
  if (!(await stat(config.libraryDir).then((s) => s.isDirectory(), () => false))) {
    console.error(`The library folder ${config.libraryDir} doesn't exist. Run pubkb doctor.`);
    return 1;
  }
  let running;
  try {
    running = await startServer(config, { log: quiet ? undefined : (line) => console.log(line) });
  } catch (err) {
    if (err instanceof PortInUseError) {
      console.error(err.message);
      return 1;
    }
    throw err;
  }
  console.log(serveBanner(config, running));
  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await running.close();
  return 0;
}

async function ingestCommand(args: string[]): Promise<number> {
  let target: string | undefined;
  let id: string | undefined;
  let asJson = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json') asJson = true;
    else if (a === '--id') {
      id = args[++i];
      if (!id) {
        console.error('--id needs a W-id, DOI or arXiv ID.');
        return 2;
      }
    } else if (a.startsWith('--')) {
      console.error(`Unknown option: ${a}\n\n${USAGE}`);
      return 2;
    } else if (target === undefined) target = a;
    else {
      console.error('Give one file or folder.');
      return 2;
    }
  }

  const config = loadConfig();
  const dirs = await ensureLibraryDirs(config.libraryDir);
  if (!dirs.rootExists) {
    console.error(`The library folder ${config.libraryDir} doesn't exist. Run pubkb doctor.`);
    return 1;
  }
  const paths = libraryPaths(config.libraryDir);
  const openalex = openAlexClient(config, paths.openalexCache);
  const arxiv = new ArxivClient({ cacheDir: paths.arxivCache });
  let results: IngestResult[];
  try {
    results = await ingest(target, { ...config, openalex, arxiv }, { id });
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }

  if (asJson) {
    console.log(JSON.stringify({ results, usage: { openalex: openalex.usage, arxiv: arxiv.usage } }, null, 2));
  } else {
    if (results.length === 0) console.log(`No PDFs in ${target ?? 'the inbox'}.`);
    for (const r of results) console.log(formatResult(r, config));
    const spent = openalex.usage.spentUsd ? `, $${openalex.usage.spentUsd.toFixed(4)}` : '';
    console.log(
      `\nOpenAlex: ${openalex.usage.apiCalls} calls${spent}, ${openalex.usage.cacheHits} from cache. ` +
        `arXiv: ${arxiv.usage.apiCalls} calls, ${arxiv.usage.cacheHits} from cache.`,
    );
  }
  return results.some((r) => r.result === 'error') ? 1 : 0;
}

function formatResult(r: IngestResult, config: { port: number }): string {
  const name = path.basename(r.file);
  const pad = (s: string) => s.padEnd(9);
  const more = (lines: (string | false | undefined)[]) => lines.filter(Boolean).map((l) => `${' '.repeat(9)}${l}`);
  switch (r.result) {
    case 'added':
    case 'replaced':
      return [
        `${pad(r.result)}${r.key}  ${name}`,
        ...more([
          r.title && `"${r.title}"`,
          `version: ${r.version ?? 'unknown'} (${r.versionFrom})`,
          `identified by: ${r.identifiedBy}`,
          `text: ${r.text} · abstract: ${r.abstract ?? 'none'}${r.aliases.length ? ` · aliases: ${r.aliases.join(', ')}` : ''}`,
          r.previous && `replaced the ${r.previous.version ?? 'previous'} PDF, kept as ${r.previous.keptAs}`,
          !r.sourceRemoved && "copied; the original stays where it was (it isn't in the inbox)",
          ...r.warnings.map((w) => `warning: ${w}`),
          localWorkUrls(config, r.key).page,
        ]),
      ].join('\n');
    case 'exists':
      return `${pad('exists')}${r.key}  ${name} (same PDF; nothing changed)`;
    case 'review':
      return [
        `${pad('review')}${name} → ${r.movedTo}`,
        ...more([
          r.reason,
          ...r.candidates.map((c) => `candidate: ${[c.key, c.title && `"${c.title}"`, c.year].filter(Boolean).join(' ')} (${c.note})`),
          `note: ${r.note}`,
        ]),
      ].join('\n');
    case 'error':
      return `${pad('error')}${name}: ${r.message}`;
  }
}

async function service([action, ...args]: string[]): Promise<number> {
  switch (action) {
    case 'install': {
      const i = args.indexOf('--node');
      const node = i >= 0 ? args[i + 1] : undefined;
      if (i >= 0 && !node) {
        console.error('--node needs a path.');
        return 2;
      }
      console.log(await install({ node, print: args.includes('--print') }));
      return 0;
    }
    case 'uninstall':
      console.log(await uninstall());
      return 0;
    case 'restart':
      console.log(await restart());
      return 0;
    case 'status': {
      const { text, healthy } = await status();
      console.log(text);
      return healthy ? 0 : 1;
    }
    default:
      console.error(`Usage: pubkb service install|uninstall|restart|status\n\n${USAGE}`);
      return 2;
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  if (!(err instanceof ConfigError) && !(err instanceof ServiceError)) throw err;
  console.error(err.message);
  process.exitCode = 1;
}
