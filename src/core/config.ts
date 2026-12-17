// Loads pubkb.config.json, pubkb-brain.txt and .env from the PubKB repo root.
//
// The repo root is found from this file's location (src/core/ or dist/core/),
// so `pubkb mcp` works when another repo launches it. PUBKB_HOME overrides it.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

export const CONFIG_FILE = 'pubkb.config.json';
export const BRAIN_FILE = 'pubkb-brain.txt';
export const ENV_FILE = '.env';

export const PUBLIC_ABSTRACT_POLICIES = ['none', 'arxiv-cc0'] as const;
export type PublicAbstractPolicy = (typeof PUBLIC_ABSTRACT_POLICIES)[number];

/** The text-extraction settings pubkb understands, mapped to pdftotext's options. */
export const TEXT_EXTRACTION_ARGS: Record<string, readonly string[]> = {
  'pdftotext -layout': ['-layout'],
  pdftotext: [],
};

export interface Secrets {
  openalexApiKey?: string;
  thebrainApiKey?: string;
  thebrainApiUrl?: string;
}

export interface Config {
  repoRoot: string;
  /** Permanent: every local URL in the brain is built from it. */
  port: number;
  /** Absolute path of the library folder. */
  libraryDir: string;
  libraryDirFrom: 'PUBKB_LIBRARY_DIR' | typeof CONFIG_FILE;
  publicAbstracts: PublicAbstractPolicy;
  textExtraction: string;
  brainId: string;
  brainIdFrom: 'PUBKB_BRAIN_ID' | typeof BRAIN_FILE;
  envFileFound: boolean;
  secrets: Secrets;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function defaultRepoRoot(): string {
  if (process.env.PUBKB_HOME) return path.resolve(process.env.PUBKB_HOME);
  return path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
}

export interface LoadOptions {
  repoRoot?: string;
  /** Defaults to process.env. Values here win over the .env file. */
  processEnv?: Record<string, string | undefined>;
}

export function loadConfig(opts: LoadOptions = {}): Config {
  const repoRoot = opts.repoRoot ?? defaultRepoRoot();
  const processEnv = opts.processEnv ?? process.env;

  const json = readJson(path.join(repoRoot, CONFIG_FILE));
  const port = json.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`${CONFIG_FILE}: "port" must be an integer from 1 to 65535.`);
  }
  const publicAbstracts = json.publicAbstracts ?? 'none';
  if (!PUBLIC_ABSTRACT_POLICIES.includes(publicAbstracts as PublicAbstractPolicy)) {
    throw new ConfigError(
      `${CONFIG_FILE}: "publicAbstracts" must be one of ${PUBLIC_ABSTRACT_POLICIES.map((p) => `"${p}"`).join(', ')}.`,
    );
  }
  const textExtraction = json.textExtraction ?? 'pdftotext -layout';
  if (typeof textExtraction !== 'string' || !(textExtraction in TEXT_EXTRACTION_ARGS)) {
    throw new ConfigError(
      `${CONFIG_FILE}: "textExtraction" must be one of ${Object.keys(TEXT_EXTRACTION_ARGS).map((t) => `"${t}"`).join(', ')}.`,
    );
  }

  const envPath = path.join(repoRoot, ENV_FILE);
  const envFileFound = existsSync(envPath);
  const fileEnv = envFileFound ? parseEnv(readFileSync(envPath, 'utf8')) : {};
  const env = (name: string): string | undefined => {
    const value = (processEnv[name] ?? fileEnv[name])?.trim();
    return value ? value : undefined;
  };

  // PUBKB_BRAIN_ID overrides pubkb-brain.txt: a scratch brain, for trying writes end to end.
  const envBrainId = env('PUBKB_BRAIN_ID');
  let brainId: string;
  if (envBrainId) {
    if (!GUID.test(envBrainId)) throw new ConfigError('PUBKB_BRAIN_ID must be a Brain ID (a GUID).');
    brainId = envBrainId.toLowerCase();
  } else {
    const brainPath = path.join(repoRoot, BRAIN_FILE);
    if (!existsSync(brainPath)) throw new ConfigError(`${BRAIN_FILE} is missing.`);
    brainId = readFileSync(brainPath, 'utf8').trim();
    if (!GUID.test(brainId)) {
      throw new ConfigError(`${BRAIN_FILE} must hold one Brain ID (a GUID), alone on one line.`);
    }
  }

  const envLibraryDir = env('PUBKB_LIBRARY_DIR');
  const configLibraryDir = json.libraryDir;
  if (!envLibraryDir && (typeof configLibraryDir !== 'string' || !configLibraryDir.trim())) {
    throw new ConfigError(`${CONFIG_FILE}: "libraryDir" is missing and PUBKB_LIBRARY_DIR isn't set.`);
  }
  const libraryDir = resolveDir(repoRoot, envLibraryDir ?? (configLibraryDir as string));

  return {
    repoRoot,
    port,
    libraryDir,
    libraryDirFrom: envLibraryDir ? 'PUBKB_LIBRARY_DIR' : CONFIG_FILE,
    publicAbstracts: publicAbstracts as PublicAbstractPolicy,
    textExtraction,
    brainId,
    brainIdFrom: envBrainId ? 'PUBKB_BRAIN_ID' : BRAIN_FILE,
    envFileFound,
    secrets: {
      openalexApiKey: env('OPENALEX_API_KEY'),
      thebrainApiKey: env('THEBRAIN_API_KEY'),
      thebrainApiUrl: env('THEBRAIN_API_URL'),
    },
  };
}

/** The base URL for this library's local links. The only place it's built. */
export function localBaseUrl(config: Pick<Config, 'port'>): string {
  return `http://localhost:${config.port}`;
}

function readJson(file: string): Record<string, unknown> {
  if (!existsSync(file)) throw new ConfigError(`${path.basename(file)} is missing.`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ConfigError(`${path.basename(file)} isn't valid JSON: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConfigError(`${path.basename(file)} must hold a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function resolveDir(repoRoot: string, dir: string): string {
  const expanded = dir === '~' || dir.startsWith('~/') ? path.join(homedir(), dir.slice(1)) : dir;
  return path.resolve(repoRoot, expanded);
}
