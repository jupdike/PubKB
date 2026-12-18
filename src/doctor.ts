// `pubkb doctor`: checks that everything pubkb depends on is in place.
//
// Phase 0 covers the setup: Node, the config files, the library folders,
// pdftotext, the port (and whether pubkb serve holds it), OpenAlex and TheBrain.
// Phase 4 adds the brain: its types, and whether every work in the library has
// its thought. Later phases add missing files, orphan thoughts and broken aliases.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type Config, ConfigError, loadConfig, type LoadOptions, localBaseUrl } from './core/config.ts';
import { type FetchFn, HttpError, isUnreachable, unreachableReason } from './core/http.ts';
import { graphvizVersion } from './core/chart.ts';
import { ensureLibraryDirs } from './core/library.ts';
import { listMetaKeys, readMeta } from './core/meta.ts';
import { getRateLimit } from './core/openalex.ts';
import { extractText, popplerVersion } from './core/pdftotext.ts';
import { makePdf } from './core/synthetic-pdf.ts';
import { type BrainReport, brainReport, LINK_TYPES, TYPES } from './core/brain.ts';
import { TheBrainClient } from './core/thebrain.ts';

export type Status = 'ok' | 'warn' | 'fail';

export interface Check {
  name: string;
  status: Status;
  detail: string;
}

export interface DoctorDeps {
  fetch?: FetchFn;
  nodeVersion?: string;
  load?: LoadOptions;
}

export const MIN_NODE = [22, 18] as const;

export async function runDoctor(deps: DoctorDeps = {}): Promise<Check[]> {
  const fetchFn = deps.fetch ?? fetch;
  const checks: Check[] = [checkNode(deps.nodeVersion ?? process.versions.node)];

  let config: Config | undefined;
  try {
    config = loadConfig(deps.load);
    checks.push(ok('Config', describeConfig(config)));
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    checks.push(fail('Config', err.message));
  }

  if (!config) {
    // Without a config only pdftotext can still be checked.
    checks.push(...(await checkPdftotext(undefined)));
    return checks;
  }

  checks.push(
    config.envFileFound ? ok('.env', 'found') : warn('.env', 'not found; copy .env.example to .env and fill in your keys'),
  );
  const results = await Promise.all([
    checkLibrary(config),
    checkPdftotext(config),
    checkGraphviz(),
    checkPort(config, fetchFn),
    checkOpenAlex(config, fetchFn),
    checkTheBrain(config, fetchFn),
  ]);
  checks.push(...results.flat());
  if (checks.some((c) => c.name === 'TheBrain' && c.status === 'ok')) {
    const { thebrainApiUrl: url, thebrainApiKey: key } = config.secrets;
    checks.push(...(await checkBrainAgreement(config, new TheBrainClient(url!, key!, fetchFn))));
  }
  return checks;
}

/** The brain's types, and whether every work in the library has its thought. */
export async function checkBrainAgreement(config: Config, client: TheBrainClient): Promise<Check[]> {
  let r: BrainReport;
  try {
    r = await brainReport(client, config.brainId, config.libraryDir);
  } catch (err) {
    return [warn('Brain', `couldn't compare the library with the brain: ${(err as Error).message}`)];
  }
  const checks: Check[] = [];
  if (r.missingTypes.length === TYPES.length) checks.push(warn('Brain types', 'none yet; run pubkb init'));
  else if (r.missingTypes.length) checks.push(warn('Brain types', `missing ${r.missingTypes.join(', ')}; run pubkb init`));
  else if (r.duplicateTypes.length) {
    const d = r.duplicateTypes.map((x) => `${x.ids.length} named ${x.name}${x.used ? ` (pubkb uses ${x.used})` : ''}`);
    checks.push(warn('Brain types', `${d.join('; ')}. Delete the extra ones in TheBrain.`));
  } else checks.push(ok('Brain types', TYPES.join(', ')));

  const lt = r.missingLinkTypes;
  if (!lt) checks.push(warn('Link types', "the brain's plan has no link types, so pubkb's links are untyped"));
  else if (lt.length === LINK_TYPES.length) checks.push(warn('Link types', 'none yet; run pubkb init'));
  else if (lt.length) checks.push(warn('Link types', `missing ${lt.join(', ')}; run pubkb init`));
  else checks.push(ok('Link types', `${LINK_TYPES.join(', ')}. pubkb links --check counts links still untyped`));

  const problems = [
    r.notSynced.length && `${r.notSynced.length} not in the brain yet (${r.notSynced.slice(0, 5).join(', ')}${r.notSynced.length > 5 ? ', …' : ''}); run pubkb sync`,
    r.gone.length && `${r.gone.length} whose thought is gone (${r.gone.slice(0, 5).map((g) => g.key).join(', ')}); pubkb sync finds or recreates it`,
  ].filter(Boolean);
  const of = `${r.works} work${r.works === 1 ? '' : 's'}`;
  checks.push(problems.length ? warn('Brain sync', `${of}: ${problems.join('; ')}`) : ok('Brain sync', r.works ? `${of}, each with its thought` : 'the library has no works yet'));
  return checks;
}

export function checkNode(version: string): Check {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  const [needMajor, needMinor] = MIN_NODE;
  const good = major > needMajor || (major === needMajor && minor >= needMinor);
  return good ? ok('Node', `v${version}`) : fail('Node', `v${version}; pubkb needs Node ${needMajor}.${needMinor} or later`);
}

function describeConfig(c: Config): string {
  return `port ${c.port}, brain ${c.brainId}${c.brainIdFrom === 'PUBKB_BRAIN_ID' ? ' (from PUBKB_BRAIN_ID)' : ''}, publicAbstracts ${c.publicAbstracts}, text ${c.textExtraction}`;
}

export async function checkLibrary(config: Config): Promise<Check[]> {
  const where = `${config.libraryDir} (from ${config.libraryDirFrom})`;
  const result = await ensureLibraryDirs(config.libraryDir);
  if (!result.rootExists) {
    return [fail('Library', `${where} doesn't exist. Create it, or fix the path. (pubkb won't create the library root, in case a drive isn't mounted.)`)];
  }
  if (!result.writable) return [fail('Library', `${where} isn't writable`)];
  const created = result.created.length ? `; created ${result.created.join(', ')}` : '';
  return [ok('Library', `${where}${created}`), ...(await checkSurnames(config.libraryDir))];
}

/** Authors with no surname yet (DATA-MODEL.md, "Surnames"): `pubkb surnames` fills them in. */
export async function checkSurnames(libraryDir: string): Promise<Check[]> {
  let total = 0;
  let missing = 0;
  let guessed = 0;
  const works = new Set<string>();
  for (const key of await listMetaKeys(libraryDir)) {
    for (const a of (await readMeta(libraryDir, key)).authors ?? []) {
      total++;
      if (a.surnameFrom === 'guess') guessed++;
      if (!a.surname) {
        missing++;
        works.add(key);
      }
    }
  }
  if (!total) return [];
  if (missing) return [warn('Surnames', `${missing} of ${total} authors (in ${works.size} works) have none. Run pubkb surnames`)];
  return [ok('Surnames', `every author has one: ${total - guessed} from ORCID, ${guessed} guessed from the name`)];
}

/** Graphviz draws the citation chart (pubkb chart, /chart/citations.svg); nothing else needs it. */
export async function checkGraphviz(): Promise<Check[]> {
  const version = await graphvizVersion();
  return version
    ? [ok('Graphviz', `${version} (for the citation chart)`)]
    : [warn('Graphviz', 'not found; only the citation chart needs it. Install it: `brew install graphviz` (macOS) or `sudo apt install graphviz`')];
}

export async function checkPdftotext(config: Config | undefined): Promise<Check[]> {
  const version = await popplerVersion();
  if (!version) {
    return [fail('pdftotext', 'not found. Install Poppler: `brew install poppler` (macOS) or `sudo apt install poppler-utils`')];
  }
  const checks = [ok('pdftotext', `Poppler ${version}`)];
  if (!config) return checks;

  // Extract a synthetic PDF with the configured settings.
  const expected = 'PubKB doctor extraction check';
  const dir = await mkdtemp(path.join(tmpdir(), 'pubkb-doctor-'));
  try {
    const pdf = path.join(dir, 'check.pdf');
    await writeFile(pdf, makePdf({ pages: [[expected, 'Abstract', 'Second line (with parentheses)']] }));
    const text = await extractText(config.textExtraction, pdf);
    checks.push(
      text.includes(expected)
        ? ok('Extraction', `${config.textExtraction} reads a test PDF`)
        : fail('Extraction', `${config.textExtraction} ran but the test PDF's text didn't come back`),
    );
  } catch (err) {
    checks.push(fail('Extraction', `${config.textExtraction} failed: ${(err as Error).message}`));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return checks;
}

/**
 * Checks the configured port: free, or taken by pubkb serve (fine), or taken by
 * something else (a warning).
 */
export async function checkPort(config: Pick<Config, 'port'>, fetchFn: FetchFn = fetch): Promise<Check[]> {
  const inUse = await new Promise<boolean>((resolve) => {
    const socket = connect({ host: 'localhost', port: config.port });
    socket.setTimeout(1_000);
    socket.once('connect', () => (socket.destroy(), resolve(true)));
    socket.once('timeout', () => (socket.destroy(), resolve(false)));
    socket.once('error', () => resolve(false));
  });
  if (!inUse) return [ok('Port', `${config.port} is free`)];
  const isPubkb = await fetchFn(`${localBaseUrl(config)}/health`, { signal: AbortSignal.timeout(1_000) })
    .then((res) => (res.ok ? res.json() : null))
    .then((body: unknown) => (body as { service?: string } | null)?.service === 'pubkb')
    .catch(() => false);
  // Never suggest a different port: it is part of every local URL in the brain.
  return [
    isPubkb
      ? ok('Port', `${config.port}: pubkb serve is running`)
      : warn('Port', `${config.port} is in use by something other than pubkb serve. Stop whatever is using it.`),
  ];
}

export async function checkOpenAlex(config: Config, fetchFn: FetchFn): Promise<Check[]> {
  const key = config.secrets.openalexApiKey;
  if (!key) return [fail('OpenAlex', 'OPENALEX_API_KEY is not set (free key: https://openalex.org/settings/api)')];
  try {
    const limit = await getRateLimit(key, fetchFn);
    return [
      ok(
        'OpenAlex',
        `key works; $${limit.daily_remaining_usd} of $${limit.daily_budget_usd} left today, resets ${limit.resets_at}`,
      ),
    ];
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) return [fail('OpenAlex', 'OPENALEX_API_KEY was refused (invalid key)')];
    if (err instanceof HttpError && err.status === 403) {
      return [fail('OpenAlex', 'OPENALEX_API_KEY is not activated yet; click the link in the email from OpenAlex')];
    }
    if (isUnreachable(err)) return [fail('OpenAlex', `can't reach api.openalex.org (${unreachableReason(err)})`)];
    return [fail('OpenAlex', (err as Error).message)];
  }
}

export async function checkTheBrain(config: Config, fetchFn: FetchFn): Promise<Check[]> {
  const { thebrainApiKey: key, thebrainApiUrl: url } = config.secrets;
  if (!url) return [fail('TheBrain', 'THEBRAIN_API_URL is not set')];
  if (!key) return [fail('TheBrain', 'THEBRAIN_API_KEY is not set (TheBrain → Settings → User → Local API Key)')];

  let client: TheBrainClient;
  try {
    client = new TheBrainClient(url, key, fetchFn);
  } catch {
    return [fail('TheBrain', `THEBRAIN_API_URL isn't a valid URL: ${url}`)];
  }
  try {
    const brain = await client.getBrain(config.brainId);
    return [ok('TheBrain', `local API at ${client.baseUrl} opened "${brain.name}"`)];
  } catch (err) {
    if (isUnreachable(err)) {
      return [
        fail('TheBrain', `can't reach ${client.baseUrl} (${unreachableReason(err)}). Is TheBrain running with the local API turned on?`),
      ];
    }
    if (err instanceof HttpError && err.status === 404) {
      return [fail('TheBrain', `${client.baseUrl} has no version 2 API. Update TheBrain, and check that THEBRAIN_API_URL ends in /api/.`)];
    }
    if (!(err instanceof HttpError) || err.status !== 401) return [fail('TheBrain', (err as Error).message)];
  }

  // A 401 means either a wrong key or a brain the key can't open. Listing brains tells them apart.
  try {
    const brains = await client.listBrains();
    return [
      fail(
        'TheBrain',
        `the key works, but brain ${config.brainId} isn't among the ${brains.length} brains it can open. Check ${config.brainIdFrom}.`,
      ),
    ];
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) return [fail('TheBrain', 'THEBRAIN_API_KEY was refused')];
    return [fail('TheBrain', (err as Error).message)];
  }
}

const ok = (name: string, detail: string): Check => ({ name, status: 'ok', detail });
const warn = (name: string, detail: string): Check => ({ name, status: 'warn', detail });
const fail = (name: string, detail: string): Check => ({ name, status: 'fail', detail });

export function formatChecks(checks: Check[]): string {
  const mark: Record<Status, string> = { ok: '✓', warn: '!', fail: '✗' };
  const width = Math.max(...checks.map((c) => c.name.length));
  const lines = checks.map((c) => `  ${mark[c.status]} ${c.name.padEnd(width)}  ${c.detail}`);
  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  const summary =
    fails + warns === 0
      ? 'Everything checks out.'
      : [fails && `${fails} problem${fails > 1 ? 's' : ''}`, warns && `${warns} warning${warns > 1 ? 's' : ''}`]
          .filter(Boolean)
          .join(', ') + '.';
  return `${lines.join('\n')}\n\n${summary}`;
}
