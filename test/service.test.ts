import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { buildPlist, findNode, parseLaunchctlPrint, SERVICE_LABEL, servicePaths } from '../src/service.ts';

const run = promisify(execFile);

// Made-up paths, with characters XML must escape.
const OPTS = {
  label: SERVICE_LABEL,
  nodePath: '/opt/node/bin/node',
  cliPath: '/srv/R&D <pubkb>/dist/cli.js',
  workingDirectory: '/srv/R&D <pubkb>',
  logPath: '/home/someone/Library/Logs/pubkb/serve.log',
};

test('plist: runs dist/cli.js serve --quiet with an absolute node, at load and kept alive', () => {
  const plist = buildPlist(OPTS);
  assert.match(plist, /<string>\/opt\/node\/bin\/node<\/string>\s*<string>\/srv\/R&amp;D &lt;pubkb&gt;\/dist\/cli\.js<\/string>\s*<string>serve<\/string>\s*<string>--quiet<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.doesNotMatch(plist, /EnvironmentVariables/);
  // The port lives in pubkb.config.json only.
  assert.doesNotMatch(plist, /8780|localhost/);
});

test('plist: refuses relative paths', () => {
  assert.throws(() => buildPlist({ ...OPTS, nodePath: 'node' }), /node path must be absolute/);
  assert.throws(() => buildPlist({ ...OPTS, cliPath: 'dist/cli.js' }), /cli path must be absolute/);
});

test('plist: is a valid property list with the expected values', { skip: process.platform !== 'darwin' && 'needs plutil (macOS)' }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pubkb-plist-'));
  try {
    const file = path.join(dir, 'agent.plist');
    await writeFile(file, buildPlist({ ...OPTS, env: { PUBKB_LIBRARY_DIR: '/data/a&b' } }));
    await run('plutil', ['-lint', file]);
    const { stdout } = await run('plutil', ['-convert', 'json', '-o', '-', file]);
    assert.deepEqual(JSON.parse(stdout), {
      Label: SERVICE_LABEL,
      ProgramArguments: [OPTS.nodePath, OPTS.cliPath, 'serve', '--quiet'],
      WorkingDirectory: OPTS.workingDirectory,
      EnvironmentVariables: { PUBKB_LIBRARY_DIR: '/data/a&b' },
      RunAtLoad: true,
      KeepAlive: true,
      StandardOutPath: OPTS.logPath,
      StandardErrorPath: OPTS.logPath,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('paths: the plist in LaunchAgents, logs in Library/Logs', () => {
  const p = servicePaths('/home/someone');
  assert.equal(p.plist, `/home/someone/Library/LaunchAgents/${SERVICE_LABEL}.plist`);
  assert.equal(p.log, '/home/someone/Library/Logs/pubkb/serve.log');
});

test('launchctl print: reads state, pid and last exit code', () => {
  const running = parseLaunchctlPrint(
    `gui/501/${SERVICE_LABEL} = {\n\tactive count = 1\n\tpath = /x.plist\n\tstate = running\n\tprogram = /opt/node/bin/node\n\tpid = 4242\n\tlast exit code = (never exited)\n}`,
  );
  assert.deepEqual(running, { state: 'running', pid: 4242, lastExit: '(never exited)' });
  const waiting = parseLaunchctlPrint('\tstate = spawn scheduled\n\tlast exit code = 1\n');
  assert.deepEqual(waiting, { state: 'spawn scheduled', pid: undefined, lastExit: '1' });
});

test('findNode: --node wins, then a PATH link to the running node, never another node', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pubkb-node-'));
  try {
    const [dirNode, otherNode, link, versioned] = ['a', 'b', 'c', 'Cellar/node/1.2.3/bin'].map((d) => path.join(dir, d));
    for (const d of [dirNode, otherNode, link, versioned]) await mkdir(d!, { recursive: true });
    const running = path.join(versioned!, 'node');
    await writeFile(running, '#!/bin/sh\n');
    await chmod(running, 0o755);
    await mkdir(path.join(dirNode!, 'node')); // a folder named node (emsdk has one)
    await writeFile(path.join(otherNode!, 'node'), '#!/bin/sh\n'); // a different node
    await chmod(path.join(otherNode!, 'node'), 0o755);
    await symlink(running, path.join(link!, 'node'));

    const PATH = ['relative/bin', dirNode, otherNode, link].join(path.delimiter);
    assert.equal(await findNode(undefined, PATH, running), path.join(link!, 'node'));
    assert.equal(await findNode(undefined, [dirNode, otherNode].join(path.delimiter), running), running);
    assert.equal(await findNode('/custom/node', PATH, running), '/custom/node');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
