import assert from 'node:assert/strict';
import { readdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ensureLibraryDirs, libraryPaths } from '../src/core/library.ts';
import { AliasIndex, isWorkKey, listMetaKeys, mintPkbKey, randomPkbKey, readMeta, writeMeta } from '../src/core/meta.ts';
import { localWorkUrls, publicWorkUrls } from '../src/core/urls.ts';

test('work keys', () => {
  for (const ok of ['W2741809807', 'PKB-7QH2M4XK9D']) assert.ok(isWorkKey(ok), ok);
  for (const bad of ['w2741809807', 'W', 'PKB-7QH2M4XK9', 'PKB-7QH2M4XK9I', 'A123', '../W1', 'W1.json', '']) {
    assert.ok(!isWorkKey(bad), bad);
  }
});

test('meta files are written atomically and read back', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pubkb-meta-'));
  try {
    await ensureLibraryDirs(root);
    await writeMeta(root, { key: 'W1', title: 'One' });
    await writeMeta(root, { key: 'W1', title: 'One, again' });
    assert.equal((await readMeta(root, 'W1')).title, 'One, again');
    assert.deepEqual(await readdir(libraryPaths(root).metaDir), ['W1.json'], 'no temporary files left');
    await assert.rejects(writeMeta(root, { key: '../evil' }), /Not a work key/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a meta file must describe its own key', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pubkb-meta-'));
  try {
    await ensureLibraryDirs(root);
    await writeFile(libraryPaths(root).meta('W2'), JSON.stringify({ key: 'W3' }));
    await assert.rejects(readMeta(root, 'W2'), /doesn't describe W2/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('alias index: canonical keys win, clashes and broken files are reported', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pubkb-meta-'));
  try {
    await ensureLibraryDirs(root);
    await writeMeta(root, { key: 'W1', aliases: ['W9', 'W2'] });
    await writeMeta(root, { key: 'W2', aliases: ['W9'] });
    await writeFile(libraryPaths(root).meta('W3'), 'not json');
    await writeFile(path.join(libraryPaths(root).metaDir, 'notes.json'), '{}');
    assert.deepEqual(await listMetaKeys(root), ['W1', 'W2', 'W3']);

    const index = new AliasIndex(root);
    assert.deepEqual(await index.resolve('W2'), { kind: 'canonical', key: 'W2' });
    assert.deepEqual(await index.resolve('W9'), { kind: 'alias', key: 'W1' });
    assert.deepEqual(await index.resolve('W404'), { kind: 'unknown' });
    assert.deepEqual(await index.resolve('../W1'), { kind: 'unknown' });
    assert.equal(index.problems.length, 3, index.problems.join('\n'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('local URLs use the configured port; public URLs are encoded', () => {
  assert.deepEqual(localWorkUrls({ port: 9999 }, 'W1'), {
    page: 'http://localhost:9999/w/W1',
    pdf: 'http://localhost:9999/w/W1/pdf',
    abstract: 'http://localhost:9999/w/W1/abstract',
    text: 'http://localhost:9999/w/W1/text',
    meta: 'http://localhost:9999/w/W1/meta',
  });
  assert.deepEqual(publicWorkUrls({ doi: '10.1002/(SICI)1097#x', arxiv: '1706.03762', openalex: 'W1', hal: 'hal-00637048' }), {
    doi: 'https://doi.org/10.1002/(SICI)1097%23x',
    arxiv: 'https://arxiv.org/abs/1706.03762',
    openalex: 'https://openalex.org/W1',
    hal: 'https://hal.science/hal-00637048',
  });
  assert.deepEqual(publicWorkUrls(undefined), { doi: undefined, arxiv: undefined, openalex: undefined, hal: undefined });
});

test('PKB- keys: 10 Crockford base32 characters; minting skips keys the library already uses', async () => {
  for (let i = 0; i < 200; i++) {
    const k = randomPkbKey();
    assert.match(k, /^PKB-[0-9A-HJKMNP-TV-Z]{10}$/);
    assert.ok(isWorkKey(k));
  }
  // A fixed sequence: the first key is taken (a meta file), the second is an orphan PDF, the third is free.
  const lib = await mkdtemp(path.join(tmpdir(), 'pubkb-mint-'));
  try {
    await ensureLibraryDirs(lib);
    const seq = [0, 1, 2];
    let n = 0;
    const random = () => seq[Math.floor(n++ / 10)]!;
    await writeMeta(lib, { key: 'PKB-0000000000', status: 'verified' });
    await writeFile(libraryPaths(lib).pdf('PKB-1111111111'), '%PDF-1.4 orphan');
    assert.equal(await mintPkbKey(lib, random), 'PKB-2222222222');
  } finally {
    await rm(lib, { recursive: true, force: true });
  }
});
