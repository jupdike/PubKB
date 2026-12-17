// The frontier's ranking, from meta files alone (src/core/fanout.ts). The tools
// around it are tested through the MCP server in test/mcp.test.ts.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byCitations, frontierCandidates, frontierPool, rankFrontier } from '../src/core/fanout.ts';
import type { WorkMeta } from '../src/core/meta.ts';
import type { Work } from '../src/core/openalex.ts';

const meta = (key: string, references: string[], extra: Partial<WorkMeta> = {}): WorkMeta => ({ key, aliases: [], ids: { openalex: key }, references, ...extra });
const rec = (id: string, cited_by_count?: number, publication_year?: number): [string, Work] => [id, { id: `https://openalex.org/${id}`, cited_by_count, publication_year }];

test('frontierCandidates: the library is never its own frontier (keys, aliases, OpenAlex IDs); only Verified works count', () => {
  const metas = [
    meta('W1', ['W2', 'W3', 'W9', 'W9']),
    meta('W4', ['W3', 'W5', 'W1'], { aliases: ['W2'] }),
    meta('W6', ['W5'], { status: 'resolved' }),
  ];
  assert.deepEqual(frontierCandidates(metas), [
    { openalex: 'W3', score: 2, citedBy: ['W1', 'W4'] },
    { openalex: 'W5', score: 1, citedBy: ['W4'] },
    { openalex: 'W9', score: 1, citedBy: ['W1'] },
  ]);
  assert.deepEqual(frontierCandidates(metas, ['W9', 'W1']).map((c) => c.openalex), ['W9']);
});

test('rankFrontier and frontierPool: ties at the cut are broken by citations, then the older work, then W-id', () => {
  const cands = [
    { openalex: 'W10', score: 3, citedBy: [] },
    { openalex: 'W11', score: 1, citedBy: [] },
    { openalex: 'W12', score: 1, citedBy: [] },
    { openalex: 'W13', score: 1, citedBy: [] },
    { openalex: 'W14', score: 0, citedBy: [] },
  ];
  // Top 2: W10, and one of the three that score 1, so all three need records.
  assert.deepEqual(frontierPool(cands, 2).map((c) => c.openalex), ['W10', 'W11', 'W12', 'W13']);
  assert.deepEqual(frontierPool(cands, 9), cands);
  const works = new Map([rec('W11', 5, 2020), rec('W12', 5, 2001), rec('W13', 50, 2024)]);
  assert.deepEqual(rankFrontier(frontierPool(cands, 2), works).map((c) => c.openalex), ['W10', 'W13', 'W12', 'W11']);
  assert.deepEqual(byCitations(['W3', 'W2', 'W1'], new Map([rec('W2', 9)])), ['W2', 'W1', 'W3']);
});
