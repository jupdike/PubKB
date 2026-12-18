#!/usr/bin/env node
// The `pubkb` command. Every subcommand shares src/core/.

import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ArxivClient } from './core/arxiv.ts';
import { librarySurnames, type LibrarySurnamesResult, OrcidClient } from './core/surnames.ts';
import { setAbstract, type SetAbstractResult } from './core/abstract.ts';
import { markGarbled, type MarkGarbledResult } from './core/garbled.ts';
import { type AddAuthorsResult, addAuthors } from './core/authors.ts';
import { type AuthorCandidatesResult, authorCandidates } from './core/author-candidates.ts';
import { BrainWriter, type MergePersonsResult, type SyncResult } from './core/brain.ts';
import { CHART_PAGE_PATH, type ChartFormat, type CitationChart, citationChart, renderChart } from './core/chart.ts';
import { type Config, ConfigError, loadConfig, localBaseUrl } from './core/config.ts';
import { isUnreachable, unreachableReason } from './core/http.ts';
import { type BrainOutcome, ingest, type IngestResult, type NewWork } from './core/ingest.ts';
import { ensureLibraryDirs, libraryPaths } from './core/library.ts';
import { listMetaKeys, type PdfVersion, readMeta, TRANSCRIBED, type Transcribed } from './core/meta.ts';
import { fileAsReprint, type ReprintResult } from './core/reprint.ts';
import { type OpenAlexClient, openAlexClient } from './core/openalex.ts';
import { TheBrainClient } from './core/thebrain.ts';
import { localWorkUrls } from './core/urls.ts';
import { formatChecks, runDoctor } from './doctor.ts';
import { PortInUseError, serveBanner, startServer } from './serve.ts';
import { install, restart, ServiceError, status, uninstall } from './service.ts';

const USAGE = `Usage: pubkb <command>

Commands:
  doctor [--json]   Check Node, config, library folders, pdftotext, the port,
                    OpenAlex and TheBrain.
  serve [--quiet]   Serve the library at the local URLs the brain links to.
  init [--json]     Create the thought types, tags and link types in the brain.
  ingest [path] [--id <ref>] [--reprint-of <ref>] [--no-brain] [--json]
                    Identify and file a PDF, or every PDF in a folder
                    (default: the inbox), then write it to the brain.
                    --id names the work (W-id, DOI or arXiv ID) for a PDF
                    that went to ingest/review/. --reprint-of says the PDF
                    reprints that work: it's filed under the original's key.
  ingest <pdf> --new --year <yyyy> [--title <t>] [--hal <id>]
                [--version techreport|preprint|published]
                [--author <A-id|ORCID>]... [--no-brain] [--json]
                    The human's word that OpenAlex doesn't have the work (a
                    tech report, a thesis): it's filed under a new PKB- key,
                    with the year, title, HAL ID, version and authors given
                    here. Each --author (in order) is an OpenAlex author ID
                    or an ORCID, looked up in OpenAlex; never a name.
  authors <work> --author <A-id|ORCID>... [--no-brain] [--json]
                    The human's word: add authors to a PKB- work (its key or
                    HAL ID), after the ones it has, and link their Person
                    thoughts to it. Never removes or reorders an author.
  merge-persons <keep> [<other>...] [--ids <A-id>...] [--json]
                    The human's word that Person thoughts are one person:
                    <keep> (thought ID or ORCID) survives, each <other>
                    (thought ID) is for the human to delete in TheBrain.
                    Run it, delete the thoughts it names, run it again.
                    --ids attaches author IDs that have no Person yet.
                    Never a name; refuses on any ORCID conflict.
  author-candidates [<work>] [--position <n>] [--name <name>] [--limit <n>]
                    [--top-works <n>] [--json]
                    Read-only: OpenAlex's candidates for a person, for the
                    human to choose from: the author of the work OpenAlex
                    lists without an author ID (--position when there are
                    several), or anyone by --name. It never decides who the
                    person is and writes nothing.
  abstract <work> [--text <t> | --file <path|->] [--replace]
                [--transcribed pages|human] [--no-brain] [--json]
                    Set a work's abstract. Alone: arXiv's, when the work has
                    an arXiv ID (it replaces one clipped from the PDF), else
                    clipped from the PDF again. With --text or --file (- for
                    stdin): an abstract clipped by hand from the work's text,
                    written only if the PDF's text has it word for word.
                    --replace: replace an earlier clipping (never arXiv's).
                    --transcribed, only for a text layer marked garbled or a
                    PDF with none (text unavailable): the abstract was
                    transcribed from the page images (pages) or is the
                    human's (human). For a garbled layer it needn't be in the
                    text, only mostly made of its words; with no text layer
                    it can't be checked, and is filed as unchecked.
  garbled <work> [--note <why>] [--clear] [--json]
                    The human's word that the PDF's text layer is garbled (a
                    scan with a poor OCR layer): recorded in the meta file
                    with who and when. Agents then read the page images, and
                    abstract --transcribed is allowed. --clear: take it off.
  reprint <work> --of <ref> [--no-brain] [--json]
                    Re-file a work already in the library as a reprint of
                    another: its files move to the original's key, and its
                    old key becomes an alias.
  surnames [--no-brain] [--json]
                    Give every author in the library a surname: ORCID's
                    family name ("Peyton Jones") when the author has an ORCID
                    whose record shows one, else a guess from the name,
                    marked as a guess. Then write each surname into the
                    Person thought's block, and rename the thought to sort
                    by it: "(Simon) Peyton Jones". A name the human chose
                    is left alone. Safe to repeat.
  chart [--out <file.svg|.pdf|.png>] [--refresh] [--json]
                    Draw the citation chart: the library's works on a ring of
                    years, with their citations. Alone: draws it again if the
                    library changed, into data/chart/citations.svg, which
                    pubkb serve shows at /chart (a page with hover). --out: also
                    write it there, as SVG (with hover), PDF or PNG.
                    Needs Graphviz.
  sync [key...] [--json]
                    Write works from the library to the brain (default:
                    all of them). Safe to repeat: unchanged works write nothing.
  links [--check] [--json]
                    Give every untyped link between pubkb's thoughts its link
                    type (Cites, Authored, …), judged by the types of its two
                    thoughts. Links with a type keep it. --check: count them,
                    change nothing.
  mcp               The MCP server, over stdio (see docs/MCP.md).
  service <action>  macOS: run pubkb serve at login (launchd user agent).
    install [--node <path>] [--print]   write the plist and load it
                                        (--print: show the plist, change nothing)
    uninstall                           unload it and remove the plist
    restart                             restart it (after npm run build)
    status                              show the agent and the port`;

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
    case 'ingest':
      return ingestCommand(args);
    case 'reprint':
      return reprintCommand(args);
    case 'authors':
      return authorsCommand(args);
    case 'author-candidates':
      return authorCandidatesCommand(args);
    case 'merge-persons':
      return mergePersonsCommand(args);
    case 'abstract':
      return abstractCommand(args);
    case 'garbled':
      return garbledCommand(args);
    case 'init':
      return initCommand(args);
    case 'sync':
      return syncCommand(args);
    case 'surnames':
      return surnamesCommand(args);
    case 'chart':
      return chartCommand(args);
    case 'links':
      return linksCommand(args);
    case 'mcp': {
      // Stdout belongs to the protocol from here on.
      const { runMcp } = await import('./mcp.ts');
      await runMcp();
      return 0;
    }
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

async function ingestCommand(args: string[]): Promise<number> {
  let target: string | undefined;
  let id: string | undefined;
  let reprintOf: string | undefined;
  let asJson = false;
  let toBrain = true;
  let isNew = false;
  const newWork: Partial<Record<'year' | 'title' | 'hal' | 'version', string>> = {};
  const authors: string[] = [];
  const VALUE_FLAGS: Record<string, string> = {
    '--id': 'a W-id, DOI or arXiv ID',
    '--reprint-of': 'a W-id, DOI or arXiv ID',
    '--year': 'a year',
    '--title': 'a title',
    '--hal': 'a HAL ID or URL',
    '--version': 'techreport, preprint or published',
    '--author': 'an OpenAlex author ID (A…) or an ORCID',
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json') asJson = true;
    else if (a === '--no-brain') toBrain = false;
    else if (a === '--new') isNew = true;
    else if (a in VALUE_FLAGS) {
      const value = args[++i];
      if (!value) {
        console.error(`${a} needs ${VALUE_FLAGS[a]}.`);
        return 2;
      }
      if (a === '--id') id = value;
      else if (a === '--reprint-of') reprintOf = value;
      else if (a === '--author') authors.push(value);
      else newWork[a.slice(2) as keyof typeof newWork] = value;
    } else if (a.startsWith('--')) {
      console.error(`Unknown option: ${a}\n\n${USAGE}`);
      return 2;
    } else if (target === undefined) target = a;
    else {
      console.error('Give one file or folder.');
      return 2;
    }
  }
  const extras = [...Object.keys(newWork), ...(authors.length ? ['author'] : [])];
  if (!isNew && extras.length) {
    console.error(`${extras.map((k) => `--${k}`).join(', ')} only go with --new.${authors.length ? ' To add authors to a work already filed: pubkb authors.' : ''}`);
    return 2;
  }
  if (isNew && !target) {
    console.error('--new files one PDF: give its path.');
    return 2;
  }
  const newSpec: NewWork | undefined = isNew
    ? {
        year: Number(newWork.year),
        ...(newWork.title ? { title: newWork.title } : {}),
        ...(newWork.hal ? { hal: newWork.hal } : {}),
        ...(newWork.version ? { version: newWork.version as PdfVersion } : {}),
        ...(authors.length ? { authors } : {}),
      }
    : undefined;

  const config = loadConfig();
  const dirs = await ensureLibraryDirs(config.libraryDir);
  if (!dirs.rootExists) {
    console.error(`The library folder ${config.libraryDir} doesn't exist. Run pubkb doctor.`);
    return 1;
  }
  const paths = libraryPaths(config.libraryDir);
  const openalex = openAlexClient(config, paths.openalexCache);
  const arxiv = new ArxivClient({ cacheDir: paths.arxivCache });
  const orcid = new OrcidClient({ cacheDir: paths.orcidCache });
  const writer = toBrain ? brainWriter(config, openalex) : undefined;
  if (typeof writer === 'string') console.error(`The brain won't be written: ${writer}. Run pubkb sync once it's fixed.`);
  let results: IngestResult[];
  try {
    results = await ingest(target, { ...config, openalex, arxiv, orcid, brain: typeof writer === 'string' ? undefined : writer }, { id, reprintOf, ...(newSpec ? { newWork: newSpec } : {}) });
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }

  if (asJson) {
    console.log(JSON.stringify({ results, usage: { openalex: openalex.usage, arxiv: arxiv.usage } }, null, 2));
  } else {
    if (results.length === 0) console.log(`No PDFs in ${target ?? 'the inbox'}.`);
    for (const r of results) console.log(formatResult(r, config));
    const spent = openalex.usage.spentUsd ? `, $${openalex.usage.spentUsd.toFixed(4)}` : '';
    console.log(
      `\nOpenAlex: ${openalex.usage.apiCalls} calls${spent}, ${openalex.usage.cacheHits} from cache. ` +
        `arXiv: ${arxiv.usage.apiCalls} calls, ${arxiv.usage.cacheHits} from cache.`,
    );
  }
  return results.some((r) => r.result === 'error' || (r.result !== 'review' && r.brain && 'error' in r.brain)) ? 1 : 0;
}

async function reprintCommand(args: string[]): Promise<number> {
  let work: string | undefined;
  let of: string | undefined;
  let asJson = false;
  let toBrain = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json') asJson = true;
    else if (a === '--no-brain') toBrain = false;
    else if (a === '--of') of = args[++i];
    else if (a.startsWith('--')) {
      console.error(`Unknown option: ${a}\n\n${USAGE}`);
      return 2;
    } else if (work === undefined) work = a;
    else {
      console.error('Name one work.');
      return 2;
    }
  }
  if (!work || !of) {
    console.error(`Name the work and, with --of, the original it reprints.\n\n${USAGE}`);
    return 2;
  }

  const config = loadConfig();
  const paths = libraryPaths(config.libraryDir);
  const openalex = openAlexClient(config, paths.openalexCache);
  const arxiv = new ArxivClient({ cacheDir: paths.arxivCache });
  const orcid = new OrcidClient({ cacheDir: paths.orcidCache });
  const writer = toBrain ? brainWriter(config, openalex) : undefined;
  if (typeof writer === 'string') console.error(`The brain won't be written: ${writer}. Run pubkb sync once it's fixed.`);
  let r: ReprintResult;
  try {
    r = await fileAsReprint({ ...config, openalex, arxiv, orcid, brain: typeof writer === 'string' ? undefined : writer }, work, of);
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
  if (asJson) console.log(JSON.stringify({ ...r, usage: { openalex: openalex.usage } }, null, 2));
  else {
    const lines =
      r.result === 'refiled'
        ? [
            `refiled  ${r.from} → ${r.key}${r.title ? `  "${r.title}"` : ''}`,
            `version: reprint (${r.versionFrom})`,
            `year: ${r.year ?? 'unknown'} · aliases: ${r.aliases.join(', ')}`,
            ...(r.brain ? formatBrain(r.brain) : []),
            localWorkUrls(config, r.key).page,
          ]
        : [`unchanged ${r.key} is already filed as this reprint`, ...(r.brain ? formatBrain(r.brain) : [])];
    console.log(lines.map((l, i) => (i ? `         ${l}` : l)).join('\n'));
  }
  return r.brain && 'error' in r.brain ? 1 : 0;
}

async function authorsCommand(args: string[]): Promise<number> {
  let work: string | undefined;
  const authors: string[] = [];
  let asJson = false;
  let toBrain = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json') asJson = true;
    else if (a === '--no-brain') toBrain = false;
    else if (a === '--author') {
      const value = args[++i];
      if (!value) {
        console.error('--author needs an OpenAlex author ID (A…) or an ORCID.');
        return 2;
      }
      authors.push(value);
    } else if (a.startsWith('--')) {
      console.error(`Unknown option: ${a}\n\n${USAGE}`);
      return 2;
    } else if (work === undefined) work = a;
    else {
      console.error('Name one work.');
      return 2;
    }
  }
  if (!work || !authors.length) {
    console.error(`Name the work and, with --author, each author to add.\n\n${USAGE}`);
    return 2;
  }

  const config = loadConfig();
  const paths = libraryPaths(config.libraryDir);
  const openalex = openAlexClient(config, paths.openalexCache);
  const arxiv = new ArxivClient({ cacheDir: paths.arxivCache });
  const orcid = new OrcidClient({ cacheDir: paths.orcidCache });
  const writer = toBrain ? brainWriter(config, openalex) : undefined;
  if (typeof writer === 'string') console.error(`The brain won't be written: ${writer}. Run pubkb sync once it's fixed.`);
  let r: AddAuthorsResult;
  try {
    r = await addAuthors({ ...config, openalex, arxiv, orcid, brain: typeof writer === 'string' ? undefined : writer }, work, authors);
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
  if (asJson) console.log(JSON.stringify({ ...r, usage: { openalex: openalex.usage } }, null, 2));
  else {
    const who = (list: typeof r.authors) => list.map((a) => `${a.position}. ${a.name || a.openalex} (${[a.openalex, a.orcid].filter(Boolean).join(', ')})`);
    const lines = [
      r.result === 'added' ? `added    ${r.added.length} author${r.added.length === 1 ? '' : 's'} to ${r.key}${r.title ? `  "${r.title}"` : ''}` : `unchanged ${r.key} already lists every person named`,
      ...who(r.authors),
      ...(r.brain ? formatBrain(r.brain) : []),
    ];
    console.log(lines.map((l, i) => (i ? `         ${l}` : l)).join('\n'));
  }
  return r.brain && 'error' in r.brain ? 1 : 0;
}

async function mergePersonsCommand(args: string[]): Promise<number> {
  const people: string[] = [];
  const ids: string[] = [];
  let asJson = false;
  let inIds = false;
  for (const a of args) {
    if (a === '--json') asJson = true;
    else if (a === '--ids') inIds = true;
    else if (a.startsWith('--')) {
      console.error(`Unknown option: ${a}\n\n${USAGE}`);
      return 2;
    } else if (inIds) ids.push(...a.split(',').filter(Boolean));
    else people.push(a);
  }
  const [keep, ...others] = people;
  if (!keep) {
    console.error(`Name the Person to keep (thought ID or ORCID), then the others (thought IDs).\n\n${USAGE}`);
    return 2;
  }
  const config = loadConfig();
  const openalex = openAlexClient(config, libraryPaths(config.libraryDir).openalexCache);
  const writer = brainWriter(config, openalex);
  if (typeof writer === 'string') {
    console.error(writer);
    return 1;
  }
  let r: MergePersonsResult;
  try {
    r = await writer.mergePersons(keep, others, ids);
  } catch (err) {
    console.error(brainError(err));
    return 1;
  }
  if (asJson) {
    console.log(JSON.stringify({ ...r, usage: { openalex: openalex.usage, thebrain: writer.client.usage } }, null, 2));
    return r.result === 'refused' ? 1 : 0;
  }
  const lines = [`${r.result.padEnd(15)}${r.name ?? '?'} (${r.thoughtId})`];
  if (r.reason) lines.push(`  ${r.reason}`);
  if (r.result !== 'refused') lines.push(`  orcid: ${r.orcid ?? 'none'} · openalex: ${r.openalex.join(', ') || 'none'}`);
  if (r.changes.length) lines.push(`  changed: ${r.changes.join(', ')}`);
  for (const t of r.toDelete ?? []) {
    lines.push(`  delete in TheBrain: ${t.name ?? '?'} (${t.thoughtId}), ${t.orcid ? `ORCID ${t.orcid}` : 'no ORCID'}, ${t.openalex.join(', ') || 'no author ID'}`);
    for (const w of t.works) lines.push(`    authored: ${w.name ?? w.thoughtId}`);
  }
  for (const l of r.leftOnOthers ?? []) {
    lines.push(`  left on ${l.name ?? '?'} (${l.thoughtId}), to move by hand:`);
    for (const x of l.links) lines.push(`    ${x.as} ${x.name ?? x.thoughtId}${x.type ? ` (${x.type})` : ''}`);
    if (l.tags.length) lines.push(`    tags: ${l.tags.join(', ')}`);
    if (l.note) lines.push(`    note: ${l.note.length > 200 ? `${l.note.slice(0, 200)}…` : l.note}`);
  }
  for (const w of r.warnings) lines.push(`  warning: ${w}`);
  if (r.note) lines.push('', r.note);
  console.log(lines.join('\n'));
  return r.result === 'refused' ? 1 : 0;
}

async function authorCandidatesCommand(args: string[]): Promise<number> {
  let work: string | undefined;
  let name: string | undefined;
  let asJson = false;
  const numbers: Partial<Record<'position' | 'limit' | 'topWorks', number>> = {};
  const NUMBER_FLAGS: Record<string, 'position' | 'limit' | 'topWorks'> = { '--position': 'position', '--limit': 'limit', '--top-works': 'topWorks' };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json') asJson = true;
    else if (a === '--name') {
      name = args[++i];
      if (!name) {
        console.error('--name needs a name.');
        return 2;
      }
    } else if (a in NUMBER_FLAGS) {
      const value = Number(args[++i]);
      if (!Number.isInteger(value)) {
        console.error(`${a} needs a whole number.`);
        return 2;
      }
      numbers[NUMBER_FLAGS[a]!] = value;
    } else if (a.startsWith('--')) {
      console.error(`Unknown option: ${a}\n\n${USAGE}`);
      return 2;
    } else if (work === undefined) work = a;
    else {
      console.error('Name one work.');
      return 2;
    }
  }
  if (!work && !name) {
    console.error(`Name a work, or give --name.\n\n${USAGE}`);
    return 2;
  }

  const config = loadConfig();
  const paths = libraryPaths(config.libraryDir);
  const openalex = openAlexClient(config, paths.openalexCache);
  const { thebrainApiUrl: url, thebrainApiKey: key } = config.secrets;
  const brain = url && key ? { client: new TheBrainClient(url, key), brainId: config.brainId } : undefined;
  let r: AuthorCandidatesResult;
  try {
    r = await authorCandidates({ libraryDir: config.libraryDir, openalex, brain }, { work, name, ...numbers });
  } catch (err) {
    console.error(isUnreachable(err) ? brainError(err) : (err as Error).message);
    return 1;
  }
  if (!brain && !r.brainError) r.brainError = "Person thoughts weren't checked: THEBRAIN_API_URL and THEBRAIN_API_KEY must be set in .env";
  if (asJson) console.log(JSON.stringify({ ...r, usage: { openalex: openalex.usage } }, null, 2));
  else {
    console.log(formatCandidates(r));
    const spent = openalex.usage.spentUsd ? `, $${openalex.usage.spentUsd.toFixed(4)}` : '';
    console.log(`\nOpenAlex: ${openalex.usage.apiCalls} calls${spent}, ${openalex.usage.cacheHits} from cache.`);
  }
  return 0;
}

function formatCandidates(r: AuthorCandidatesResult): string {
  const lines: string[] = [];
  if (r.work) {
    lines.push(`${r.work.key ?? r.work.openalex ?? r.work.thoughtId ?? ''}  "${r.work.title ?? ''}"${r.work.year ? ` (${r.work.year})` : ''}`);
    for (const a of r.work.authors) {
      const who = [a.openalex, a.orcid].filter(Boolean).join(', ') || 'no OpenAlex author ID';
      lines.push(`  ${a.position === r.searched.position ? '→' : ' '} ${a.position}. ${a.rawName ?? a.name} (${who})`);
    }
  }
  lines.push(`Searched OpenAlex for "${r.searched.name}": ${r.candidates.length} of ${r.count} shown.`, '');
  for (const [i, c] of r.candidates.entries()) {
    lines.push(`${i + 1}. ${c.openalex}  ${c.name}${c.orcid ? `  ORCID ${c.orcid}` : ''}`);
    if (c.alternativeNames?.length) lines.push(`   also: ${c.alternativeNames.join('; ')}`);
    lines.push(`   ${c.worksCount ?? '?'} works${c.citedByCount !== undefined ? `, cited ${c.citedByCount} times` : ''}`);
    if (c.institutions.length) lines.push(`   last known: ${c.institutions.map((x) => `${x.name ?? x.openalex}${x.country ? ` (${x.country})` : ''}`).join('; ')}`);
    for (const w of c.topWorks ?? []) lines.push(`   top: ${w.openalex} ${w.title}${w.year ? ` (${w.year})` : ''}`);
    if (c.onWork) lines.push(`   already author ${c.onWork} of this work`);
    for (const s of c.sharedCoauthors ?? []) lines.push(`   with ${s.name} (${s.openalex}): ${s.works} joint work${s.works === 1 ? '' : 's'}, e.g. ${s.examples.map((w) => `${w.openalex} ${w.title}`).join('; ')}`);
    if (c.sharedCoauthors && !c.sharedCoauthors.length) lines.push("   no joint works with the work's co-authors");
    if (c.persons) lines.push(c.persons.length ? `   brain: ${c.persons.map((p) => `${p.name ?? '?'} ${p.thoughtId} (by ${p.by.join(' and ')})`).join('; ')}` : '   brain: no Person thought');
    if (c.library.length) lines.push(`   library: ${c.library.join(', ')}`);
  }
  for (const w of r.warnings ?? []) lines.push(`warning: ${w}`);
  if (r.brainError) lines.push(`brain: ${r.brainError}`);
  lines.push('', r.note);
  return lines.join('\n');
}

async function abstractCommand(args: string[]): Promise<number> {
  let work: string | undefined;
  let text: string | undefined;
  let file: string | undefined;
  let replace = false;
  let transcribed: Transcribed | undefined;
  let asJson = false;
  let toBrain = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json') asJson = true;
    else if (a === '--no-brain') toBrain = false;
    else if (a === '--replace') replace = true;
    else if (a === '--transcribed') {
      const value = args[++i];
      if (!TRANSCRIBED.includes(value as Transcribed)) {
        console.error('--transcribed takes pages (from the page images) or human (the human gave it).');
        return 2;
      }
      transcribed = value as Transcribed;
    } else if (a === '--text' || a === '--file') {
      const value = args[++i];
      if (value === undefined) {
        console.error(a === '--text' ? '--text needs the abstract.' : '--file needs a path, or - for stdin.');
        return 2;
      }
      if (a === '--text') text = value;
      else file = value;
    } else if (a.startsWith('--')) {
      console.error(`Unknown option: ${a}\n\n${USAGE}`);
      return 2;
    } else if (work === undefined) work = a;
    else {
      console.error('Name one work.');
      return 2;
    }
  }
  if (!work) {
    console.error(`Name the work.\n\n${USAGE}`);
    return 2;
  }
  if (text !== undefined && file !== undefined) {
    console.error('Give the abstract once: --text or --file.');
    return 2;
  }
  if ((replace || transcribed) && text === undefined && file === undefined) {
    console.error(`${replace ? '--replace' : '--transcribed'} goes with --text or --file.`);
    return 2;
  }
  if (file !== undefined) text = file === '-' ? await readStdin() : await readFile(file, 'utf8');

  const config = loadConfig();
  const paths = libraryPaths(config.libraryDir);
  const openalex = openAlexClient(config, paths.openalexCache);
  const arxiv = new ArxivClient({ cacheDir: paths.arxivCache });
  const orcid = new OrcidClient({ cacheDir: paths.orcidCache });
  const writer = toBrain ? brainWriter(config, openalex) : undefined;
  if (typeof writer === 'string') console.error(`The brain won't be written: ${writer}. Run pubkb sync once it's fixed.`);
  let r: SetAbstractResult;
  try {
    r = await setAbstract({ ...config, openalex, arxiv, orcid, brain: typeof writer === 'string' ? undefined : writer }, work, {
      ...(text !== undefined ? { text } : {}),
      ...(replace ? { replace } : {}),
      ...(transcribed ? { transcribed } : {}),
    });
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
  if (asJson) console.log(JSON.stringify({ ...r, usage: { arxiv: arxiv.usage } }, null, 2));
  else {
    const how = r.transcribed
      ? ` (transcribed: ${r.transcribed}${r.wordsFound !== undefined ? `, ${Math.round(r.wordsFound * 100)}% of its words in the text` : ''}${r.unchecked ? ', unchecked: the PDF has no text layer' : ''})`
      : r.clippedBy
        ? ` (clipped by ${r.clippedBy})`
        : '';
    const from = `${r.source}${how}`;
    const lines = [
      `${r.result.padEnd(8)} ${r.key}${r.title ? `  "${r.title}"` : ''}`,
      `abstract: ${from}${r.previous ? `, replacing ${r.previous}` : ''}`,
      ...r.warnings.map((w) => `warning: ${w}`),
      ...(r.brain ? formatBrain(r.brain) : []),
    ];
    console.log(lines.map((l, i) => (i ? `         ${l}` : l)).join('\n'));
  }
  return r.brain && 'error' in r.brain ? 1 : 0;
}

async function garbledCommand(args: string[]): Promise<number> {
  let work: string | undefined;
  let note: string | undefined;
  let clear = false;
  let asJson = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json') asJson = true;
    else if (a === '--clear') clear = true;
    else if (a === '--note') {
      note = args[++i];
      if (!note) {
        console.error('--note needs the reason.');
        return 2;
      }
    } else if (a.startsWith('--')) {
      console.error(`Unknown option: ${a}\n\n${USAGE}`);
      return 2;
    } else if (work === undefined) work = a;
    else {
      console.error('Name one work.');
      return 2;
    }
  }
  if (!work) {
    console.error(`Name the work.\n\n${USAGE}`);
    return 2;
  }
  const config = loadConfig();
  let r: MarkGarbledResult;
  try {
    r = await markGarbled(config.libraryDir, work, { by: 'human', ...(note ? { note } : {}), ...(clear ? { clear } : {}) });
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
  if (asJson) console.log(JSON.stringify(r, null, 2));
  else {
    const g = r.garbled;
    const state = g ? `text layer marked garbled by the ${g.by}, ${g.at}${g.note ? `: ${g.note}` : ''}` : 'text layer not marked garbled';
    console.log(`${r.result.padEnd(9)} ${r.key}${r.title ? `  "${r.title}"` : ''}\n          ${state}`);
  }
  return 0;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** A writer for the configured brain, or the reason there can't be one. */
function brainWriter(config: Config, openalex?: OpenAlexClient): BrainWriter | string {
  const { thebrainApiUrl: url, thebrainApiKey: key } = config.secrets;
  if (!url || !key) return 'THEBRAIN_API_URL and THEBRAIN_API_KEY must be set in .env';
  return new BrainWriter({ client: new TheBrainClient(url, key), brainId: config.brainId, libraryDir: config.libraryDir, config, openalex });
}

/** An error from the brain, said plainly when TheBrain isn't there at all. */
function brainError(err: unknown): string {
  return isUnreachable(err) ? `can't reach TheBrain (${unreachableReason(err)}). Is it running with the local API on?` : (err as Error).message;
}

async function initCommand(args: string[]): Promise<number> {
  const config = loadConfig();
  const writer = brainWriter(config);
  if (typeof writer === 'string') {
    console.error(writer);
    return 1;
  }
  let result;
  try {
    result = await writer.init();
  } catch (err) {
    console.error(brainError(err));
    return 1;
  }
  if (args.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(result.created.length ? `Created: ${result.created.join(', ')}.` : 'Nothing to create.');
    if (result.existing.length) console.log(`Already there: ${result.existing.join(', ')}.`);
    for (const w of result.warnings ?? []) console.log(`Warning: ${w}.`);
  }
  return 0;
}

async function syncCommand(args: string[]): Promise<number> {
  const asJson = args.includes('--json');
  const unknown = args.find((a) => a.startsWith('--') && a !== '--json');
  if (unknown) {
    console.error(`Unknown option: ${unknown}\n\n${USAGE}`);
    return 2;
  }
  const config = loadConfig();
  const paths = libraryPaths(config.libraryDir);
  const writer = brainWriter(config, openAlexClient(config, paths.openalexCache));
  if (typeof writer === 'string') {
    console.error(writer);
    return 1;
  }
  const named = args.filter((a) => !a.startsWith('--'));
  const keys = named.length ? named : await listMetaKeys(config.libraryDir);
  const results: ({ key: string } & BrainOutcome)[] = [];
  for (const key of keys) {
    try {
      results.push(await writer.syncWork(key));
    } catch (err) {
      results.push({ key, error: brainError(err) });
      if (isUnreachable(err)) break;
    }
  }
  if (asJson) console.log(JSON.stringify({ results, requests: writer.client.usage }, null, 2));
  else {
    if (!keys.length) console.log('The library has no works yet.');
    for (const r of results) {
      const title = 'error' in r ? '' : ` ${JSON.stringify((await readMeta(config.libraryDir, r.key)).title ?? '')}`;
      console.log(`${r.key}${title}\n${formatBrain(r).map((l) => `         ${l}`).join('\n')}`);
    }
    console.log(`\nTheBrain: ${writer.client.usage.reads} reads, ${writer.client.usage.writes} writes.`);
  }
  return results.some((r) => 'error' in r) ? 1 : 0;
}

async function chartCommand(args: string[]): Promise<number> {
  let out: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--out' && args[i + 1]) out = args[++i];
    else if (a !== '--json' && a !== '--refresh') {
      console.error(`Unknown option: ${a}\n\n${USAGE}`);
      return 2;
    }
  }
  const format = out ? (path.extname(out).slice(1).toLowerCase() as ChartFormat) : undefined;
  if (format && !['svg', 'pdf', 'png'].includes(format)) {
    console.error(`--out must end in .svg, .pdf or .png: ${out}`);
    return 2;
  }
  const config = loadConfig();
  let chart: CitationChart;
  try {
    chart = await citationChart(config.libraryDir, { refresh: args.includes('--refresh'), brainId: config.brainId });
    if (out && format) await writeFile(out, format === 'svg' ? chart.svg : (await renderChart(config.libraryDir, format, { brainId: config.brainId })).data);
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
  const url = localBaseUrl(config) + CHART_PAGE_PATH;
  if (args.includes('--json')) console.log(JSON.stringify({ url, file: chart.file, ...(out ? { out } : {}), drawn: chart.drawn, renderedAt: chart.renderedAt, stats: chart.stats }, null, 2));
  else {
    const s = chart.stats;
    console.log(`${s.works} works (${s.isolated} with no citations to or from the others), ${s.citations} citations (${s.skeleton} in the skeleton), ${s.years} years.`);
    for (const n of s.newer) console.log(`  ${n.citing} cites a newer work, ${n.cited} (drawn red)`);
    console.log(`${chart.drawn ? 'Drawn' : 'Already current'}: ${chart.file}${out ? `\nWritten: ${out}` : ''}`);
    console.log(`Served at ${url} while pubkb serve runs.`);
  }
  return 0;
}

async function surnamesCommand(args: string[]): Promise<number> {
  const unknown = args.find((a) => a !== '--json' && a !== '--no-brain');
  if (unknown) {
    console.error(`Unknown option: ${unknown}\n\n${USAGE}`);
    return 2;
  }
  const config = loadConfig();
  const paths = libraryPaths(config.libraryDir);
  const writer = args.includes('--no-brain') ? undefined : brainWriter(config);
  if (typeof writer === 'string') console.error(`Person thoughts won't be written: ${writer}. Run pubkb surnames again once it's fixed.`);
  let r: LibrarySurnamesResult;
  try {
    r = await librarySurnames(config.libraryDir, new OrcidClient({ cacheDir: paths.orcidCache }), typeof writer === 'string' ? undefined : writer);
  } catch (err) {
    console.error(isUnreachable(err) ? `TheBrain can't be reached (${unreachableReason(err)}). The meta files were written; run pubkb surnames again.` : (err as Error).message);
    return 1;
  }
  if (args.includes('--json')) console.log(JSON.stringify(r, null, 2));
  else {
    const a = r.authors;
    console.log(`${r.works} works, ${a.total} authors: ${a.orcid} surnames from ORCID, ${a.guess} guessed from the name${a.none ? `, ${a.none} with none (no name)` : ''}.`);
    console.log(`${r.worksChanged} meta files rewritten; ${r.orcidRequests} ORCID requests (the rest from the cache).`);
    if (r.persons) {
      const p = r.persons;
      console.log(`Person thoughts: ${p.updated} updated, ${p.unchanged} already had it, ${p.none} not in the brain.`);
      console.log(`Renamed to sort by surname: ${p.renamed.length}${p.renamed.length ? ` (${p.renamed.slice(0, 3).map((r) => `${r.from} → ${r.to}`).join('; ')}${p.renamed.length > 3 ? '; …' : ''})` : ''}.`);
      for (const k of p.kept) console.log(`  "${k}" isn't a name the library has for this person (renamed by hand?): left as it is.`);
      for (const x of p.ambiguous) console.log(`  several Person thoughts for ${x}: not written. Merge them first (pubkb merge-persons).`);
    }
    for (const w of r.warnings) console.log(`warning: ${w}`);
  }
  return r.warnings.length ? 1 : 0;
}

async function linksCommand(args: string[]): Promise<number> {
  const unknown = args.find((a) => a !== '--json' && a !== '--check');
  if (unknown) {
    console.error(`Unknown option: ${unknown}\n\n${USAGE}`);
    return 2;
  }
  const config = loadConfig();
  const writer = brainWriter(config);
  if (typeof writer === 'string') {
    console.error(writer);
    return 1;
  }
  const check = args.includes('--check');
  let r;
  try {
    r = await writer.typeLinks({ check });
  } catch (err) {
    console.error(brainError(err));
    return 1;
  }
  if (args.includes('--json')) {
    console.log(JSON.stringify({ ...r, requests: writer.client.usage }, null, 2));
    return 0;
  }
  const counts = new Map<string, number>();
  for (const t of r.typed) counts.set(t.type, (counts.get(t.type) ?? 0) + 1);
  const byType = [...counts].map(([t, n]) => `${n} ${t}`).join(', ');
  console.log(`${r.publications} Publication thoughts.`);
  if (!r.typed.length) console.log('Every link pubkb knows has its type.');
  else console.log(`${check ? 'Would type' : 'Typed'} ${r.typed.length} link${r.typed.length === 1 ? '' : 's'}: ${byType}.`);
  if (r.alreadyTyped) console.log(`Already typed: ${r.alreadyTyped}.`);
  if (r.typedOtherwise.length) {
    console.log(`Left with the type you gave them: ${r.typedOtherwise.length}`);
    for (const t of r.typedOtherwise.slice(0, 10)) console.log(`  ${t.type}: ${t.parent} → ${t.child}`);
    if (r.typedOtherwise.length > 10) console.log('  …');
  }
  if (r.unclassified) console.log(`Left untyped (not pubkb's kind of link): ${r.unclassified}.`);
  console.log(`\nTheBrain: ${writer.client.usage.reads} reads, ${writer.client.usage.writes} writes.`);
  return 0;
}

/** Lines describing what a sync did. */
function formatBrain(b: BrainOutcome): string[] {
  if ('error' in b) return [`brain: not written: ${b.error}`];
  const s = b as SyncResult;
  const head = s.created ? `brain: created thought ${s.thoughtId}` : s.changes.length ? `brain: updated thought ${s.thoughtId}` : 'brain: up to date';
  const changes = s.changes.filter((c) => c !== 'created the Publication thought');
  return [head, ...(changes.length ? [`  ${changes.join(', ')}`] : []), ...s.warnings.map((w) => `brain warning: ${w}`)];
}

function formatResult(r: IngestResult, config: { port: number }): string {
  const name = path.basename(r.file);
  const pad = (s: string) => s.padEnd(9);
  const more = (lines: (string | false | undefined)[]) => lines.filter(Boolean).map((l) => `${' '.repeat(9)}${l}`);
  switch (r.result) {
    case 'added':
    case 'replaced':
    case 'upgraded':
      return [
        `${pad(r.result)}${r.key}  ${name}`,
        ...more([
          r.title && `"${r.title}"`,
          `version: ${r.version ?? 'unknown'} (${r.versionFrom})`,
          `identified by: ${r.identifiedBy}`,
          `text: ${r.text} · abstract: ${r.abstract ?? 'none'}${r.aliases.length ? ` · aliases: ${r.aliases.join(', ')}` : ''}`,
          r.previous && `replaced the ${r.previous.version ?? 'previous'} PDF, kept as ${r.previous.keptAs}`,
          !r.sourceRemoved && "copied; the original stays where it was (it isn't in the inbox)",
          ...r.warnings.map((w) => `warning: ${w}`),
          ...(r.brain ? formatBrain(r.brain) : []),
          localWorkUrls(config, r.key).page,
        ]),
      ].join('\n');
    case 'exists':
      return [`${pad('exists')}${r.key}  ${name} (same PDF; the library is unchanged)`, ...more(r.brain ? formatBrain(r.brain) : [])].join('\n');
    case 'review':
      return [
        `${pad('review')}${name} → ${r.movedTo}`,
        ...more([
          r.reason,
          ...r.candidates.map((c) => `candidate: ${[c.key, c.title && `"${c.title}"`, c.year].filter(Boolean).join(' ')} (${c.note})`),
          `note: ${r.note}`,
        ]),
      ].join('\n');
    case 'error':
      return `${pad('error')}${name}: ${r.message}`;
  }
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
