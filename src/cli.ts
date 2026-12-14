#!/usr/bin/env node
// The `pubkb` command. Every subcommand shares src/core/.

import { stat } from 'node:fs/promises';
import { ConfigError, loadConfig } from './core/config.ts';
import { formatChecks, runDoctor } from './doctor.ts';
import { PortInUseError, serveBanner, startServer } from './serve.ts';

const USAGE = `Usage: pubkb <command>

Commands:
  doctor [--json]   Check Node, config, library folders, pdftotext, the port,
                    OpenAlex and TheBrain.
  serve [--quiet]   Serve the library at the local URLs the brain links to.

Planned (see PLAN.md): mcp, init, ingest.`;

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
    case 'mcp':
    case 'init':
    case 'ingest':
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

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(err.message);
  process.exitCode = 1;
}
