import assert from 'node:assert/strict';
import { createServer, type Socket } from 'node:net';
import { test } from 'node:test';
import { type Config, loadConfig } from '../src/core/config.ts';
import { normalizeBaseUrl } from '../src/core/thebrain.ts';
import { checkNode, checkOpenAlex, checkPort, checkTheBrain, formatChecks, runDoctor } from '../src/doctor.ts';
import { BRAIN_ID, fakeFetch, json, makeRepo, refused } from './helpers.ts';

async function withConfig(env: string, fn: (c: Config) => Promise<void>) {
  const repo = await makeRepo({ env });
  try {
    await fn(loadConfig({ repoRoot: repo.root, processEnv: {} }));
  } finally {
    await repo.cleanup();
  }
}

const THEBRAIN_ENV = 'THEBRAIN_API_KEY=k\nTHEBRAIN_API_URL=http://localhost:11522/api/\n';

test('Node version', () => {
  assert.equal(checkNode('22.18.0').status, 'ok');
  assert.equal(checkNode('25.2.1').status, 'ok');
  assert.equal(checkNode('22.17.1').status, 'fail');
  assert.equal(checkNode('20.19.0').status, 'fail');
});

test('TheBrain: opens the brain with a bearer key', async () => {
  await withConfig(THEBRAIN_ENV, async (c) => {
    const f = fakeFetch((url) => json(200, { id: BRAIN_ID, name: 'PubKB Brain', homeThoughtId: 'h' }));
    const [check] = await checkTheBrain(c, f);
    assert.equal(check?.status, 'ok');
    assert.match(check!.detail, /"PubKB Brain"/);
    assert.equal(f.calls[0]?.url, `http://localhost:11522/api/v2/brains/${BRAIN_ID}`);
    assert.equal(f.calls[0]?.headers.get('authorization'), 'Bearer k');
  });
});

test('TheBrain: tells a wrong brain ID from a wrong key', async () => {
  await withConfig(THEBRAIN_ENV, async (c) => {
    const wrongBrain = fakeFetch((url) => (url.pathname.endsWith('/v2/brains') ? json(200, [{}, {}]) : json(401, 'unauthorized')));
    assert.match((await checkTheBrain(c, wrongBrain))[0]!.detail, /isn't among the 2 brains.*pubkb-brain\.txt/);

    const wrongKey = fakeFetch(() => json(401, 'unauthorized'));
    assert.match((await checkTheBrain(c, wrongKey))[0]!.detail, /THEBRAIN_API_KEY was refused/);
  });
});

test('TheBrain: an app without the v2 API', async () => {
  await withConfig(THEBRAIN_ENV, async (c) => {
    assert.match((await checkTheBrain(c, fakeFetch(() => json(404, ''))))[0]!.detail, /no version 2 API/);
  });
});

test('TheBrain: says when the app is not reachable', async () => {
  await withConfig(THEBRAIN_ENV, async (c) => {
    const [check] = await checkTheBrain(c, fakeFetch(refused));
    assert.equal(check?.status, 'fail');
    assert.match(check!.detail, /ECONNREFUSED.*Is TheBrain running/);
  });
});

test('TheBrain: missing settings', async () => {
  await withConfig('', async (c) => {
    assert.match((await checkTheBrain(c, fakeFetch(refused)))[0]!.detail, /THEBRAIN_API_URL is not set/);
  });
});

test('TheBrain base URL gets a trailing slash, and /api/ when it has no path', () => {
  assert.equal(normalizeBaseUrl('http://localhost:11522/api'), 'http://localhost:11522/api/');
  assert.equal(normalizeBaseUrl('http://localhost:8001'), 'http://localhost:8001/api/');
});

test('OpenAlex: sends the key in a header, not the URL', async () => {
  await withConfig('OPENALEX_API_KEY=secret\n', async (c) => {
    const f = fakeFetch(() =>
      json(200, { rate_limit: { daily_budget_usd: 1, daily_used_usd: 0.2, daily_remaining_usd: 0.8, resets_at: '2026-12-15T00:00:00Z' } }),
    );
    const [check] = await checkOpenAlex(c, f);
    assert.equal(check?.status, 'ok');
    assert.match(check!.detail, /\$0\.8 of \$1/);
    assert.equal(f.calls[0]?.url, 'https://api.openalex.org/rate-limit');
    assert.equal(f.calls[0]?.headers.get('authorization'), 'Bearer secret');
  });
});

test('OpenAlex: invalid, inactive and missing keys', async () => {
  await withConfig('OPENALEX_API_KEY=bad\n', async (c) => {
    assert.match((await checkOpenAlex(c, fakeFetch(() => json(401, {}))))[0]!.detail, /invalid key/);
    assert.match((await checkOpenAlex(c, fakeFetch(() => json(403, {}))))[0]!.detail, /not activated/);
  });
  await withConfig('', async (c) => {
    assert.match((await checkOpenAlex(c, fakeFetch(refused)))[0]!.detail, /OPENALEX_API_KEY is not set/);
  });
});

test('Port: warns when something else is listening, never suggests another port', async () => {
  // A TCP server that never answers HTTP, so the /health probe has to time out.
  const sockets = new Set<Socket>();
  const server = createServer((s) => void sockets.add(s)).listen(0, 'localhost');
  await new Promise((resolve) => server.once('listening', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const [busy] = await checkPort({ port } as Config);
    assert.equal(busy?.status, 'warn');
    assert.doesNotMatch(busy!.detail, /change|another port|different port/i);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
  const [free] = await checkPort({ port } as Config);
  assert.equal(free?.status, 'ok');
});

test('a broken config still reports Node and pdftotext, and fails', async () => {
  const repo = await makeRepo({ config: { port: 'nope' } });
  try {
    const checks = await runDoctor({ load: { repoRoot: repo.root, processEnv: {} }, fetch: fakeFetch(refused) });
    assert.deepEqual(
      checks.map((c) => c.name).slice(0, 3),
      ['Node', 'Config', 'pdftotext'],
    );
    assert.equal(checks.find((c) => c.name === 'Config')?.status, 'fail');
    assert.match(formatChecks(checks), /1 problem|problems/);
  } finally {
    await repo.cleanup();
  }
});
