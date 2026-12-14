#!/usr/bin/env node
// The `pubkb` command. Every subcommand shares src/core/.

import { formatChecks, runDoctor } from './doctor.ts';

const USAGE = `Usage: pubkb <command>

Commands:
  doctor [--json]   Check Node, config, library folders, pdftotext, the port,
                    OpenAlex and TheBrain.

Planned (see PLAN.md): serve, mcp, init, ingest.`;

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  switch (command) {
    case 'doctor': {
      const checks = await runDoctor();
      console.log(args.includes('--json') ? JSON.stringify(checks, null, 2) : formatChecks(checks));
      return checks.some((c) => c.status === 'fail') ? 1 : 0;
    }
    case 'serve':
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

process.exitCode = await main(process.argv.slice(2));
