// `pubkb service`: runs `pubkb serve` at login on macOS, as a launchd user agent,
// so the local links in the brain always work.
//
// The plist is written at install time, never committed: it holds absolute
// paths (node, this repo, the home folder) that only make sense on this machine.
// It never holds the port; `pubkb serve` reads that from pubkb.config.json.

import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { type Config, loadConfig } from './core/config.ts';
import { checkNode, checkPort, type Check } from './doctor.ts';

const run = promisify(execFile);

export const SERVICE_LABEL = 'local.pubkb.serve';

export interface ServicePaths {
  plist: string;
  logDir: string;
  log: string;
}

export function servicePaths(home: string, label = SERVICE_LABEL): ServicePaths {
  const logDir = path.join(home, 'Library', 'Logs', 'pubkb');
  return {
    plist: path.join(home, 'Library', 'LaunchAgents', `${label}.plist`),
    logDir,
    log: path.join(logDir, 'serve.log'),
  };
}

export interface PlistOptions {
  label: string;
  /** Absolute: launchd's PATH is minimal and won't find node. */
  nodePath: string;
  /** Absolute path of dist/cli.js. */
  cliPath: string;
  workingDirectory: string;
  logPath: string;
  env?: Record<string, string>;
}

/** The launchd property list that runs `node dist/cli.js serve --quiet` at login and keeps it running. */
export function buildPlist(o: PlistOptions): string {
  for (const [name, p] of [['node', o.nodePath], ['cli', o.cliPath], ['working directory', o.workingDirectory], ['log', o.logPath]]) {
    if (!path.isAbsolute(p!)) throw new Error(`The ${name} path must be absolute: ${p}`);
  }
  const str = (s: string) => `<string>${xml(s)}</string>`;
  const env = Object.entries(o.env ?? {});
  const envBlock = env.length
    ? `
  <key>EnvironmentVariables</key>
  <dict>
${env.map(([k, v]) => `    <key>${xml(k)}</key>\n    ${str(v)}`).join('\n')}
  </dict>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by \`pubkb service install\`. Remove it with \`pubkb service uninstall\`. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  ${str(o.label)}
  <key>ProgramArguments</key>
  <array>
    ${str(o.nodePath)}
    ${str(o.cliPath)}
    <string>serve</string>
    <string>--quiet</string>
  </array>
  <key>WorkingDirectory</key>
  ${str(o.workingDirectory)}${envBlock}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  ${str(o.logPath)}
  <key>StandardErrorPath</key>
  ${str(o.logPath)}
</dict>
</plist>
`;
}

function xml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}

export interface AgentState {
  loaded: boolean;
  state?: string;
  pid?: number;
  lastExit?: string;
}

/** Reads the fields pubkb cares about from `launchctl print gui/<uid>/<label>`. */
export function parseLaunchctlPrint(output: string): Omit<AgentState, 'loaded'> {
  const field = (name: string) => new RegExp(`^\\s*${name} = (.+)$`, 'm').exec(output)?.[1]?.trim();
  const pid = field('pid');
  return { state: field('state'), pid: pid && /^\d+$/.test(pid) ? Number(pid) : undefined, lastExit: field('last exit code') };
}

/**
 * The node to put in the plist: --node if given, else the node running this
 * command, by the first PATH entry that links to it. process.execPath is often
 * a versioned folder that an upgrade deletes (Homebrew's Cellar, say), whereas
 * PATH holds a stable link to it (/opt/homebrew/bin/node).
 */
export async function findNode(explicit: string | undefined, envPath = process.env.PATH ?? '', running = process.execPath): Promise<string> {
  if (explicit) return path.resolve(explicit);
  const target = await realpath(running).catch(() => running);
  for (const dir of envPath.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, 'node');
    const isFile = await stat(candidate).then((s) => s.isFile(), () => false);
    if (!isFile || !(await access(candidate, constants.X_OK).then(() => true, () => false))) continue;
    if ((await realpath(candidate).catch(() => '')) === target) return candidate;
  }
  return running;
}

// ---- launchd --------------------------------------------------------------

interface Context {
  config: Config;
  paths: ServicePaths;
  domain: string;
  target: string;
}

function context(): Context {
  if (process.platform !== 'darwin') throw new ServiceError('pubkb service uses launchd, so it works on macOS only.');
  const domain = `gui/${process.getuid!()}`;
  return { config: loadConfig(), paths: servicePaths(homedir()), domain, target: `${domain}/${SERVICE_LABEL}` };
}

export class ServiceError extends Error {
  override name = 'ServiceError';
}

async function launchctl(...args: string[]): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout, stderr } = await run('launchctl', args);
    return { ok: true, out: stdout + stderr };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message: string };
    return { ok: false, out: (e.stdout ?? '') + (e.stderr ?? '') || e.message };
  }
}

async function agentState(target: string): Promise<AgentState> {
  const res = await launchctl('print', target);
  return res.ok ? { loaded: true, ...parseLaunchctlPrint(res.out) } : { loaded: false };
}

async function waitForServer(config: Config, ms = 5_000): Promise<Check> {
  const until = Date.now() + ms;
  for (;;) {
    const [check] = await checkPort(config);
    if (/pubkb serve is running/.test(check!.detail) || Date.now() > until) return check!;
    await new Promise((r) => setTimeout(r, 250));
  }
}

export async function install(opts: { node?: string; print?: boolean }): Promise<string> {
  const { config, paths, domain, target } = context();
  const cliPath = path.join(config.repoRoot, 'dist', 'cli.js');
  const nodePath = await findNode(opts.node);

  const { stdout } = await run(nodePath, ['--version']).catch(() => {
    throw new ServiceError(`Can't run ${nodePath}. Pass the node to use with --node <path>.`);
  });
  const nodeCheck = checkNode(stdout.trim().replace(/^v/, ''));
  if (nodeCheck.status !== 'ok') throw new ServiceError(`${nodePath} is Node ${nodeCheck.detail}. Pass another with --node <path>.`);

  // A PUBKB_LIBRARY_DIR from the shell would otherwise be lost: launchd doesn't read shell profiles.
  const env: Record<string, string> = {};
  if (process.env.PUBKB_LIBRARY_DIR) env.PUBKB_LIBRARY_DIR = process.env.PUBKB_LIBRARY_DIR;
  if (process.env.PUBKB_HOME) env.PUBKB_HOME = process.env.PUBKB_HOME;

  const plist = buildPlist({ label: SERVICE_LABEL, nodePath, cliPath, workingDirectory: config.repoRoot, logPath: paths.log, env });
  if (opts.print) return plist.trimEnd();

  if (!(await stat(cliPath).then((s) => s.isFile(), () => false))) {
    throw new ServiceError(`${cliPath} doesn't exist. Run npm run build first.`);
  }

  const lines: string[] = [];
  if ((await agentState(target)).loaded) {
    await launchctl('bootout', target);
    lines.push(`Unloaded the old ${SERVICE_LABEL}.`);
  }
  await mkdir(path.dirname(paths.plist), { recursive: true });
  await mkdir(paths.logDir, { recursive: true });
  await writeFile(paths.plist, plist, { mode: 0o644 });
  lines.push(`Wrote ${paths.plist}`, `  runs ${nodePath} ${cliPath} serve --quiet`, `  logs to ${paths.log}`);

  // Right after a bootout, launchd may still be tearing the old job down, so retry briefly.
  let boot = await launchctl('bootstrap', domain, paths.plist);
  for (let i = 0; !boot.ok && i < 4; i++) {
    await new Promise((r) => setTimeout(r, 500));
    boot = await launchctl('bootstrap', domain, paths.plist);
  }
  if (!boot.ok) throw new ServiceError(`${lines.join('\n')}\nlaunchctl bootstrap failed: ${boot.out.trim()}`);
  lines.push(`Loaded it into ${domain}; it starts at every login.`);
  const check = await waitForServer(config);
  lines.push(`Port ${check.detail}`);
  return lines.join('\n');
}

export async function uninstall(): Promise<string> {
  const { paths, target } = context();
  const lines: string[] = [];
  if ((await agentState(target)).loaded) {
    const res = await launchctl('bootout', target);
    if (!res.ok) throw new ServiceError(`launchctl bootout failed: ${res.out.trim()}`);
    lines.push(`Unloaded ${SERVICE_LABEL}; pubkb serve has stopped.`);
  } else {
    lines.push(`${SERVICE_LABEL} wasn't loaded.`);
  }
  if (await stat(paths.plist).then(() => true, () => false)) {
    await rm(paths.plist);
    lines.push(`Removed ${paths.plist}`);
  }
  lines.push(`Logs are kept in ${paths.logDir}`);
  return lines.join('\n');
}

export async function restart(): Promise<string> {
  const { config, target } = context();
  if (!(await agentState(target)).loaded) throw new ServiceError(`${SERVICE_LABEL} isn't loaded. Run pubkb service install.`);
  const res = await launchctl('kickstart', '-k', target);
  if (!res.ok) throw new ServiceError(`launchctl kickstart failed: ${res.out.trim()}`);
  // kickstart -k returns before the old process has let go of the port.
  await new Promise((r) => setTimeout(r, 500));
  const check = await waitForServer(config);
  return `Restarted ${SERVICE_LABEL}.\nPort ${check.detail}`;
}

/** Returns the report and whether all is well (installed, running, and holding the port). */
export async function status(): Promise<{ text: string; healthy: boolean }> {
  const { config, paths, target } = context();
  const installed = await stat(paths.plist).then(() => true, () => false);
  const agent = await agentState(target);
  const [port] = await checkPort(config);
  const serving = /pubkb serve is running/.test(port!.detail);

  const agentLine = !agent.loaded
    ? 'not loaded'
    : [agent.state ?? 'loaded', agent.pid && `pid ${agent.pid}`, agent.lastExit && agent.lastExit !== '(never exited)' && `last exit ${agent.lastExit}`]
        .filter(Boolean)
        .join(', ');
  const text = [
    `Plist  ${installed ? paths.plist : 'not installed (pubkb service install)'}`,
    `Agent  ${SERVICE_LABEL}: ${agentLine}`,
    `Port   ${port!.detail}`,
    `Log    ${paths.log}`,
  ].join('\n');
  return { text, healthy: installed && agent.loaded && serving };
}
