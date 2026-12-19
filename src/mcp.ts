// `pubkb mcp`: the MCP server over stdio (docs/MCP.md). Stdout carries the
// protocol and nothing else; logs go to stderr.
//
// Built on the SDK's low-level Server with plain JSON Schemas: the high-level
// McpServer wants zod schemas, and zod would be a second dependency.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { ArxivClient } from './core/arxiv.ts';
import { OrcidClient } from './core/surnames.ts';
import { BrainError } from './core/brain.ts';
import { type Config, loadConfig } from './core/config.ts';
import { isUnreachable } from './core/http.ts';
import { ensureLibraryDirs, libraryPaths } from './core/library.ts';
import { CANDIDATES_DEFAULT, CANDIDATES_MAX, TOP_WORKS_DEFAULT, TOP_WORKS_MAX } from './core/author-candidates.ts';
import { MAX_PER_PAGE, OpenAlexKeyMissingError, openAlexClient } from './core/openalex.ts';
import { TheBrainClient } from './core/thebrain.ts';
import { TRANSCRIBED } from './core/meta.ts';
import { WorkRefError } from './core/works.ts';
import {
  brainMessage,
  EXPAND_DEFAULT,
  EXPAND_MAX,
  FRONTIER_DEFAULT,
  FRONTIER_MAX,
  PubkbTools,
  READ_TEXT_DEFAULT,
  READ_TEXT_MAX,
  type ToolContext,
  ToolError,
} from './tools.ts';

const WORK = { type: 'string', description: 'A work reference: work key (W… or PKB-…), OpenAlex W-id, DOI, arXiv:<id>, HAL ID (hal-…), or a TheBrain thought ID.' };
const STATUS = { type: 'string', enum: ['verified', 'resolved', 'unresolved'] };
const ONLY = { type: 'array', items: { type: 'string' }, description: 'OpenAlex W-ids: expand only these (from a preview).' };
const AUTHORS = {
  type: 'array',
  items: { type: 'string' },
  description: "With new: the work's authors, in order, from the human: OpenAlex author IDs (A…) or ORCIDs, never names.",
};
const WRITE = { type: 'boolean', description: 'Make the stubs and links. Without it (the default), a preview: nothing is written.' };

type Schema = { type: 'object'; properties: Record<string, Record<string, unknown>>; required?: string[] };
interface ToolDef {
  name: string;
  description: string;
  inputSchema: Schema;
  readOnly: boolean;
  run: (tools: PubkbTools, args: Record<string, unknown>) => Promise<object>;
}

export const TOOLS: ToolDef[] = [
  {
    name: 'pubkb_find',
    description:
      'Find works. An identifier (key, W-id, DOI, arXiv ID, thought ID) is looked up exactly in the library, then the brain. ' +
      "Anything else is a title: it matches the library's titles, then TheBrain's search finds stubs (which lags new thoughts by up to 15 s). No OpenAlex calls.",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'An identifier or (part of) a title.' },
        status: STATUS,
        year: { type: 'integer' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 20.' },
      },
      required: ['query'],
    },
    readOnly: true,
    run: (t, a) => t.find(a as Parameters<PubkbTools['find']>[0]),
  },
  {
    name: 'pubkb_get',
    description:
      "A work's meta file (library works), status, tags, link counts in the brain, local and public URLs, and pdfPath. " +
      "garbled (with a note) when the human marked the PDF's text layer garbled: then read its pages from pdfPath, not its text.",
    inputSchema: { type: 'object', properties: { work: WORK }, required: ['work'] },
    readOnly: true,
    run: (t, a) => t.get(a as { work: string }),
  },
  {
    name: 'pubkb_read_abstract',
    description: "The abstract as Markdown, with its source: arXiv's, or clipped from the PDF. For a stub with an arXiv ID, arXiv's.",
    inputSchema: { type: 'object', properties: { work: WORK }, required: ['work'] },
    readOnly: true,
    run: (t, a) => t.readAbstract(a as { work: string }),
  },
  {
    name: 'pubkb_read_text',
    description:
      'A chunk of the extracted text (pdftotext -layout; pages are separated by form feeds), with nextOffset for the next chunk and pdfPath. ' +
      "When the math must be read accurately, read the PDF's pages from pdfPath instead. garbled (with a note) when the human marked " +
      'the text layer garbled: the text is still returned, but read and quote the pages from pdfPath instead.',
    inputSchema: {
      type: 'object',
      properties: {
        work: WORK,
        offset: { type: 'integer', minimum: 0, description: 'In characters. Default 0.' },
        limit: { type: 'integer', minimum: 1, maximum: READ_TEXT_MAX, description: `In characters. Default ${READ_TEXT_DEFAULT}.` },
      },
      required: ['work'],
    },
    readOnly: true,
    run: (t, a) => t.readText(a as { work: string }),
  },
  {
    name: 'pubkb_references',
    description:
      "The works this one cites, each with its status: verified (in the library), resolved or unresolved (a stub in the brain), or absent. " +
      'Titles of works the library lacks come from the OpenAlex cache, or one filter call per 100 ($0.0001).',
    inputSchema: { type: 'object', properties: { work: WORK, status: { type: 'string', enum: ['verified', 'resolved', 'unresolved', 'absent'] } }, required: ['work'] },
    readOnly: true,
    run: (t, a) => t.references(a as { work: string }),
  },
  {
    name: 'pubkb_cited_by',
    description:
      'Works citing this one. scope "brain": its Publication children in the brain (free). scope "openalex": one OpenAlex filter call ' +
      `($0.0001, cached), most cited first, at most ${MAX_PER_PAGE}; count is OpenAlex's total.`,
    inputSchema: {
      type: 'object',
      properties: { work: WORK, scope: { type: 'string', enum: ['brain', 'openalex'] }, limit: { type: 'integer', minimum: 1, maximum: MAX_PER_PAGE } },
      required: ['work', 'scope', 'limit'],
    },
    readOnly: true,
    run: (t, a) => t.citedBy(a as Parameters<PubkbTools['citedBy']>[0]),
  },
  {
    name: 'pubkb_chart',
    description:
      "The library's citation chart: every work a dot on a ring of years (oldest at the top, clockwise), sized by how many library works cite it, " +
      'with an arrow from each citing work to each work it cites. Thick arrows are the skeleton (citations no longer path implies); in the SVG ' +
      'the others show, dashed, while the pointer is on a dot. Draws it again if the library changed, and attaches the URL of its page in ' +
      'pubkb serve (/chart, interactive; the bare SVG is /chart/citations.svg) to the Publication type thought, once (attach: false to skip). ' +
      'Returns the URLs, the SVG file and what the chart shows. ' +
      'Needs Graphviz. No OpenAlex calls.',
    inputSchema: {
      type: 'object',
      properties: {
        attach: { type: 'boolean', description: 'Attach the URL to the Publication type thought (default true). Adding it again changes nothing.' },
        refresh: { type: 'boolean', description: 'Draw it again even if the library has not changed.' },
      },
    },
    readOnly: false,
    run: (t, a) => t.chart(a as { attach?: boolean; refresh?: boolean }),
  },
  {
    name: 'pubkb_frontier',
    description:
      'What to read next: works cited by the library\'s Verified works that the library doesn\'t have, ranked by how many of them cite each ' +
      '(ties: OpenAlex citation count, then the older work). Counts every such work, stub or not, and writes nothing. Each has its status ' +
      '(resolved or unresolved stub, or absent) and open-access locations. `near` keeps only the works that one cites. ' +
      'Records come from the OpenAlex cache, or one filter call per 100 ($0.0001).',
    inputSchema: { type: 'object', properties: { n: { type: 'integer', minimum: 1, maximum: FRONTIER_MAX, description: `How many (default ${FRONTIER_DEFAULT}).` }, near: WORK } },
    readOnly: true,
    run: (t, a) => t.frontier(a as { n?: number; near?: string }),
  },
  {
    name: 'pubkb_author_candidates',
    description:
      "OpenAlex's candidates for a person, for the human to choose from: the author of a work that OpenAlex lists without an author ID " +
      '(give work, and position when it has several), or anyone by name. CANDIDATES ONLY: it never decides who the person is and writes nothing. ' +
      'Each candidate has its OpenAlex author ID, name, ORCID, works count, last known institutions, top works, the work\'s co-authors it has ' +
      'written with, the Person thoughts already carrying its author ID or ORCID, and the library works listing it. Never pick one yourself: ' +
      'a name never identifies a person. Costs one author search ($0.001), and $0.0001 per candidate for top works plus $0.0001 for shared ' +
      'co-authors, all cached.',
    inputSchema: {
      type: 'object',
      properties: {
        work: { ...WORK, description: `${WORK.description} Its unidentified author is the one looked for; its identified authors are the co-authors checked.` },
        position: { type: 'integer', minimum: 1, description: "With work: which author (1 = first). Default: the work's one author without an OpenAlex ID." },
        name: { type: 'string', description: 'The name to search for. Default: the name the work prints for that author.' },
        limit: { type: 'integer', minimum: 1, maximum: CANDIDATES_MAX, description: `Candidates (default ${CANDIDATES_DEFAULT}).` },
        topWorks: { type: 'integer', minimum: 0, maximum: TOP_WORKS_MAX, description: `Most cited works per candidate (default ${TOP_WORKS_DEFAULT}; 0 skips them and their cost).` },
      },
    },
    readOnly: true,
    run: (t, a) => t.authorCandidates(a as Parameters<PubkbTools['authorCandidates']>[0]),
  },
  {
    name: 'pubkb_ingest',
    description:
      'Identify and file a PDF (or every PDF in a folder; default: the inbox), then write it to the brain. One result per file: added, replaced, ' +
      'upgraded (a stub became Verified), exists, review (the human must choose; see its note) or error. A relative path is taken from the library folder. ' +
      '`id` names the work (W-id, DOI or arXiv ID) for one PDF that went to review. `reprintOf` (the human\'s word only) says the one PDF ' +
      'reprints that work (an anthology chapter, say): it is filed under the original\'s key, with the Reprint tag. ' +
      '`new: true` (the human\'s word only, never your guess) files the one PDF as a work OpenAlex doesn\'t have (a tech report, a thesis) ' +
      'under a new PKB- key, with `year` (required, from the human), `title` (default: the PDF\'s), `hal` (a HAL ID or URL), `version` and ' +
      '`authors` (the human\'s, in order: OpenAlex author IDs or ORCIDs, never names).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        id: { type: 'string' },
        reprintOf: { type: 'string' },
        new: { type: 'boolean', description: "The human's word only: a work OpenAlex doesn't have, filed under a new PKB- key." },
        year: { type: 'integer', description: 'With new: the year, from the human.' },
        title: { type: 'string', description: "With new: the title (default: the PDF's Title field, or page 1's title)." },
        hal: { type: 'string', description: 'With new: a HAL ID (hal-00637048) or HAL URL.' },
        version: { type: 'string', enum: ['techreport', 'preprint', 'published'], description: 'With new: which version the PDF is.' },
        authors: AUTHORS,
      },
    },
    readOnly: false,
    run: (t, a) => t.ingest(a as Parameters<PubkbTools['ingest']>[0]),
  },
  {
    name: 'pubkb_mark_reprint',
    description:
      'Re-file a work already in the library as a reprint of another (the human\'s word only): its files move to the original\'s key, its old key ' +
      'becomes an alias (old local URLs redirect), and its thought gets the Reprint tag. Refuses if the library already has a PDF of the original.',
    inputSchema: {
      type: 'object',
      properties: { work: WORK, original: { type: 'string', description: 'The work it reprints: W-id, DOI or arXiv ID.' } },
      required: ['work', 'original'],
    },
    readOnly: false,
    run: (t, a) => t.markReprint(a as { work: string; original: string }),
  },
  {
    name: 'pubkb_set_abstract',
    description:
      "Set the abstract of a work in the library (one ingest left without one, or with a poor clipping). Without text: arXiv's abstract " +
      'when the work has an arXiv ID (it replaces one clipped from the PDF), else the clipper runs again on the PDF. With text: an ' +
      "abstract you clipped from the work's extracted text (pubkb_read_text), copied word for word: it is written only if it is in the " +
      "PDF's text (case, spacing, punctuation and line-break hyphens aside), filed as source pdf, clippedBy hand, never public. Never " +
      'replaces arXiv\'s abstract; replaces an earlier clipping only with replace. Result added, replaced or unchanged. ' +
      'Only when the human has marked the text layer garbled (pubkb_get or pubkb_read_text say garbled), or the PDF has no text ' +
      "layer (pubkb_read_text says status unavailable, or its first pages have none of the words of the title nor of your " +
      "transcription, which counts as none): text with transcribed, pages if you transcribed it from the PDF's page " +
      'images (pdfPath), as printed, or human if the human gave it to you. It is filed as transcribed, not clipped. A garbled layer ' +
      'gets a weak check (most of its words must be on the first pages; wordsFound); with no text layer nothing can check it, and ' +
      'the result says unchecked (with wordsFound 0 for a layer that counts as none). Never paraphrase or fill gaps.',
    inputSchema: {
      type: 'object',
      properties: {
        work: WORK,
        text: { type: 'string', description: 'The abstract, copied from the extracted text. Separate paragraphs with a blank line.' },
        replace: { type: 'boolean', description: 'With text: replace an abstract already clipped from the PDF.' },
        transcribed: {
          type: 'string',
          enum: [...TRANSCRIBED],
          description:
            "With text, only for a garbled text layer or a PDF with none: pages (you read it from the PDF's pages) or human (the human gave it).",
        },
      },
      required: ['work'],
    },
    readOnly: false,
    run: (t, a) => t.setAbstract(a as Parameters<PubkbTools['setAbstract']>[0]),
  },
  {
    name: 'pubkb_mark_garbled',
    description:
      "Mark a work's PDF text layer garbled (a scan with a poor OCR layer, say), or with clear, take the mark off. ONLY ON THE HUMAN'S " +
      'WORD: never on your own judgment of the text, however bad it looks; ask the human first. Recorded in the meta file with who and ' +
      'when (and the note); the brain is unchanged. Afterwards pubkb_get and pubkb_read_text report it, the clipper leaves the text ' +
      'alone, and pubkb_set_abstract takes an abstract transcribed from the pages. Result marked, cleared or unchanged.',
    inputSchema: {
      type: 'object',
      properties: {
        work: WORK,
        note: { type: 'string', description: "The human's reason, in brief (\"a scan; the OCR layer misreads the math\")." },
        clear: { type: 'boolean', description: 'Take the mark off (on the human\'s word too).' },
      },
      required: ['work'],
    },
    readOnly: false,
    run: (t, a) => t.markGarbled(a as Parameters<PubkbTools['markGarbled']>[0]),
  },
  {
    name: 'pubkb_add_authors',
    description:
      "Add authors to a PKB- work (the human's word only; OpenAlex works get theirs from OpenAlex), after the ones it has, each by OpenAlex " +
      'author ID or ORCID (looked up in OpenAlex, free), never by name. Writes the meta file, then Person thoughts linked to the work (Authored). ' +
      'A person it already lists is skipped (result unchanged when all are); nothing is removed or reordered.',
    inputSchema: {
      type: 'object',
      properties: { work: WORK, authors: { ...AUTHORS, minItems: 1, description: 'The authors to add, in order: OpenAlex author IDs (A…) or ORCIDs.' } },
      required: ['work', 'authors'],
    },
    readOnly: false,
    run: (t, a) => t.addAuthors(a as { work: string; authors: string[] }),
  },
  {
    name: 'pubkb_add',
    description:
      'Add a work without a PDF as a Resolved stub in the brain, and list where open-access copies are (pubkb never downloads). ' +
      'A DOI, arXiv ID or W-id is looked up in OpenAlex (free). A title returns candidates ($0.001 search) and creates nothing. ' +
      'A work already in the library or the brain is reported, not changed.',
    inputSchema: { type: 'object', properties: { identifier: { type: 'string', description: 'DOI, arXiv ID, W-id, or a title.' } }, required: ['identifier'] },
    readOnly: false,
    run: (t, a) => t.add(a as { identifier: string }),
  },
  {
    name: 'pubkb_expand_references',
    description:
      'The works this one cites, as Resolved stubs linked as its parents (Cites). A PREVIEW unless write is true: it lists each reference ' +
      '(in-library, exists, would-create, over-limit, missing) and writes nothing. Every stub is a paper the human may have to go and find, ' +
      `so preview first and pass only: [W-ids] to make just the ones wanted. limit (default ${EXPAND_DEFAULT}) is how many works outside the library it covers, ` +
      `most cited first, existing stubs included, so repeating a call makes nothing new. Records: the OpenAlex cache, or $0.0001 per 100.`,
    inputSchema: {
      type: 'object',
      properties: { work: WORK, limit: { type: 'integer', minimum: 1, maximum: EXPAND_MAX }, only: ONLY, write: WRITE },
      required: ['work'],
    },
    readOnly: false,
    run: (t, a) => t.expandReferences(a as Parameters<PubkbTools['expandReferences']>[0]),
  },
  {
    name: 'pubkb_expand_cited_by',
    description:
      'The most cited works citing this one (one OpenAlex filter call, $0.0001, cached), as Resolved stubs linked as its children (Cites). ' +
      'A PREVIEW unless write is true. limit (required) is how many citing works to fetch and at most how many stubs to make; ' +
      'only: [W-ids] makes just those. count is OpenAlex\'s total.',
    inputSchema: {
      type: 'object',
      properties: { work: WORK, limit: { type: 'integer', minimum: 1, maximum: EXPAND_MAX }, only: ONLY, write: WRITE },
      required: ['work', 'limit'],
    },
    readOnly: false,
    run: (t, a) => t.expandCitedBy(a as Parameters<PubkbTools['expandCitedBy']>[0]),
  },
  {
    name: 'pubkb_link_same_work',
    description:
      'A "Same work" jump link (of the link type Same work) between two Publication thoughts (two versions that really are separate works). ' +
      'Never changes an existing link, except to give an untyped jump between them its type. A pair already linked by Cites is refused, unless ' +
      'replaceCites is true (only on the human\'s word that the two are one work): then that Cites link becomes the Same work jump, in place (result replaced).',
    inputSchema: {
      type: 'object',
      properties: {
        a: WORK,
        b: WORK,
        replaceCites: { type: 'boolean', description: "The human's word only: turn a Cites link between the two into the Same work jump." },
      },
      required: ['a', 'b'],
    },
    readOnly: false,
    run: (t, a) => t.linkSameWork(a as { a: string; b: string; replaceCites?: boolean }),
  },
  {
    name: 'pubkb_verify_person',
    description:
      'Record a confirmed ORCID on a Person thought and tag it Verified. Refuses, changing nothing, if the thought has a different ORCID, ' +
      "another thought has this one, or OpenAlex lists a different ORCID for the person's author ID.",
    inputSchema: {
      type: 'object',
      properties: {
        person: { type: 'string', description: "The Person's thought ID or OpenAlex author ID (A…). Not a name." },
        orcid: { type: 'string', description: 'ORCID iD, bare or as an orcid.org URL.' },
      },
      required: ['person', 'orcid'],
    },
    readOnly: false,
    run: (t, a) => t.verifyPerson(a as { person: string; orcid: string }),
  },
  {
    name: 'pubkb_merge_persons',
    description:
      "Merge Person thoughts that are one person (OpenAlex split them into several author records). Only on the human's word: never because " +
      'two names match. Run it twice. First, while the others exist: it checks they share at most one ORCID (and that OpenAlex lists no other), ' +
      "attaches every ORCID and author ID to the survivor, writes them in its note block, links it to the others' works, and returns " +
      'pending-delete with the thoughts for the human to delete in TheBrain (pubkb deletes none) and what it left on them. After the human ' +
      'deletes them, run it again: merged, then unchanged. ids claims author IDs no Person has yet. Refuses, changing nothing, on any ORCID conflict.',
    inputSchema: {
      type: 'object',
      properties: {
        keep: { type: 'string', description: "The Person that survives: its thought ID or ORCID. Not a name." },
        others: { type: 'array', items: { type: 'string' }, description: 'The Persons to merge into it, by thought ID. Not names.' },
        ids: { type: 'array', items: { type: 'string' }, description: 'OpenAlex author IDs (A…) with no Person yet, to attach to it now.' },
      },
      required: ['keep'],
    },
    readOnly: false,
    run: (t, a) => t.mergePersons(a as { keep: string; others?: string[]; ids?: string[] }),
  },
];

/** Checks arguments against a tool's schema (types, enums, ranges, required, no extras). Returns the problems. */
export function checkArgs(schema: Schema, args: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const name of schema.required ?? []) if (args[name] === undefined) problems.push(`${name} is required`);
  for (const [name, value] of Object.entries(args)) {
    const p = schema.properties[name];
    if (!p) {
      problems.push(`unknown argument ${name}`);
      continue;
    }
    if (value === undefined || value === null) continue;
    if (p.type === 'string' && typeof value !== 'string') problems.push(`${name} must be a string`);
    if (p.type === 'integer' && !Number.isInteger(value)) problems.push(`${name} must be an integer`);
    if (p.type === 'boolean' && typeof value !== 'boolean') problems.push(`${name} must be true or false`);
    if (p.type === 'array' && (!Array.isArray(value) || value.some((x) => typeof x !== 'string'))) problems.push(`${name} must be a list of strings`);
    if (Array.isArray(p.enum) && !p.enum.includes(value)) problems.push(`${name} must be one of ${p.enum.join(', ')}`);
    if (typeof value === 'number' && typeof p.minimum === 'number' && value < p.minimum) problems.push(`${name} must be at least ${p.minimum}`);
    if (typeof value === 'number' && typeof p.maximum === 'number' && value > p.maximum) problems.push(`${name} must be at most ${p.maximum}`);
  }
  return problems;
}

export function createServer(ctx: ToolContext, log: (line: string) => void = () => {}): Server {
  const tools = new PubkbTools(ctx);
  const server = new Server(
    { name: 'pubkb', version: '0.6.0' },
    {
      capabilities: { tools: {} },
      instructions:
        "PubKB: a TheBrain brain of publications plus a local PDF library. Every tool takes a work reference (key, W-id, DOI, arXiv ID or thought ID) and returns JSON. " +
        'Never download PDFs; report open-access locations to the human. Results report OpenAlex costs.',
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map(
      (t): Tool => ({
        name: t.name,
        description: t.description,
        inputSchema: { ...t.inputSchema, additionalProperties: false } as Tool['inputSchema'],
        annotations: { readOnlyHint: t.readOnly, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      }),
    ),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req): Promise<CallToolResult> => {
    const def = TOOLS.find((t) => t.name === req.params.name);
    if (!def) return failure(`Unknown tool: ${req.params.name}`);
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const problems = checkArgs(def.inputSchema, args);
    if (problems.length) return failure(`${def.name}: ${problems.join('; ')}.`);
    try {
      const result = await def.run(tools, args);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      if (err instanceof ToolError || err instanceof WorkRefError || err instanceof BrainError || err instanceof OpenAlexKeyMissingError) {
        return failure(err.message);
      }
      if (isUnreachable(err)) return failure(brainMessage(err));
      log(`${def.name} failed: ${(err as Error).stack ?? err}`);
      return failure(`${def.name} failed: ${(err as Error).message}`);
    }
  });
  return server;
}

function failure(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

/** The tools' context from this repo's config: the library, the API clients and the brain. */
export async function contextFromConfig(config: Config): Promise<ToolContext> {
  const dirs = await ensureLibraryDirs(config.libraryDir);
  if (!dirs.rootExists) throw new Error(`The library folder ${config.libraryDir} doesn't exist. Run pubkb doctor.`);
  const paths = libraryPaths(config.libraryDir);
  const { thebrainApiUrl: url, thebrainApiKey: key } = config.secrets;
  return {
    config,
    openalex: openAlexClient(config, paths.openalexCache),
    arxiv: new ArxivClient({ cacheDir: paths.arxivCache }),
    orcid: new OrcidClient({ cacheDir: paths.orcidCache }),
    thebrain: url && key ? new TheBrainClient(url, key) : 'THEBRAIN_API_URL and THEBRAIN_API_KEY must be set in .env',
  };
}

/** `pubkb mcp`: serves until stdin closes. */
export async function runMcp(): Promise<void> {
  const log = (line: string) => process.stderr.write(`pubkb mcp: ${line}\n`);
  const config = loadConfig();
  const server = createServer(await contextFromConfig(config), log);
  const transport = new StdioServerTransport();
  const closed = new Promise<void>((resolve) => {
    transport.onclose = resolve;
    process.stdin.once('end', resolve);
  });
  await server.connect(transport);
  log(`serving the library at ${config.libraryDir} over stdio`);
  await closed;
  await server.close();
}
