// Parsing and normalizing the identifiers pubkb works with: OpenAlex IDs,
// DOIs, arXiv IDs and ORCIDs. Each normalizer returns the canonical form, or
// undefined when the input isn't one.

/** OpenAlex ID prefixes: works, authors, sources, institutions. */
export type OpenAlexPrefix = 'W' | 'A' | 'S' | 'I';

/** `W123`, `w123` or `https://openalex.org/W123` → `W123`. */
export function normalizeOpenAlexId(value: string, prefix: OpenAlexPrefix): string | undefined {
  const m = /^(?:https?:\/\/(?:api\.)?openalex\.org\/(?:[a-z]+\/)?)?([a-z])(\d{1,15})$/i.exec(value.trim());
  if (!m || m[1]!.toUpperCase() !== prefix) return undefined;
  return `${prefix}${m[2]}`;
}

/**
 * A DOI in lower case, without a `doi:` or `https://doi.org/` prefix. DOIs are
 * case-insensitive, so lower case makes one cache key per DOI.
 */
export function normalizeDoi(value: string): string | undefined {
  const bare = value
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '');
  return /^10\.\d{4,9}\/\S+$/.test(bare) ? bare.toLowerCase() : undefined;
}

/** arXiv's own DOIs: 10.48550/arXiv.<id>. */
const ARXIV_DOI = /^10\.48550\/arxiv\.(.+)$/i;
const ARXIV_NEW = /^(\d{4}\.\d{4,5})(?:v\d+)?$/;
const ARXIV_OLD = /^([a-z]+(?:-[a-z]+)*)(\.[a-z]{2})?\/(\d{7})(?:v\d+)?$/i;

/**
 * An arXiv ID without its version: `1706.03762`, or old-style `hep-th/9711200`
 * (archive in lower case, subject class in upper case: `math.AG/0309136`).
 * Accepts `arXiv:` prefixes, abs/pdf URLs and arXiv DOIs.
 */
export function normalizeArxiv(value: string): string | undefined {
  let bare = value
    .trim()
    .replace(/^https?:\/\/(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf)\//i, '')
    .replace(/\.pdf$/i, '')
    .replace(/^arxiv:\s*/i, '');
  const doi = ARXIV_DOI.exec(normalizeDoi(bare) ?? '');
  if (doi) bare = doi[1]!;
  const isNew = ARXIV_NEW.exec(bare);
  // yymm.nnnn until 1412; yymm.nnnnn from 1501.
  if (isNew) return (Number(isNew[1]!.slice(0, 4)) >= 1501) === (isNew[1]!.length === 10) ? isNew[1] : undefined;
  const old = ARXIV_OLD.exec(bare);
  if (old) return `${old[1]!.toLowerCase()}${old[2] ? old[2].toUpperCase() : ''}/${old[3]}`;
  return undefined;
}

/** The DOI arXiv registered for a paper. */
export function arxivDoi(arxivId: string): string {
  return `10.48550/arxiv.${arxivId.toLowerCase()}`;
}

/** An ORCID iD (`0000-0002-1825-0097`) with a valid check digit, from a bare iD or an orcid.org URL. */
export function normalizeOrcid(value: string): string | undefined {
  const bare = value
    .trim()
    .replace(/^https?:\/\/(?:www\.)?orcid\.org\//i, '')
    .replace(/^orcid:\s*/i, '')
    .toUpperCase();
  if (!/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(bare)) return undefined;
  // ISO 7064 MOD 11-2.
  const digits = bare.replace(/-/g, '');
  let total = 0;
  for (const d of digits.slice(0, -1)) total = (total + Number(d)) * 2;
  const check = (12 - (total % 11)) % 11;
  return digits.at(-1) === (check === 10 ? 'X' : String(check)) ? bare : undefined;
}

export type WorkRef = { kind: 'openalex'; id: string } | { kind: 'doi'; doi: string } | { kind: 'arxiv'; id: string };

/**
 * Reads a work reference: an OpenAlex W-id, an arXiv ID (in any form above,
 * including its DOI), or a DOI. Identifiers are tried in the order
 * docs/DATA-MODEL.md gives. Titles aren't references; search for them.
 */
export function parseWorkRef(value: string): WorkRef | undefined {
  const w = normalizeOpenAlexId(value, 'W');
  if (w) return { kind: 'openalex', id: w };
  const doi = normalizeDoi(value);
  if (doi && !ARXIV_DOI.test(doi)) return { kind: 'doi', doi };
  const arxiv = normalizeArxiv(value);
  if (arxiv) return { kind: 'arxiv', id: arxiv };
  return undefined;
}

/** A HAL document ID: a portal prefix (`hal`, `tel`, `inria`, `hal-lirmm`, …) and eight digits. */
const HAL_ID = /^([a-z]+(?:-[a-z]+)*-\d{8})(?:v(\d+))?$/i;
const HAL_HOST = /^https?:\/\/(?:[a-z0-9-]+\.)*(?:hal\.science|archives-ouvertes\.fr)\//i;

/**
 * A HAL ID (`hal-00637048`) and the version it named, if any, from a bare ID (`hal-00637048v1`) or a
 * HAL URL (`https://hal.science/hal-00637048v1`, `…/document`, `hal.archives-ouvertes.fr`, a portal
 * such as `inria.hal.science`). The ID is kept without its version, as arXiv IDs are.
 */
export function parseHal(value: string): { id: string; version?: number } | undefined {
  const v = value.trim();
  const bare = v
    .replace(HAL_HOST, '')
    .replace(/^hal:\s*/i, '')
    .replace(/\/(?:document|file\/.*)$/i, '')
    .replace(/\/$/, '');
  if (bare === v && /^https?:/i.test(v)) return undefined; // a URL, but not HAL's
  const m = HAL_ID.exec(bare);
  if (!m) return undefined;
  return { id: m[1]!.toLowerCase(), ...(m[2] ? { version: Number(m[2]) } : {}) };
}

export function normalizeHal(value: string): string | undefined {
  return parseHal(value)?.id;
}

/** What two records are compared by, to tell another record of one work from a work it cites. */
export interface WorkFacts {
  title?: string;
  authors?: { openalex?: string; name?: string }[];
}

/**
 * True when two records are most likely one work: their normalized titles are identical, and they share
 * an author, by OpenAlex author ID or failing that by surname (IDs can differ between two records of one
 * paper). The rule the version policy uses (DATA-MODEL.md, "Work keys"). pubkb makes no Cites link
 * between such a pair: OpenAlex sometimes lists one record of a paper among another's references.
 */
export function likelySameWork(a: WorkFacts, b: WorkFacts): boolean {
  const ta = a.title ? normalizeTitle(a.title) : '';
  if (!ta || !b.title || ta !== normalizeTitle(b.title)) return false;
  const ids = new Set((a.authors ?? []).map((x) => x.openalex).filter(Boolean));
  if ((b.authors ?? []).some((x) => x.openalex && ids.has(x.openalex))) return true;
  const surname = (x: { name?: string }) => normalizeTitle(x.name ?? '').split(' ').at(-1) ?? '';
  const surnames = new Set((a.authors ?? []).map(surname).filter(Boolean));
  return (b.authors ?? []).some((x) => {
    const s = surname(x);
    return s !== '' && surnames.has(s);
  });
}

/**
 * A title reduced for comparison: no accents, case or punctuation, single
 * spaces. Two versions of a paper match only when these are equal.
 */
export function normalizeTitle(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/<[^>]+>/g, ' ') // OpenAlex titles can carry <i>, <sub> and the like
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}
