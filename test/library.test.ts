import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ensureLibraryDirs, LIBRARY_DIRS, libraryPaths } from '../src/core/library.ts';

test('creates every library folder inside an existing root, once', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pubkb-lib-'));
  try {
    const first = await ensureLibraryDirs(root);
    assert.equal(first.rootExists, true);
    assert.deepEqual(first.created, [...LIBRARY_DIRS]);
    for (const dir of LIBRARY_DIRS) assert.ok(existsSync(path.join(root, dir)), dir);

    const second = await ensureLibraryDirs(root);
    assert.deepEqual(second.created, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('never creates a missing library root', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'pubkb-lib-'));
  const root = path.join(parent, 'not-mounted');
  try {
    const result = await ensureLibraryDirs(root);
    assert.equal(result.rootExists, false);
    assert.equal(existsSync(root), false);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('files are named by work key', () => {
  const p = libraryPaths('/lib');
  assert.equal(p.pdf('W2741809807'), path.join('/lib', 'data', 'pdf', 'W2741809807.pdf'));
  assert.equal(p.meta('PKB-7QH2M4XK9D'), path.join('/lib', 'data', 'meta', 'PKB-7QH2M4XK9D.json'));
});
