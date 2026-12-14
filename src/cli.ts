#!/usr/bin/env node
// The `pubkb` command. Every subcommand shares src/core/.

import { stat } from 'node:fs/promises';
import { ConfigError, loadConfig } from './core/config.ts';
import { formatChecks, runDoctor } from './doctor.ts';
import { PortInUseError, serveBanner, startServer } from './serve.ts';
import { install, restart, ServiceError, status, uninstall } from './service.ts';

const USAGE = `Usage: pubkb <command>

Commands:
  doctor [--json]   Check Node, config, library folders, pdftotext, the port,
                    OpenAlex and TheBrain.
  serve [--quiet]   Serve the library at the local URLs the brain links to.
  service <action>  macOS: run pubkb serve at login (launchd user agent).
    install [--node <path>] [--print]   write the plist and load it
                                        (--print: show the plist, change nothing)
    uninstall                           unload it and remove the plist
    restart                             restart it (after npm run build)
    status                              show the agent and the port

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
    case 'service':
      return service(args);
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
