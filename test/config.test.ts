import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ConfigError, defaultRepoRoot, loadConfig, localBaseUrl } from '../src/core/config.ts';
import { BRAIN_ID, makeRepo } from './helpers.ts';

test('loads the config, brain ID and .env', async () => {
  const repo = await makeRepo({ env: 'OPENALEX_API_KEY=abc\nTHEBRAIN_API_KEY=def\nTHEBRAIN_API_URL=http://localhost:1/api/\n' });
  try {
    const c = loadConfig({ repoRoot: repo.root, processEnv: {} });
    assert.equal(c.port, 8780);
    assert.equal(c.brainId, BRAIN_ID);
    assert.equal(c.libraryDir, path.join(repo.root, 'library'));
    assert.equal(c.libraryDirFrom, 'pubkb.config.json');
    assert.equal(c.publicAbstracts, 'none');
    assert.equal(c.envFileFound, true);
    assert.deepEqual(c.secrets, { openalexApiKey: 'abc', thebrainApiKey: 'def', thebrainApiUrl: 'http://localhost:1/api/' });
  } finally {
    await repo.cleanup();
  }
});

test('process environment wins over .env, and PUBKB_LIBRARY_DIR wins over libraryDir', async () => {
  const repo = await makeRepo({ env: 'OPENALEX_API_KEY=from-file\nPUBKB_LIBRARY_DIR=/from/file\n' });
  try {
    const c = loadConfig({ repoRoot: repo.root, processEnv: { OPENALEX_API_KEY: 'from-env', PUBKB_LIBRARY_DIR: '~/lib' } });
    assert.equal(c.secrets.openalexApiKey, 'from-env');
    assert.equal(c.libraryDir, path.join(homedir(), 'lib'));
    assert.equal(c.libraryDirFrom, 'PUBKB_LIBRARY_DIR');
  } finally {
    await repo.cleanup();
  }
});

test('a missing .env is allowed, and empty values count as unset', async () => {
  const repo = await makeRepo();
  try {
    const c = loadConfig({ repoRoot: repo.root, processEnv: { THEBRAIN_API_KEY: '  ' } });
    assert.equal(c.envFileFound, false);
    assert.equal(c.secrets.thebrainApiKey, undefined);
  } finally {
    await repo.cleanup();
  }
});

for (const [label, files, message] of [
  ['a bad port', { config: { port: 99999, libraryDir: 'x' } }, /"port"/],
  ['a non-integer port', { config: { port: '8780', libraryDir: 'x' } }, /"port"/],
  ['an unknown abstract policy', { config: { port: 8780, libraryDir: 'x', publicAbstracts: 'all' } }, /"publicAbstracts"/],
  ['an unknown text extraction', { config: { port: 8780, libraryDir: 'x', textExtraction: 'rm -rf /' } }, /"textExtraction"/],
  ['no library dir', { config: { port: 8780 } }, /"libraryDir"/],
  ['invalid JSON', { config: '{ port: 8780' }, /isn't valid JSON/],
  ['a brain file that is not a GUID', { brain: 'my brain\n' }, /Brain ID/],
] as const) {
  test(`rejects ${label}`, async () => {
    const repo = await makeRepo(files);
    try {
      assert.throws(() => loadConfig({ repoRoot: repo.root, processEnv: {} }), (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, message);
        return true;
      });
    } finally {
      await repo.cleanup();
    }
  });
}

test('the default repo root is the PubKB repo', () => {
  assert.equal(defaultRepoRoot(), path.resolve(import.meta.dirname, '..'));
});

test('local URLs come from the configured port', () => {
  assert.equal(localBaseUrl({ port: 12345 }), 'http://localhost:12345');
});
