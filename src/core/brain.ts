// Writes the library's metadata into the brain: Publication, Person,
// Organization and Venue thoughts, with their tags, links, notes and
// attachments. The schema is in docs/DATA-MODEL.md, "Brain schema".
//
// Every sync is create-or-upgrade and idempotent: a second run on an
// unchanged meta file writes nothing. Thoughts are found by ID (the meta
// file's brain.thoughtId) or by an identifier URL attached to them (OpenAlex,
// DOI, arXiv, ORCID, ROR), never by name. pubkb never renames a thought
// (except a Person still named with a display name pubkb gave it, renamed
// "(Given) Surname" by setPersonSurname to sort by surname),
// never changes a type the human set, never changes a link the human made
// (beyond giving an untyped one that fits the schema its link type),
// and never edits a note below the pubkb block. The only links it removes are
// its own Status and Version tags, to change a status or a version: with tags,
// changing one means taking the old tag off.
//
// Links carry a link type (Cites, Authored, …) and no name of their own. Which
// type a link has follows from the types of its two thoughts (linkTypeFor), so
// pubkb also types the untyped links it finds that fit the schema: those an
// older pubkb made before the API had link types. A link that already has a
// type keeps it. A brain whose plan has no link types gets untyped links.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from './config.ts';
import { workParties } from './ingest.ts';
import { listMetaKeys, readMeta, type WorkMeta, writeMeta } from './meta.ts';
import { type OpenAlexClient, shortId, workFacts } from './openalex.ts';
import { writeJsonAtomic } from './fsutil.ts';
import { HttpError } from './http.ts';
import { likelySameWork, normalizeOpenAlexId, normalizeOrcid, normalizeTitle, type WorkFacts } from './ids.ts';
import { sortableName } from './surnames.ts';
import {
  type Attachment,
  type Link,
  LinkDirection,
  LinkTypesUnavailable,
  Relation,
  type TheBrainClient,
  type Thought,
  type ThoughtGraph,
  ThoughtKind,
} from './thebrain.ts';
import { localWorkUrls, publicWorkUrls } from './urls.ts';

export const TYPES = ['Publication', 'Person', 'Organization', 'Venue'] as const;
export type TypeName = (typeof TYPES)[number];
export const BASE_TAGS = ['Verified', 'Resolved', 'Unresolved', 'Preprint', 'Published', 'Reprint', 'Tech report', 'Journal', 'Conference'] as const;
/** A Publication's Version tags: which version the PDF on disk is. One at a time. */
export const VERSION_TAGS = { preprint: 'Preprint', published: 'Published', reprint: 'Reprint', techreport: 'Tech report' } as const;
/** A Publication's Status tags, lowest first. Status only moves up on its own. */
export const STATUS_TAGS = ['Unresolved', 'Resolved', 'Verified'] as const;
export type StatusTag = (typeof STATUS_TAGS)[number];

/** The link types pubkb gives its links (DATA-MODEL.md, "Links"). */
export const LINK_TYPES = ['Cites', 'Authored', 'Affiliated', 'Published in', 'Same work'] as const;
export type LinkTypeName = (typeof LINK_TYPES)[number];
/**
 * Where each type's arrow points, set when pubkb creates the type (the human may change it after).
 * pubkb makes every parent link with the parent as thought A, so "to child" is A → B.
 */
export const LINK_ARROWS: Record<LinkTypeName, 'to child' | 'to parent' | 'none'> = {
  Cites: 'to parent', // citing → cited
  Authored: 'to child', // Person → Publication
  Affiliated: 'to child', // Organization → Publication
  'Published in': 'to parent', // Publication → Venue
  'Same work': 'none',
};
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_LINK_TYPES = "this brain's plan has no link types, so links are left untyped";

/** Person thoughts are made for at most this many authors of one work, in author order. */
export const MAX_AUTHORS = 50;
/** In the library's data/ folder: the IDs of the types pubkb made in the brain (not tracked by git). */
export const BRAIN_RECORD = 'brain.json';
/** The name of the file attachment that holds an arXiv abstract. */
export const ABSTRACT_FILE = 'abstract.md';

export class BrainError extends Error {
  override name = 'BrainError';
}

export interface InitResult {
  created: string[];
  existing: string[];
  warnings?: string[];
}

export interface SyncResult {
  key: string;
  thoughtId: string;
  created: boolean;
  /** What this sync changed, in order. Empty when the brain was already up to date. */
  changes: string[];
  warnings: string[];
  /** Set when an existing stub moved up to Verified: the status tag that came off. */
  upgradedFrom?: 'Resolved' | 'Unresolved';
}

export interface StubSpec {
  title: string;
  /** `openalex` is the work's key-to-be: the published version's W-id. */
  ids: { openalex: string; doi?: string; arxiv?: string };
  /** Other W-ids of the work (a separate preprint record). */
  aliases?: string[];
  year?: number;
  /** W-ids the work cites: those the library has get a Cites link. */
  references?: string[];
  /** Its authors, to tell another record of the same work (no Cites link) from a work it cites. */
  authors?: WorkFacts['authors'];
}

export interface StubResult {
  thoughtId: string;
  /** False when a thought already carried one of the work's identifiers. */
  created: boolean;
  /** The thought's Status tag. */
  status?: StatusTag;
  changes: string[];
  warnings: string[];
}

export interface SameWorkResult {
  /** `replaced`: a Cites link between the two became the Same work jump (replaceCites, on the human's word). */
  result: 'linked' | 'exists' | 'replaced' | 'refused';
  reason?: string;
  warnings?: string[];
}

export interface LinkCitesResult {
  result: 'linked' | 'exists' | 'refused';
  /** Set when an untyped link already there got the type Cites. */
  typed?: boolean;
  reason?: string;
  warnings?: string[];
}

export interface VerifyPersonResult {
  result: 'verified' | 'exists' | 'refused';
  thoughtId: string;
  orcid: string;
  reason?: string;
  /** The ORCIDs the thought carries, when one differs. */
  orcids?: string[];
  changes: string[];
}

export interface PersonSummary {
  thoughtId: string;
  name?: string;
  /** Its ORCID, or null: how two thoughts with one name are told apart. */
  orcid: string | null;
  openalex: string[];
  /** The Publications it's linked to as author. */
  works: { thoughtId: string; name?: string }[];
}

export interface LeftOnPerson {
  thoughtId: string;
  name?: string;
  /** Links pubkb didn't make (anything but Authored to a Publication), from the other end's side. */
  links: { thoughtId: string; name?: string; as: 'parent' | 'child' | 'jump'; type?: string }[];
  /** Tags other than Verified. */
  tags: string[];
  /** The note's text below the pubkb block. */
  note?: string;
}

export interface MergePersonsResult {
  /**
   * `pending-delete`: the others still exist; the human deletes them in TheBrain, then runs it again.
   * `merged`: this run finished it (or claimed IDs). `unchanged`: nothing was left to do.
   */
  result: 'pending-delete' | 'merged' | 'unchanged' | 'refused';
  /** The survivor. */
  thoughtId: string;
  name?: string;
  reason?: string;
  /** The survivor's identifiers, as its block lists them after this run. */
  orcid?: string;
  openalex: string[];
  /** On a refusal over ORCIDs, the ones the thoughts carry. */
  orcids?: string[];
  /** The ORCID OpenAlex lists for each author ID (null: none). */
  openalexOrcids: Record<string, string | null>;
  changes: string[];
  /** The thoughts for the human to delete in TheBrain. */
  toDelete?: PersonSummary[];
  /** What pubkb didn't move off them: for the human to move by hand. */
  leftOnOthers?: LeftOnPerson[];
  /** Thoughts named as others that aren't in the brain and weren't pending. */
  missing?: string[];
  warnings: string[];
  note?: string;
}

export interface BrainWriterOptions {
  client: TheBrainClient;
  brainId: string;
  libraryDir: string;
  config: Pick<Config, 'port' | 'publicAbstracts'>;
  /** Fills in institutions for meta files written before they were recorded (a cached, free lookup). */
  openalex?: OpenAlexClient;
}

export interface TypeLinksResult {
  /** True when nothing was written: `typed` lists what would have been. */
  check: boolean;
  /** Publication thoughts looked at. */
  publications: number;
  typed: { linkId: string; type: LinkTypeName; parent: string; child: string }[];
  /** Links that already have the type pubkb would give them. */
  alreadyTyped: number;
  /** Links the human gave another type: left as they are. */
  typedOtherwise: { linkId: string; type: string; parent: string; child: string }[];
  /** Ordinary links that fit no link type of the schema (the human's own): left untyped. */
  unclassified: number;
}

interface LibraryEntry {
  key: string;
  thoughtId?: string;
  references: string[];
  title?: string;
  authors?: WorkFacts['authors'];
}

interface EntitySpec {
  type: Exclude<TypeName, 'Publication'>;
  name: string;
  /** Identifier URLs, most trusted first (ORCID before OpenAlex): found by these, and given all of them. */
  urls: { name: string; url: string }[];
  tags: string[];
  block: Record<string, string | undefined>;
}

export class BrainWriter {
  readonly #c: TheBrainClient;
  readonly #b: string;
  readonly #lib: string;
  readonly #config: BrainWriterOptions['config'];
  readonly #openalex?: OpenAlexClient;
  #types?: Record<TypeName, string>;
  #tags?: Map<string, string>;
  /** Link type IDs by name; null when the brain's plan has no link types. */
  #linkTypes?: Record<LinkTypeName, string> | null;
  /** Every link type's name by ID, the human's included. */
  #linkTypeNames = new Map<string, string>();
  #warnedNoLinkTypes = false;
  #library?: Map<string, LibraryEntry>;
  /** Identifier URL → thought ID, for this writer's lifetime: one lookup per person per run. */
  readonly #entityCache = new Map<string, string>();

  constructor(o: BrainWriterOptions) {
    this.#c = o.client;
    this.#b = o.brainId;
    this.#lib = o.libraryDir;
    this.#config = o.config;
    this.#openalex = o.openalex;
  }

  get client(): TheBrainClient {
    return this.#c;
  }

  get brainId(): string {
    return this.#b;
  }

  /** The IDs of the four types, making any the brain doesn't have yet. */
  async typeIds(): Promise<Record<TypeName, string>> {
    await this.#loadTypes();
    return { ...this.#types! };
  }

  /** Creates the thought types and the fixed tags the brain doesn't have yet. Year tags are made as needed. */
  async init(): Promise<InitResult> {
    const result: InitResult = { created: [], existing: [] };
    await this.#loadTypes(result);
    await this.#loadTags();
    for (const name of BASE_TAGS) {
      if (this.#tags!.has(name.toLowerCase())) result.existing.push(`tag ${name}`);
      else {
        await this.#tag(name);
        result.created.push(`tag ${name}`);
      }
    }
    await this.#loadLinkTypes(result);
    if (this.#linkTypes === null) result.warnings = [NO_LINK_TYPES];
    // The types hang under the home thought, so the brain opens onto them (and through them, every
    // thought pubkb makes). Only here, and only a type with no link to home: if the human moves a type
    // elsewhere, sync never moves it back.
    const home = (await this.#c.getBrain(this.#b)).homeThoughtId;
    const near = neighbours(await this.#c.getGraph(this.#b, home));
    for (const name of TYPES) {
      const id = this.#types![name];
      if (near.has(id)) result.existing.push(`type ${name} under the home thought`);
      else {
        await this.#c.createLink(this.#b, { thoughtIdA: home, thoughtIdB: id, relation: Relation.Child });
        result.created.push(`type ${name} under the home thought`);
      }
    }
    return result;
  }

  /** Brings the brain up to date with one work's meta file. */
  async syncWork(key: string): Promise<SyncResult> {
    await this.#loadTypes();
    await this.#loadTags();
    const meta = await readMeta(this.#lib, key);
    const changes: string[] = [];
    const warnings: string[] = [];
    await this.#loadLinkTypes();
    this.#warnNoLinkTypes(warnings);

    if (await this.#backfill(meta)) {
      await writeMeta(this.#lib, meta);
      changes.push('meta: recorded institution names');
    }

    // Find the Publication thought: by the ID in the meta file, then by an identifier URL.
    let id = meta.brain?.thoughtId;
    if (id && !(await this.#c.getThought(this.#b, id))) {
      warnings.push(`thought ${id} from the meta file isn't in the brain any more`);
      id = undefined;
    }
    const pub = publicWorkUrls(meta.ids);
    const reprintDoi = publicWorkUrls({ doi: meta.reprint?.doi }).doi;
    const local = localWorkUrls(this.#config, meta.key);
    // A PKB- work may have no public identifier at all: its local PDF URL, unique to its key, finds it.
    const pkbPdf = meta.key.startsWith('PKB-') ? local.pdf : undefined;
    const identity = [
      ...[meta.key, ...(meta.aliases ?? [])].map((k) => `https://openalex.org/${k}`).filter((u) => /\/W\d+$/.test(u)),
      pub.doi,
      pub.arxiv,
      pub.hal,
      reprintDoi,
      pkbPdf,
    ].filter((u): u is string => Boolean(u));
    if (!id) {
      const found = await this.#findOne(identity);
      if (found.ambiguous) {
        throw new BrainError(`several thoughts carry ${found.url}: ${found.ids.join(', ')}. Merge them in TheBrain, then sync again.`);
      }
      id = found.id;
    }
    let created = false;
    if (!id) {
      id = await this.#c.createThought(this.#b, { name: meta.title || meta.key, kind: ThoughtKind.Normal, typeId: this.#types!.Publication });
      created = true;
      changes.push('created the Publication thought');
      // An identity URL first, so a crash before the meta write still leaves the thought findable.
      const first = [
        { name: 'OpenAlex', url: pub.openalex },
        { name: 'DOI', url: pub.doi },
        { name: 'arXiv', url: pub.arxiv },
        { name: 'HAL', url: pub.hal },
        { name: 'PDF (local)', url: pkbPdf },
      ].find((u) => u.url);
      if (first) await this.#c.addUrl(this.#b, id, first.url!, first.name);
    }
    if (meta.brain?.thoughtId !== id) {
      meta.brain = { ...meta.brain, thoughtId: id };
      await writeMeta(this.#lib, meta);
    }
    const lib = await this.#libraryIndex();
    for (const k of [meta.key, ...(meta.aliases ?? [])]) {
      const e = lib.get(k);
      if (e) e.thoughtId = id;
    }

    const graph = await this.#c.getGraph(this.#b, id);
    const near = neighbours(graph);
    const typeOf = typesInGraph(graph, this.#types!.Publication);
    const tagIds = new Set((graph.tags ?? []).map((t) => t.id));
    const tagged = async (name: string) => {
      const tagId = await this.#tag(name);
      if (tagIds.has(tagId)) return;
      await this.#c.createLink(this.#b, { thoughtIdA: id!, thoughtIdB: tagId, relation: Relation.Parent });
      tagIds.add(tagId);
      changes.push(`tag ${name}`);
    };

    // Type: set it only when the thought has none. A type the human chose stays.
    if (!graph.type) {
      await this.#c.createLink(this.#b, { thoughtIdA: id, thoughtIdB: this.#types!.Publication, relation: Relation.Parent });
      changes.push('type Publication');
    } else if (graph.type.id !== this.#types!.Publication) {
      warnings.push(`the thought's type is "${graph.type.name}", not Publication; left as it is`);
    }

    // A tag comes off only to change a Status or Version: tags allow no other way to say it
    // (CLAUDE.md, rule 10). The tag itself stays in the brain; only its link to this thought goes.
    const untagged = async (name: string): Promise<boolean> => {
      const tagId = this.#tags!.get(name.toLowerCase());
      if (!tagId || !tagIds.has(tagId)) return false;
      const link =
        (graph.links ?? []).find((l) => (l.thoughtIdA === id && l.thoughtIdB === tagId) || (l.thoughtIdA === tagId && l.thoughtIdB === id)) ??
        (await this.#c.getLink(this.#b, id!, tagId));
      if (!link) return false;
      await this.#c.deleteLink(this.#b, link.id);
      tagIds.delete(tagId);
      changes.push(`took off the ${name} tag`);
      return true;
    };

    // Status only moves up on its own: the new tag goes on and the lower ones come off.
    // A higher status than the meta file's is the human's doing, and stays.
    const status = { verified: 'Verified', resolved: 'Resolved', unresolved: 'Unresolved' }[meta.status ?? 'verified'] as StatusTag;
    const higher = STATUS_TAGS.slice(STATUS_TAGS.indexOf(status) + 1).find((s) => tagIds.has(this.#tags!.get(s.toLowerCase()) ?? ''));
    let upgradedFrom: SyncResult['upgradedFrom'];
    if (higher) warnings.push(`the thought is tagged ${higher}, above the library's ${status}; left as it is`);
    else {
      await tagged(status);
      // Lowest first, so upgradedFrom ends as the highest status that came off.
      for (const lower of STATUS_TAGS.slice(0, STATUS_TAGS.indexOf(status))) {
        if ((await untagged(lower)) && !created) upgradedFrom = lower as SyncResult['upgradedFrom'];
      }
    }
    // Version follows the PDF on disk, every way.
    if (meta.version) {
      const want = VERSION_TAGS[meta.version];
      await tagged(want);
      for (const other of Object.values(VERSION_TAGS)) if (other !== want) await untagged(other);
    }
    if (meta.year) await tagged(String(meta.year));

    // URL attachments: local first, then public. A local URL under an alias (the key before the work
    // was re-filed) still works, since the server redirects it, so it counts as there.
    const aliasLocal = (meta.aliases ?? []).map((k) => localWorkUrls(this.#config, k));
    const urls: { name: string; url: string | undefined; also?: string[] }[] = [
      { name: 'PDF (local)', url: meta.pdf?.file ? local.pdf : undefined, also: aliasLocal.map((l) => l.pdf) },
      { name: 'Abstract (local)', url: meta.abstract?.file ? local.abstract : undefined, also: aliasLocal.map((l) => l.abstract) },
      { name: 'Text (local)', url: meta.text?.status === 'ok' ? local.text : undefined, also: aliasLocal.map((l) => l.text) },
      { name: 'DOI', url: pub.doi },
      { name: 'arXiv', url: pub.arxiv },
      { name: 'OpenAlex', url: pub.openalex },
      { name: 'HAL', url: pub.hal },
      { name: 'DOI (reprint)', url: reprintDoi },
    ];
    for (const u of urls) {
      if (!u.url || [u.url, ...(u.also ?? [])].some((x) => hasUrl(graph.attachments, x))) continue;
      const added = await this.#c.addUrl(this.#b, id, u.url, u.name);
      if (added === 'added') changes.push(`attachment ${u.name}`);
      else if (added === 'elsewhere') warnings.push(`${u.url} wasn't attached: TheBrain says another thought carries it`);
    }

    // The arXiv abstract, as a file (arXiv's metadata is CC0). Never any other abstract.
    if (
      this.#config.publicAbstracts === 'arxiv-cc0' &&
      meta.abstract?.source === 'arxiv' &&
      meta.abstract.public &&
      meta.abstract.file &&
      // A file attachment comes back with no name and its file name as the location.
      !(graph.attachments ?? []).some((a) => (a.name ?? a.location) === ABSTRACT_FILE || a.location === ABSTRACT_FILE)
    ) {
      const text = (await readFile(path.join(this.#lib, 'data', meta.abstract.file), 'utf8')).trim();
      await this.#c.addFile(this.#b, id, ABSTRACT_FILE, arxivAbstractFile(text, meta.ids?.arxiv));
      changes.push(`file ${ABSTRACT_FILE}`);
    }

    // The note's pubkb block.
    if (await this.#writeBlock(id, publicationBlock(meta))) changes.push('note');

    // Venue, people and organizations, each linked as a parent of the publication. A link that's
    // already there gets its type if it has none.
    const linkParent = async (parentId: string, type: LinkTypeName, what: string) => {
      if (parentId === id) return;
      if (near.has(parentId)) {
        await this.#typeExisting(graph, id!, parentId, typeOf, type, what, changes);
        return;
      }
      await this.#link(parentId, id!, type);
      near.add(parentId);
      changes.push(`link ${what}`);
    };
    if (meta.venue?.openalex) {
      const vid = await this.#entity(
        {
          type: 'Venue',
          name: meta.venue.name ?? meta.venue.openalex,
          urls: [{ name: 'OpenAlex', url: `https://openalex.org/${meta.venue.openalex}` }],
          tags: meta.venue.type === 'journal' ? ['Journal'] : meta.venue.type === 'conference' ? ['Conference'] : [],
          block: { openalex: meta.venue.openalex, issn_l: meta.venue.issn_l },
        },
        changes,
        warnings,
      );
      if (vid) await linkParent(vid, 'Published in', `Venue ${meta.venue.name ?? meta.venue.openalex}`);
    }

    const authors = [...(meta.authors ?? [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    if (authors.length > MAX_AUTHORS) warnings.push(`${authors.length} authors: Person thoughts for the first ${MAX_AUTHORS} only`);
    const institutionIds = new Set<string>();
    for (const a of authors.slice(0, MAX_AUTHORS)) {
      for (const i of a.institutions ?? []) institutionIds.add(i);
      // A Person only with an ORCID or an OpenAlex author ID (CLAUDE.md, rule 7).
      const personUrls = [
        a.orcid && { name: 'ORCID', url: `https://orcid.org/${a.orcid}` },
        a.openalex && { name: 'OpenAlex', url: `https://openalex.org/${a.openalex}` },
      ].filter((u): u is { name: string; url: string } => Boolean(u));
      if (!personUrls.length) continue;
      const pid = await this.#entity(
        { type: 'Person', name: sortableName(a.name, a.surname) ?? (a.name || a.openalex || a.orcid!), urls: personUrls, tags: a.orcid ? ['Verified'] : [], block: { orcid: a.orcid, openalex: a.openalex, surname: a.surname, surname_from: a.surnameFrom } },
        changes,
        warnings,
      );
      if (pid) await linkParent(pid, 'Authored', `Person ${a.name}`);
    }
    for (const iid of institutionIds) {
      const inst = meta.institutions?.[iid];
      const oid = await this.#entity(
        {
          type: 'Organization',
          name: inst?.name ?? iid,
          urls: [
            inst?.ror && { name: 'ROR', url: `https://ror.org/${inst.ror}` },
            { name: 'OpenAlex', url: `https://openalex.org/${iid}` },
          ].filter((u): u is { name: string; url: string } => Boolean(u)),
          tags: inst?.ror ? ['Verified'] : [],
          block: { ror: inst?.ror, openalex: iid },
        },
        changes,
        warnings,
      );
      if (oid) await linkParent(oid, 'Affiliated', `Organization ${inst?.name ?? iid}`);
    }

    // Cites: the cited work is the parent, the citing work its child. Both directions, so the
    // order in which papers arrive doesn't matter. Never between two records of one work (OpenAlex
    // sometimes lists one among the other's references): same title and a shared author.
    const self = new Set([meta.key, ...(meta.aliases ?? [])]);
    const facts: WorkFacts = { title: meta.title, authors: meta.authors };
    for (const ref of meta.references ?? []) {
      if (self.has(ref)) continue;
      const entry = lib.get(ref);
      const rid = entry?.thoughtId ?? (await this.#findOne([`https://openalex.org/${ref}`])).id;
      if (!rid || rid === id) continue;
      if (!near.has(rid) && (await this.#sameWorkAs(facts, entry, ref, rid))) {
        warnings.push(sameWorkWarning(entry?.key ?? ref));
        continue;
      }
      await linkParent(rid, 'Cites', `Cites ${ref}`);
    }
    const citing = new Map<string, LibraryEntry>();
    for (const e of lib.values()) {
      if (e.thoughtId && e.thoughtId !== id && e.references.some((r) => self.has(r))) citing.set(e.thoughtId, e);
    }
    for (const [cid, e] of citing) {
      const ckey = e.key;
      if (near.has(cid)) {
        await this.#typeExisting(graph, id, cid, typeOf, 'Cites', `cited by ${ckey}`, changes);
        continue;
      }
      if (likelySameWork(facts, e)) {
        warnings.push(sameWorkWarning(ckey));
        continue;
      }
      await this.#link(id, cid, 'Cites');
      near.add(cid);
      changes.push(`link cited by ${ckey}`);
    }

    return { key: meta.key, thoughtId: id, created, changes, warnings, ...(upgradedFrom ? { upgradedFrom } : {}) };
  }

  // ---- Stubs, Same work, ORCIDs (the MCP write tools) ---------------------------

  /**
   * A Resolved stub: a Publication thought for a work with no PDF, which exists only in the brain
   * (no meta file). It carries the work's identifiers as URL attachments, which is how it's found
   * again, and in its note's pubkb block. A thought that already carries one of them is reported,
   * not changed; one that pubkb started and didn't finish (no Status tag yet) is finished.
   */
  async addStub(spec: StubSpec): Promise<StubResult> {
    await this.#loadTypes();
    await this.#loadTags();
    const changes: string[] = [];
    const warnings: string[] = [];
    await this.#loadLinkTypes();
    this.#warnNoLinkTypes(warnings);
    const pub = publicWorkUrls(spec.ids);
    const keys = [spec.ids.openalex, ...(spec.aliases ?? [])];
    const found = await this.#findOne([...keys.map((k) => `https://openalex.org/${k}`), pub.doi, pub.arxiv].filter((u): u is string => Boolean(u)));
    if (found.ambiguous) {
      throw new BrainError(`several thoughts carry ${found.url}: ${found.ids.join(', ')}. Merge them in TheBrain, then add it again.`);
    }
    let id = found.id;
    let created = false;
    if (id) {
      const status = statusOf(await this.#c.getGraph(this.#b, id));
      if (status) return { thoughtId: id, created: false, status, changes, warnings };
    } else {
      id = await this.#c.createThought(this.#b, { name: spec.title || spec.ids.openalex, kind: ThoughtKind.Normal, typeId: this.#types!.Publication });
      created = true;
      changes.push('created the Publication thought');
      // The identity URL first, so a second call finds this thought even if the rest fails.
      if (pub.openalex) await this.#c.addUrl(this.#b, id, pub.openalex, 'OpenAlex');
    }

    const graph = await this.#c.getGraph(this.#b, id);
    const near = neighbours(graph);
    const typeOf = typesInGraph(graph, this.#types!.Publication);
    const tagIds = new Set((graph.tags ?? []).map((t) => t.id));
    if (!graph.type) {
      await this.#c.createLink(this.#b, { thoughtIdA: id, thoughtIdB: this.#types!.Publication, relation: Relation.Parent });
      changes.push('type Publication');
    }
    for (const name of ['Resolved', ...(spec.year ? [String(spec.year)] : [])]) {
      const tagId = await this.#tag(name);
      if (tagIds.has(tagId)) continue;
      await this.#c.createLink(this.#b, { thoughtIdA: id, thoughtIdB: tagId, relation: Relation.Parent });
      changes.push(`tag ${name}`);
    }
    for (const u of [
      { name: 'DOI', url: pub.doi },
      { name: 'arXiv', url: pub.arxiv },
      { name: 'OpenAlex', url: pub.openalex },
    ]) {
      if (!u.url || hasUrl(graph.attachments, u.url)) continue;
      const added = await this.#c.addUrl(this.#b, id, u.url, u.name);
      if (added === 'added') changes.push(`attachment ${u.name}`);
      else if (added === 'elsewhere') warnings.push(`${u.url} wasn't attached: TheBrain says another thought carries it`);
    }
    if (await this.#writeBlock(id, stubBlock(spec))) changes.push('note');

    // Cites, with the works the library has: the cited work is the parent.
    const lib = await this.#libraryIndex();
    const self = new Set(keys);
    const link = async (parent: string, child: string, what: string) => {
      const other = parent === id ? child : parent;
      if (other === id) return;
      if (near.has(other)) {
        await this.#typeExisting(graph, id!, other, typeOf, 'Cites', what, changes);
        return;
      }
      await this.#link(parent, child, 'Cites');
      near.add(other);
      changes.push(`link ${what}`);
    };
    // Never between two records of one work: same title and a shared author.
    const sameWork = (e: LibraryEntry) => {
      const thoughtId = e.thoughtId!;
      if (near.has(thoughtId) || !likelySameWork(spec, e)) return false;
      warnings.push(sameWorkWarning(e.key));
      return true;
    };
    for (const ref of spec.references ?? []) {
      const e = lib.get(ref);
      if (e?.thoughtId && !sameWork(e)) await link(e.thoughtId, id, `Cites ${ref}`);
    }
    for (const e of new Set(lib.values())) {
      if (e.thoughtId && !self.has(e.key) && e.references.some((r) => self.has(r)) && !sameWork(e)) await link(id, e.thoughtId, `cited by ${e.key}`);
    }
    return { thoughtId: id, created, status: 'Resolved', changes, warnings };
  }

  /**
   * A `Same work` link: a jump between two Publication thoughts, of the link type Same work. An
   * untyped jump already there gets the type. Two thoughts can have only one link, and posting a
   * pair that has one would change it, so a pair already linked another way is left alone and reported.
   *
   * The one exception is `replaceCites`, on the human's word that the two are one work, so neither
   * can cite the other: a Cites link between them (typed Cites, or an untyped parent-child link,
   * which pubkb would call Cites; also a jump still typed Cites) becomes the Same work jump. It is
   * changed in place (relation, then type), never deleted. A link the human gave another type stays.
   */
  async linkSameWork(a: string, b: string, o: { replaceCites?: boolean } = {}): Promise<SameWorkResult> {
    if (a === b) return { result: 'refused', reason: 'both references name the same thought' };
    const types = await this.typeIds();
    const linkTypes = await this.#loadLinkTypes();
    const warnings: string[] = [];
    this.#warnNoLinkTypes(warnings);
    const extra = warnings.length ? { warnings } : {};
    const [ga, gb] = [await this.#c.getGraph(this.#b, a), await this.#c.getGraph(this.#b, b)];
    for (const g of [ga, gb]) {
      if (g.type?.id !== types.Publication) {
        return { result: 'refused', reason: `${g.activeThought.name ?? g.activeThought.id} (${g.activeThought.id}) isn't a Publication thought` };
      }
    }
    const existing =
      (ga.links ?? []).find((l) => (l.thoughtIdA === a && l.thoughtIdB === b) || (l.thoughtIdA === b && l.thoughtIdB === a)) ??
      (await this.#c.getLink(this.#b, a, b));
    if (!existing) {
      await this.#link(a, b, 'Same work', Relation.Jump);
      return { result: 'linked', ...extra };
    }
    const citesId = linkTypes?.Cites;
    const typedCites = Boolean(existing.typeId && existing.typeId === citesId);
    const isJump = existing.relation === Relation.Jump;
    if (isJump && !typedCites) {
      await this.#typeLink(existing, 'Same work');
      return { result: 'exists', ...extra };
    }
    // A Cites link: typed so, or untyped between two Publications (linkTypeFor's Cites).
    const isCites = (existing.meaning ?? 1) === 1 && (typedCites || (!existing.typeId && !isJump));
    if (!isCites) {
      return {
        result: 'refused',
        reason: `the two thoughts are already linked as parent and child, by a link of the type "${this.#linkTypeNames.get(existing.typeId ?? '') ?? existing.typeId}". pubkb leaves the human's link as it is.`,
      };
    }
    if (!o.replaceCites) {
      return {
        result: 'refused',
        reason:
          `the two thoughts are already linked by ${isJump ? 'a jump still typed Cites' : 'a Cites link (parent and child)'}, and TheBrain allows one link between two thoughts. ` +
          'If the human says they are one work, call again with replaceCites: true to turn that link into the Same work jump.',
      };
    }
    if (!isJump) await this.#c.updateLink(this.#b, existing.id, [{ op: 'replace', path: '/relation', value: Relation.Jump }]);
    const sameWorkType = linkTypes?.['Same work'];
    if (sameWorkType) await this.#c.updateLink(this.#b, existing.id, [{ op: 'replace', path: '/typeId', value: sameWorkType }]);
    return { result: 'replaced', ...extra };
  }

  /**
   * A `Cites` link: `cited` the parent, `citing` its child. Idempotent: a link already there in that
   * direction is kept (and typed `Cites` when it has no type). Two thoughts can have only one link,
   * so a pair linked another way (a Same work jump, or the reverse direction) is left alone and reported.
   */
  async linkCites(cited: string, citing: string): Promise<LinkCitesResult> {
    if (cited === citing) return { result: 'refused', reason: "a work can't cite itself" };
    await this.#loadTypes();
    await this.#loadLinkTypes();
    const warnings: string[] = [];
    this.#warnNoLinkTypes(warnings);
    const extra = warnings.length ? { warnings } : {};
    const g = await this.#c.getGraph(this.#b, citing);
    const existing =
      (g.links ?? []).find((l) => (l.thoughtIdA === cited && l.thoughtIdB === citing) || (l.thoughtIdA === citing && l.thoughtIdB === cited)) ??
      (await this.#c.getLink(this.#b, cited, citing));
    if (existing) {
      const citedIsParent =
        (existing.relation === Relation.Child && existing.thoughtIdA === cited) || (existing.relation === Relation.Parent && existing.thoughtIdA === citing);
      if (!citedIsParent || (existing.meaning ?? 1) !== 1) {
        return {
          result: 'refused',
          reason:
            existing.relation === Relation.Jump
              ? 'the two thoughts are already linked by a jump (Same work, say), and TheBrain allows one link between two thoughts. pubkb leaves it.'
              : 'the two thoughts are already linked the other way round (each cites the other, say). pubkb leaves that link as it is.',
        };
      }
      const typed = await this.#typeLink(existing, 'Cites');
      return { result: 'exists', ...(typed ? { typed: true } : {}), ...extra };
    }
    await this.#link(cited, citing, 'Cites');
    return { result: 'linked', ...extra };
  }

  /**
   * Records a confirmed ORCID on a Person thought and tags it Verified. Refuses, changing nothing,
   * when the thought isn't a Person, when it already carries a different ORCID, or when another
   * thought carries this one: two records of one person are for the human to merge (CLAUDE.md, rule 7).
   */
  async verifyPerson(id: string, orcid: string): Promise<VerifyPersonResult> {
    const types = await this.typeIds();
    await this.#loadTags();
    const graph = await this.#c.getGraph(this.#b, id);
    const base = { thoughtId: id, orcid };
    if (graph.type?.id !== types.Person) {
      return { ...base, result: 'refused', reason: `${graph.activeThought.name ?? id} isn't a Person thought`, changes: [] };
    }
    const url = `https://orcid.org/${orcid}`;
    const held = orcidsOf(graph.attachments);
    const different = held.filter((o) => o !== orcid);
    if (different.length) {
      return {
        ...base,
        result: 'refused',
        reason: `the thought already carries a different ORCID (${different.join(', ')}). pubkb won't choose between them; fix it in TheBrain.`,
        orcids: held,
        changes: [],
      };
    }
    const others = (await this.#idsByUrl(url)).filter((x) => x !== id);
    if (others.length) {
      return {
        ...base,
        result: 'refused',
        reason: `another thought carries this ORCID (${others.join(', ')}). If they're one person, merge them in TheBrain.`,
        changes: [],
      };
    }
    const changes: string[] = [];
    if (!held.includes(orcid) && (await this.#c.addUrl(this.#b, id, url, 'ORCID'))) changes.push('attachment ORCID');
    const verified = await this.#tag('Verified');
    if (!(graph.tags ?? []).some((t) => t.id === verified)) {
      await this.#c.createLink(this.#b, { thoughtIdA: id, thoughtIdB: verified, relation: Relation.Parent });
      changes.push('tag Verified');
    }
    // The block's identifiers, every one the thought carries (a merged Person lists several OpenAlex IDs).
    const note = await this.#c.getNoteMarkdown(this.#b, id);
    const attachments = [...(graph.attachments ?? []), { id: '', sourceId: id, type: 3, location: url }];
    const block = entityBlock(entityFields({ orcid, openalex: undefined }, parseBlock(pubkbBlockOf(note) ?? ''), attachments, 'A'));
    if (await this.#writeBlock(id, block, note)) changes.push('note');
    return { ...base, result: changes.length ? 'verified' : 'exists', changes };
  }

  /**
   * Writes an author's surname (`surname`, `surname_from`) into the pubkb block of their Person thought,
   * found by ORCID or OpenAlex author ID, never by name. `none`: no thought carries either; `ambiguous`:
   * several do, which is for the human to merge. The block's other lines stay as they are.
   */
  async setPersonSurname(
    author: { name: string; orcid?: string; openalex?: string; surname?: string; surnameFrom?: string },
    /** Every display name the library has for this person: the names pubkb may have given the thought. */
    names: string[] = [author.name],
  ): Promise<{
    result: 'updated' | 'unchanged' | 'none' | 'ambiguous';
    thoughtId?: string;
    ids?: string[];
    /** The thought was renamed to sort by surname. */
    renamed?: { from: string; to: string };
    /** The thought's name isn't one pubkb gave it (the human renamed it): left as it is. */
    kept?: string;
  }> {
    const urls = [author.orcid && `https://orcid.org/${author.orcid}`, author.openalex && `https://openalex.org/${author.openalex}`].filter(
      (u): u is string => Boolean(u),
    );
    if (!urls.length || !author.surname) return { result: 'none' };
    const found = await this.#findOne(urls);
    if (found.ambiguous) return { result: 'ambiguous', ids: found.ids };
    if (!found.id) return { result: 'none' };
    const graph = await this.#c.getGraph(this.#b, found.id);
    const note = await this.#c.getNoteMarkdown(this.#b, found.id);
    const fields = entityFields(
      { orcid: undefined, openalex: undefined, surname: author.surname, surname_from: author.surnameFrom },
      parseBlock(pubkbBlockOf(note) ?? ''),
      graph.attachments,
      'A',
    );
    const written = await this.#writeBlock(found.id, entityBlock(fields), note);
    const out: Awaited<ReturnType<BrainWriter['setPersonSurname']>> = { result: written ? 'updated' : 'unchanged', thoughtId: found.id };
    // The name, to sort by surname: "(Simon) Peyton Jones". Only a name pubkb gave the thought (a display
    // name of this person's), never one the human chose; a name already in this form stays as it is.
    const current = (graph.activeThought.name ?? '').trim();
    const target = sortableName(current, author.surname);
    if (target && target !== current) {
      if (names.some((n) => n.trim() === current)) {
        await this.#c.renameThought(this.#b, found.id, target);
        out.renamed = { from: current, to: target };
      } else out.kept = current;
    }
    return out;
  }

  // ---- Merging Person thoughts (pubkb merge-persons) --------------------------------

  /**
   * Merges Person thoughts that are one person, on the human's word: `keep` (a thought ID or ORCID)
   * survives, the `others` (thought IDs) are for the human to delete, since pubkb deletes no thought
   * (CLAUDE.md, rule 10). `claim` adds OpenAlex author IDs that have no Person yet. Never by name.
   *
   * One command, run twice. While any other still exists (pass 1), it checks they're all Persons with
   * one ORCID between them (and that OpenAlex lists no other for their author IDs), attaches every
   * ORCID and author ID to the survivor (TheBrain's local API lets one URL sit on two thoughts, and
   * then sync warns "several thoughts carry …" and links nothing for that person until the duplicates
   * are gone), writes the survivor's block with all of them and a `merging:` line naming the others,
   * links the survivor to the others' works (Authored), and reports what it didn't move: result
   * `pending-delete`. Once they're deleted (pass 2), it attaches anything still missing and takes the
   * `merging:` line off: `merged`. After that, `unchanged`. A refusal changes nothing.
   */
  async mergePersons(keep: string, others: string[] = [], claim: string[] = []): Promise<MergePersonsResult> {
    const openalexClient = this.#openalex;
    if (!openalexClient) throw new BrainError('merging Persons needs OpenAlex, to check their ORCIDs');
    const types = await this.typeIds();
    await this.#loadTags();
    await this.#loadLinkTypes();
    const warnings: string[] = [];
    this.#warnNoLinkTypes(warnings);

    // Who: the survivor by thought ID or ORCID, the others by thought ID. Never a name (rule 7).
    let keepId: string;
    const k = keep.trim();
    if (GUID.test(k)) keepId = k.toLowerCase();
    else {
      const orcid = normalizeOrcid(k);
      if (!orcid) throw new BrainError(`Name the Person to keep by its thought ID or ORCID, not "${keep}". A name doesn't identify a person.`);
      const ids = await this.#idsByUrl(`https://orcid.org/${orcid}`);
      if (!ids.length) throw new BrainError(`No thought in the brain carries https://orcid.org/${orcid}.`);
      if (ids.length > 1) throw new BrainError(`Several thoughts carry https://orcid.org/${orcid}: ${ids.join(', ')}. Name the one to keep by its thought ID.`);
      keepId = ids[0]!;
    }
    const otherIds: string[] = [];
    for (const o of others) {
      const id = o.trim().toLowerCase();
      if (!GUID.test(id)) throw new BrainError(`Name each other Person by its thought ID, not "${o}". A name doesn't identify a person.`);
      if (id === keepId) throw new BrainError(`${id} is the Person to keep; it can't be merged into itself.`);
      if (!otherIds.includes(id)) otherIds.push(id);
    }
    const claimed: string[] = [];
    for (const c of claim) {
      const a = normalizeOpenAlexId(c, 'A');
      if (!a) throw new BrainError(`${c} isn't an OpenAlex author ID (A…).`);
      if (!claimed.includes(a)) claimed.push(a);
    }

    if (!(await this.#c.getThought(this.#b, keepId))) throw new BrainError(`No thought ${keepId} in the brain.`);
    const kg = await this.#c.getGraph(this.#b, keepId);
    const keepNote = await this.#c.getNoteMarkdown(this.#b, keepId);
    const fields = parseBlock(pubkbBlockOf(keepNote) ?? '');
    const pending = idList(fields.merging);
    const base = { thoughtId: keepId, ...(kg.activeThought.name ? { name: kg.activeThought.name } : {}) };
    const refuse = (reason: string, extra: Partial<MergePersonsResult> = {}): MergePersonsResult => ({
      ...base,
      result: 'refused',
      reason,
      openalex: idList(fields.openalex),
      openalexOrcids: {},
      changes: [],
      warnings,
      ...extra,
    });
    if (kg.type?.id !== types.Person) return refuse(`${kg.activeThought.name ?? keepId} isn't a Person thought`);

    // The others still in the brain: those named now, and those an earlier pass recorded as pending.
    const present: { id: string; graph: ThoughtGraph; note: string; fields: Record<string, string> }[] = [];
    const missing: string[] = [];
    for (const id of [...new Set([...pending, ...otherIds])]) {
      if (id === keepId) continue;
      if (!(await this.#c.getThought(this.#b, id))) {
        if (!pending.includes(id)) missing.push(id);
        continue;
      }
      const graph = await this.#c.getGraph(this.#b, id);
      if (graph.type?.id !== types.Person) return refuse(`${graph.activeThought.name ?? id} (${id}) isn't a Person thought`);
      const note = await this.#c.getNoteMarkdown(this.#b, id);
      present.push({ id, graph, note, fields: parseBlock(pubkbBlockOf(note) ?? '') });
    }
    const firstPass = present.length > 0;

    // Every ORCID and author ID: the survivor's first, in its block's order, then the others', then the claimed.
    const orcidHolders = new Map<string, string[]>();
    const openalex: string[] = [];
    const idsOf = (f: Record<string, string>, g: ThoughtGraph) => {
      const c = identifiersOf(g.attachments, 'A');
      return {
        orcid: [...new Set([...idList(f.orcid).map((x) => normalizeOrcid(x)), ...c.orcid].filter((x): x is string => Boolean(x)))],
        openalex: [...new Set([...idList(f.openalex).map((x) => normalizeOpenAlexId(x, 'A')), ...c.openalex].filter((x): x is string => Boolean(x)))],
      };
    };
    const each = [{ id: keepId, ids: idsOf(fields, kg) }, ...present.map((p) => ({ id: p.id, ids: idsOf(p.fields, p.graph) }))];
    for (const t of each) {
      for (const o of t.ids.orcid) orcidHolders.set(o, [...(orcidHolders.get(o) ?? []), t.id]);
      for (const a of t.ids.openalex) if (!openalex.includes(a)) openalex.push(a);
    }
    for (const a of claimed) if (!openalex.includes(a)) openalex.push(a);
    if (orcidHolders.size > 1) {
      return refuse(
        `the Persons carry different ORCIDs: ${[...orcidHolders].map(([o, ids]) => `${o} (${ids.join(', ')})`).join('; ')}. Different ORCIDs are different people; nothing was changed.`,
        { orcids: [...orcidHolders.keys()] },
      );
    }
    const orcid = [...orcidHolders.keys()][0];

    // What OpenAlex lists for each author ID (free lookups, cached). A claimed ID must exist there.
    const openalexOrcids: Record<string, string | null> = {};
    for (const a of openalex) {
      let rec;
      try {
        rec = await openalexClient.getAuthor(a);
      } catch (err) {
        if (claimed.includes(a)) return refuse(`the OpenAlex lookup of ${a} failed (${(err as Error).message}), so it couldn't be checked. Nothing was changed.`);
        warnings.push(`OpenAlex lookup of ${a} failed (${(err as Error).message}); its ORCID wasn't checked.`);
        continue;
      }
      if (!rec) {
        if (claimed.includes(a)) return refuse(`OpenAlex has no author ${a}. Nothing was changed.`);
        warnings.push(`OpenAlex has no author ${a}; its ORCID wasn't checked.`);
        continue;
      }
      const now = shortId(rec.id);
      if (now !== a) warnings.push(`OpenAlex now lists ${a} as ${now}.`);
      openalexOrcids[a] = rec.orcid ? (normalizeOrcid(rec.orcid) ?? null) : null;
    }
    const expected = orcid ?? Object.values(openalexOrcids).find((o): o is string => Boolean(o));
    const disagree = Object.entries(openalexOrcids).filter(([, o]) => o && o !== expected);
    if (disagree.length) {
      const listed = Object.entries(openalexOrcids).filter(([, o]) => o);
      return refuse(
        orcid
          ? `OpenAlex lists a different ORCID than ${orcid} for ${disagree.map(([a, o]) => `${a} (${o})`).join(', ')}. Nothing was changed; check which is right.`
          : `OpenAlex lists different ORCIDs for these author IDs: ${listed.map(([a, o]) => `${a} (${o})`).join(', ')}. Nothing was changed; they're different people.`,
        { openalexOrcids },
      );
    }

    // An identifier on a thought not named here: a claimed one is refused (that's a merge, the human's
    // word), any other is reported.
    const named = new Set([keepId, ...present.map((p) => p.id)]);
    const urls = [
      ...(orcid ? [{ name: 'ORCID', id: orcid, url: `https://orcid.org/${orcid}` }] : []),
      ...openalex.map((a) => ({ name: 'OpenAlex', id: a, url: `https://openalex.org/${a}` })),
    ];
    const describe = async (id: string) => `${(await this.#c.getThought(this.#b, id))?.name ?? '?'} (${id})`;
    for (const u of urls) {
      const elsewhere = (await this.#idsByUrl(u.url)).filter((x) => !named.has(x));
      if (!elsewhere.length) continue;
      const who = (await Promise.all(elsewhere.map(describe))).join(', ');
      if (claimed.includes(u.id) && !each.some((t) => t.ids.openalex.includes(u.id))) {
        return refuse(`${u.id} is already on ${who}. Claiming it would be a merge: name that Person as another one to merge, on the human's word. Nothing was changed.`, {
          openalexOrcids,
        });
      }
      warnings.push(`${u.url} is also on ${who}, not named here. If that's the same person, name it too; sync won't link this person until only one thought carries it.`);
    }

    // Writes. Identifiers first, so the survivor is found by every one of them from now on.
    const changes: string[] = [];
    const carried = identifiersOf(kg.attachments, 'A');
    const has = new Set([...carried.orcid, ...carried.openalex]);
    for (const u of urls) {
      if (has.has(u.id)) continue;
      const r = await this.#c.addUrl(this.#b, keepId, u.url, u.name);
      if (r === 'elsewhere') {
        warnings.push(
          firstPass
            ? `${u.url} wasn't attached yet: TheBrain says another thought carries it. Run merge-persons again once the others are deleted.`
            : `${u.url} wasn't attached: TheBrain says another thought carries it.`,
        );
        continue;
      }
      if (r === 'added') changes.push(`attachment ${u.name} ${u.id}`);
      has.add(u.id);
    }

    // The block: every identifier, and while the others exist, the merge they're pending on.
    const blockOpenalex = openalex.filter((a) => firstPass || has.has(a));
    const blockOrcid = orcid && (firstPass || has.has(orcid)) ? orcid : undefined;
    const rest = Object.fromEntries(Object.entries(fields).filter(([key]) => !['orcid', 'openalex', 'merging'].includes(key)));
    const merging = firstPass ? [...new Set([...pending, ...present.map((p) => p.id)])].join(', ') : undefined;
    const block = entityBlock({ orcid: blockOrcid, openalex: blockOpenalex.join(', ') || undefined, ...rest, merging });
    if (await this.#writeBlock(keepId, block, keepNote)) changes.push('note');

    if (orcid && has.has(orcid)) {
      const verified = await this.#tag('Verified');
      if (!(kg.tags ?? []).some((t) => t.id === verified)) {
        await this.#c.createLink(this.#b, { thoughtIdA: keepId, thoughtIdB: verified, relation: Relation.Parent });
        changes.push('tag Verified');
      }
    }

    // The others' works: an Authored link from the survivor to each, with the old link's type and arrow.
    // The author's position isn't on the link: it's in the Publication's block, by author ID, which the
    // survivor now carries. Everything else on the others is reported for the human, not moved.
    const keepNear = neighbours(kg);
    const keepTypeOf = typesInGraph(kg);
    const authored = this.#linkTypes?.Authored;
    const toDelete: PersonSummary[] = [];
    const leftOnOthers: LeftOnPerson[] = [];
    for (const p of present) {
      const g = p.graph;
      const typeOf = typesInGraph(g);
      const names = new Map([...(g.parents ?? []), ...(g.children ?? []), ...(g.jumps ?? [])].map((t) => [t.id, t.name ?? undefined]));
      const works: PersonSummary['works'] = [];
      const links: LeftOnPerson['links'] = [];
      for (const l of g.links ?? []) {
        if ((l.meaning ?? 1) !== 1) continue;
        const other = l.thoughtIdA === p.id ? l.thoughtIdB : l.thoughtIdA;
        const name = names.get(other);
        const as = l.relation === Relation.Jump ? 'jump' : (l.relation === Relation.Child) === (l.thoughtIdA === p.id) ? 'child' : 'parent';
        const isAuthored = as === 'child' && linkTypeFor(l, typeOf, types) === 'Authored' && (!l.typeId || l.typeId === authored);
        if (!isAuthored || other === keepId) {
          links.push({ thoughtId: other, ...(name ? { name } : {}), as, ...(l.typeId ? { type: this.#linkTypeNames.get(l.typeId) ?? l.typeId } : {}) });
          continue;
        }
        works.push({ thoughtId: other, ...(name ? { name } : {}) });
        if (keepNear.has(other)) {
          await this.#typeExisting(kg, keepId, other, keepTypeOf, 'Authored', `Authored ${name ?? other}`, changes);
          continue;
        }
        const typeId = l.typeId ?? authored;
        const linkId = await this.#c.createLink(this.#b, { thoughtIdA: keepId, thoughtIdB: other, relation: Relation.Child, ...(typeId ? { typeId } : {}) });
        if (l.direction !== undefined && l.direction !== null && l.direction !== LinkDirection.Unset) {
          await this.#c.updateLink(this.#b, linkId, [{ op: 'replace', path: '/direction', value: l.direction }]);
        }
        keepNear.add(other);
        changes.push(`link Authored ${name ?? other}`);
      }
      const ids = idsOf(p.fields, g);
      toDelete.push({ thoughtId: p.id, ...(g.activeThought.name ? { name: g.activeThought.name } : {}), orcid: ids.orcid[0] ?? null, openalex: ids.openalex, works });
      const tags = (g.tags ?? []).map((t) => t.name ?? t.id).filter((n) => n.trim().toLowerCase() !== 'verified');
      const note = noteBelowBlock(p.note);
      if (links.length || tags.length || note) {
        leftOnOthers.push({ thoughtId: p.id, ...(g.activeThought.name ? { name: g.activeThought.name } : {}), links, tags, ...(note ? { note } : {}) });
      }
    }

    const who = base.name ?? keepId;
    const result: MergePersonsResult['result'] = firstPass ? 'pending-delete' : changes.length ? 'merged' : 'unchanged';
    const notes: string[] = [];
    if (firstPass) {
      notes.push(
        `Delete ${toDelete.length === 1 ? 'this thought' : `these ${toDelete.length} thoughts`} in TheBrain (pubkb deletes no thought): ` +
          `${toDelete.map((t) => `${t.name ?? '?'} (${t.thoughtId})`).join(', ')}. ` +
          (leftOnOthers.length ? 'First move by hand what leftOnOthers lists, whatever should stay. ' : '') +
          `Then run merge-persons on ${who} again: it attaches anything left and finishes. Until then, sync warns that several thoughts carry these IDs and links no work to this person.`,
      );
    } else if (result === 'merged') notes.push(`${who} carries every ID now: sync finds it by any of them.`);
    if (missing.length) notes.push(`Not in the brain: ${missing.join(', ')} (deleted already, or a wrong thought ID). Nothing was done with them.`);
    return {
      ...base,
      result,
      ...(blockOrcid ? { orcid: blockOrcid } : {}),
      openalex: blockOpenalex,
      openalexOrcids,
      changes,
      ...(firstPass ? { toDelete } : {}),
      ...(leftOnOthers.length ? { leftOnOthers } : {}),
      ...(missing.length ? { missing } : {}),
      warnings,
      ...(notes.length ? { note: notes.join(' ') } : {}),
    };
  }

  // ---- Link types on the links already there (pubkb links) ------------------------

  /**
   * Gives every untyped link that fits the schema its type, judged by the types of its two thoughts
   * (linkTypeFor). Looks at every Publication thought: the Publication type's instances and the
   * library's works, stubs included. Links with a type, and links that fit no type, stay as they are.
   * With `check`, writes nothing and reports what it would type.
   */
  async typeLinks(o: { check?: boolean } = {}): Promise<TypeLinksResult> {
    const types = await this.typeIds();
    const linkTypes = await this.#loadLinkTypes(undefined, !o.check);
    if (linkTypes === null) throw new BrainError("this brain's plan has no link types, so pubkb links has nothing to set");
    const pubs = new Set(
      ((await this.#c.getGraph(this.#b, types.Publication)).children ?? []).filter((t) => t.typeId === types.Publication).map((t) => t.id),
    );
    for (const e of (await this.#libraryIndex()).values()) if (e.thoughtId) pubs.add(e.thoughtId);
    const result: TypeLinksResult = { check: Boolean(o.check), publications: 0, typed: [], alreadyTyped: 0, typedOtherwise: [], unclassified: 0 };
    const seen = new Set<string>();
    for (const pub of pubs) {
      const graph = await this.#c.getGraph(this.#b, pub).catch((err) => {
        if (err instanceof HttpError && err.status === 404) return undefined; // a meta file's thought that's gone: pubkb doctor reports it
        throw err;
      });
      if (!graph) continue;
      result.publications++;
      const typeOf = typesInGraph(graph);
      const names = new Map([graph.activeThought, ...(graph.parents ?? []), ...(graph.children ?? []), ...(graph.jumps ?? [])].map((t) => [t.id, t.name ?? t.id]));
      for (const l of graph.links ?? []) {
        if (seen.has(l.id) || (l.meaning ?? 1) !== 1) continue;
        seen.add(l.id);
        const want = linkTypeFor(l, typeOf, types);
        const [parent, child] = l.relation === Relation.Parent ? [l.thoughtIdB, l.thoughtIdA] : [l.thoughtIdA, l.thoughtIdB];
        const ends = { parent: names.get(parent) ?? parent, child: names.get(child) ?? child };
        if (l.typeId) {
          if (want && l.typeId === linkTypes[want]) result.alreadyTyped++;
          else result.typedOtherwise.push({ linkId: l.id, type: this.#linkTypeNames.get(l.typeId) ?? l.typeId, ...ends });
        } else if (!want) result.unclassified++;
        else {
          if (!o.check) await this.#typeLink(l, want);
          result.typed.push({ linkId: l.id, type: want, ...ends });
        }
      }
    }
    return result;
  }

  /** Creates a link of the given type (untyped when the plan has no link types). Child: A is the parent. */
  async #link(a: string, b: string, type: LinkTypeName, relation: number = Relation.Child): Promise<void> {
    const typeId = this.#linkTypes?.[type];
    await this.#c.createLink(this.#b, { thoughtIdA: a, thoughtIdB: b, relation, ...(typeId ? { typeId } : {}) });
  }

  /** Gives an untyped link a type. False when it already has one, or the plan has no link types. */
  async #typeLink(link: Link, type: LinkTypeName): Promise<boolean> {
    const typeId = this.#linkTypes?.[type];
    if (!typeId || link.typeId) return false;
    await this.#c.updateLink(this.#b, link.id, [{ op: 'replace', path: '/typeId', value: typeId }]);
    link.typeId = typeId;
    return true;
  }

  /** Types the existing link between `id` and `other` when it's untyped and fits `type`. */
  async #typeExisting(
    graph: ThoughtGraph,
    id: string,
    other: string,
    typeOf: (id: string) => string | undefined,
    type: LinkTypeName,
    what: string,
    changes: string[],
  ): Promise<void> {
    const link = (graph.links ?? []).find((l) => (l.thoughtIdA === id && l.thoughtIdB === other) || (l.thoughtIdA === other && l.thoughtIdB === id));
    if (!link || linkTypeFor(link, typeOf, this.#types!) !== type) return;
    if (await this.#typeLink(link, type)) changes.push(`typed link ${what}`);
  }

  #warnNoLinkTypes(warnings: string[]): void {
    if (this.#linkTypes !== null || this.#warnedNoLinkTypes) return;
    this.#warnedNoLinkTypes = true;
    warnings.push(NO_LINK_TYPES);
  }

  /**
   * Whether the work a reference names is another record of this one (likelySameWork). A library work
   * is judged by its meta file. A stub, only when its thought's name is the same title, by its OpenAlex
   * record (cached, free); without an OpenAlex client its authors can't be checked, so it isn't.
   */
  async #sameWorkAs(facts: WorkFacts, entry: LibraryEntry | undefined, ref: string, thoughtId: string): Promise<boolean> {
    if (entry) return likelySameWork(facts, entry);
    if (!facts.title || !this.#openalex) return false;
    const name = (await this.#c.getThought(this.#b, thoughtId))?.name;
    if (!name || normalizeTitle(name) !== normalizeTitle(facts.title)) return false;
    const work = await this.#openalex.getWorkById(ref).catch(() => undefined);
    return Boolean(work && likelySameWork(facts, workFacts(work)));
  }

  // ---- Entities: Person, Organization, Venue ---------------------------------

  /** Finds or creates the thought; returns undefined (with a warning) when identifiers disagree. */
  async #entity(spec: EntitySpec, changes: string[], warnings: string[]): Promise<string | undefined> {
    const label = `${spec.type} ${spec.name}`;
    const found = new Map<string, string[]>(); // url → thought IDs carrying it
    for (const u of spec.urls) {
      const cached = this.#entityCache.get(normUrl(u.url));
      found.set(u.url, cached ? [cached] : await this.#idsByUrl(u.url));
    }
    // The most trusted identifier that matches decides; never the name.
    let id: string | undefined;
    for (const u of spec.urls) {
      const ids = found.get(u.url)!;
      if (ids.length > 1) {
        warnings.push(`${label}: several thoughts carry ${u.url} (${ids.join(', ')}); not linked`);
        return undefined;
      }
      if (ids.length === 1) {
        id = ids[0];
        break;
      }
    }
    let changed = false;
    if (!id) {
      id = await this.#c.createThought(this.#b, { name: spec.name, kind: ThoughtKind.Normal, typeId: this.#types![spec.type] });
      changes.push(`created ${label}`);
      changed = true;
      for (const t of spec.tags) {
        await this.#c.createLink(this.#b, { thoughtIdA: id, thoughtIdB: await this.#tag(t), relation: Relation.Parent });
      }
    }
    const carried: string[] = [];
    for (const u of spec.urls) {
      const ids = found.get(u.url)!;
      if (!ids.includes(id)) {
        if (ids.length) {
          // This identifier belongs to another thought: two records of one person, say. The human decides.
          warnings.push(`${label}: ${u.url} is on another thought (${ids[0]}) as well`);
          continue;
        }
        const added = await this.#c.addUrl(this.#b, id, u.url, u.name);
        if (added === 'elsewhere') {
          warnings.push(`${label}: ${u.url} wasn't attached: TheBrain says another thought carries it`);
          continue;
        }
        if (added === 'added') {
          if (!changed) changes.push(`${label}: attachment ${u.name}`);
          changed = true;
        }
      }
      carried.push(u.url);
      this.#entityCache.set(normUrl(u.url), id);
    }
    // The block only follows a new thought or a new identifier: an unchanged person costs no note read.
    // Its identifiers are those the thought carries, every one (a merged Person has several OpenAlex IDs).
    if (changed) {
      const g = await this.#c.getGraph(this.#b, id);
      const attachments = [...(g.attachments ?? []), ...carried.map((location) => ({ id: '', sourceId: id, type: 3, location }))];
      const note = await this.#c.getNoteMarkdown(this.#b, id);
      const fields = entityFields(spec.block, parseBlock(pubkbBlockOf(note) ?? ''), attachments, OPENALEX_PREFIX[spec.type]);
      await this.#writeBlock(id, entityBlock(fields), note);
    }
    return id;
  }

  // ---- Notes ---------------------------------------------------------------

  /** Rewrites the pubkb block when it differs. Everything below it is left as it was. */
  async #writeBlock(id: string, block: string, note?: string): Promise<boolean> {
    const current = note ?? (await this.#c.getNoteMarkdown(this.#b, id));
    const next = withPubkbBlock(current, block);
    if (next === current) return false;
    await this.#c.setNoteMarkdown(this.#b, id, next);
    return true;
  }

  // ---- Lookups ---------------------------------------------------------------

  async #idsByUrl(url: string): Promise<string[]> {
    const hits = await this.#c.findByUrl(this.#b, url);
    return [...new Set(hits.map((h) => h.sourceId))];
  }

  /** The thought that carries the first of these URLs that any thought carries. */
  async #findOne(urls: string[]): Promise<{ id?: string; ambiguous?: boolean; url?: string; ids: string[] }> {
    for (const url of urls) {
      const ids = await this.#idsByUrl(url);
      if (ids.length > 1) return { ambiguous: true, url, ids };
      if (ids.length === 1) return { id: ids[0], url, ids };
    }
    return { ids: [] };
  }

  async #libraryIndex(): Promise<Map<string, LibraryEntry>> {
    if (this.#library) return this.#library;
    const index = new Map<string, LibraryEntry>();
    for (const key of await listMetaKeys(this.#lib)) {
      const m = await readMeta(this.#lib, key);
      const entry: LibraryEntry = { key, thoughtId: m.brain?.thoughtId, references: m.references ?? [], title: m.title, authors: m.authors };
      for (const k of [key, ...(m.aliases ?? [])]) index.set(k, entry);
    }
    this.#library = index;
    return index;
  }

  // ---- Vocabulary ------------------------------------------------------------

  /**
   * The four types, by the IDs recorded in data/brain.json when they're still types in this brain.
   * The brain's list of types lags its writes by a moment, so a list alone can't tell whether a
   * type was just created (two runs close together would each make one); a read by ID can.
   */
  async #loadTypes(report?: InitResult): Promise<void> {
    if (this.#types && !report) return;
    const recorded = await this.#readRecord();
    const types = {} as Record<TypeName, string>;
    let listed: Thought[] | undefined;
    let changed = false;
    for (const name of TYPES) {
      const id = recorded.types?.[name];
      const t = id ? await this.#c.getThought(this.#b, id) : undefined;
      if (t && t.kind === ThoughtKind.Type) {
        types[name] = t.id;
        report?.existing.push(`type ${name}`);
        continue;
      }
      listed ??= await this.#c.getTypes(this.#b);
      const matches = listed.filter((x) => x.name?.trim().toLowerCase() === name.toLowerCase());
      if (matches.length > 1) {
        throw new BrainError(
          `the brain has ${matches.length} types named ${name} (${matches.map((m) => m.id).join(', ')}). ` +
            'Delete the extra ones in TheBrain, then run pubkb init.',
        );
      }
      if (matches[0]) {
        types[name] = matches[0].id;
        report?.existing.push(`type ${name}`);
      } else {
        types[name] = await this.#c.createThought(this.#b, { name, kind: ThoughtKind.Type });
        report?.created.push(`type ${name}`);
      }
      changed = true;
    }
    if (changed) await this.#record({ types });
    this.#types = types;
  }

  get #recordFile(): string {
    return path.join(this.#lib, 'data', BRAIN_RECORD);
  }

  async #readRecord(): Promise<{
    brainId?: string;
    types?: Partial<Record<TypeName, string>>;
    tags?: Record<string, string>;
    linkTypes?: Partial<Record<LinkTypeName, string>>;
  }> {
    try {
      const r = JSON.parse(await readFile(this.#recordFile, 'utf8'));
      return r?.brainId === this.#b ? r : {};
    } catch {
      return {};
    }
  }

  /** The brain's tags, plus any recorded in data/brain.json that the lagging list doesn't show yet. */
  async #loadTags(): Promise<void> {
    if (this.#tags) return;
    const tags = new Map((await this.#c.getTags(this.#b)).filter((t) => t.name).map((t) => [t.name!.trim().toLowerCase(), t.id]));
    for (const [name, id] of Object.entries((await this.#readRecord()).tags ?? {})) {
      if (tags.has(name.toLowerCase())) continue;
      const t = await this.#c.getThought(this.#b, id);
      if (t?.kind === ThoughtKind.Tag) tags.set(name.toLowerCase(), id);
    }
    this.#tags = tags;
  }

  /**
   * The link types, by the IDs recorded in data/brain.json when the brain still has them, then by
   * name; any it lacks are created (the API finds a type by name before it creates one, so two runs
   * close together make one). A new type gets its arrow; one already there keeps the human's.
   */
  async #loadLinkTypes(report?: InitResult, create = true): Promise<Partial<Record<LinkTypeName, string>> | null> {
    if (this.#linkTypes !== undefined && !report) return this.#linkTypes;
    let listed: Link[];
    try {
      listed = await this.#c.getLinkTypes(this.#b);
    } catch (err) {
      if (!(err instanceof LinkTypesUnavailable)) throw err;
      return (this.#linkTypes = null);
    }
    this.#linkTypeNames = new Map(listed.map((l) => [l.id, l.name ?? l.id]));
    const recorded = (await this.#readRecord()).linkTypes ?? {};
    const ids = {} as Record<LinkTypeName, string>;
    let changed = false;
    for (const name of LINK_TYPES) {
      const rec = recorded[name];
      const matches = listed.filter((l) => l.name?.trim().toLowerCase() === name.toLowerCase());
      if (rec && listed.some((l) => l.id === rec)) ids[name] = rec;
      else if (matches.length > 1) {
        throw new BrainError(
          `the brain has ${matches.length} link types named ${name} (${matches.map((m) => m.id).join(', ')}). ` +
            'Delete the extra ones in TheBrain, then run pubkb init.',
        );
      } else if (matches[0]) ids[name] = matches[0].id;
      else if (!create) continue;
      else {
        const made = await this.#c.findOrCreateLinkType(this.#b, name);
        ids[name] = made.id;
        this.#linkTypeNames.set(made.id, made.name);
        if (made.created) {
          const direction = { 'to child': LinkDirection.AToB, 'to parent': LinkDirection.BToA, none: undefined }[LINK_ARROWS[name]];
          if (direction !== undefined) await this.#c.updateLinkType(this.#b, made.id, [{ op: 'replace', path: '/direction', value: direction }]);
          report?.created.push(`link type ${name}`);
          changed = true;
          continue;
        }
      }
      report?.existing.push(`link type ${name}`);
      if (rec !== ids[name]) changed = true;
    }
    // Without create, a missing type leaves the set incomplete: it's returned, not kept.
    if (!create && LINK_TYPES.some((n) => !ids[n])) return ids;
    if (changed) await this.#record({ linkTypes: ids });
    return (this.#linkTypes = ids);
  }

  /** The tag's ID, creating the tag if the brain doesn't have it (the API returns an existing tag's ID). */
  async #tag(name: string): Promise<string> {
    const known = this.#tags!.get(name.toLowerCase());
    if (known) return known;
    const id = await this.#c.createThought(this.#b, { name, kind: ThoughtKind.Tag });
    this.#tags!.set(name.toLowerCase(), id);
    await this.#record({ tags: { [name]: id } });
    return id;
  }

  /** Merges into data/brain.json. */
  async #record(add: { types?: Record<string, string>; tags?: Record<string, string>; linkTypes?: Record<string, string> }): Promise<void> {
    const r = await this.#readRecord();
    await writeJsonAtomic(this.#recordFile, {
      brainId: this.#b,
      types: { ...r.types, ...add.types },
      tags: { ...r.tags, ...add.tags },
      ...(r.linkTypes || add.linkTypes ? { linkTypes: { ...r.linkTypes, ...add.linkTypes } } : {}),
    });
  }

  // ---- Meta files written before institutions were recorded -------------------

  async #backfill(meta: WorkMeta): Promise<boolean> {
    const wanted = !meta.institutions && (meta.authors ?? []).some((a) => a.institutions?.length);
    if (!wanted || !this.#openalex || !meta.ids?.openalex) return false;
    const work = await this.#openalex.getWorkById(meta.ids.openalex);
    if (!work) return false;
    const parties = workParties(work);
    if (!parties.institutions) return false;
    meta.institutions = parties.institutions;
    const v = parties.venue;
    if (meta.venue && v && v.openalex === meta.venue.openalex && v.issn_l) meta.venue.issn_l = v.issn_l;
    return true;
  }
}

// ---- Agreement between the library and the brain (pubkb doctor) -----------------

export interface BrainReport {
  /** Type names with no type in the brain. */
  missingTypes: string[];
  /** Type names the brain has more than once, with their IDs and the one pubkb uses (if recorded). */
  duplicateTypes: { name: string; ids: string[]; used?: string }[];
  /** Link type names the brain lacks; undefined when its plan has no link types. */
  missingLinkTypes?: string[];
  works: number;
  /** Works with no thought ID in their meta file. */
  notSynced: string[];
  /** Works whose recorded thought isn't in the brain. */
  gone: { key: string; thoughtId: string }[];
}

export async function brainReport(client: TheBrainClient, brainId: string, libraryDir: string): Promise<BrainReport> {
  const types = await client.getTypes(brainId);
  let recorded: { brainId?: string; types?: Record<string, string> } = {};
  try {
    recorded = JSON.parse(await readFile(path.join(libraryDir, 'data', BRAIN_RECORD), 'utf8'));
  } catch {}
  const used = recorded.brainId === brainId ? (recorded.types ?? {}) : {};
  const report: BrainReport = { missingTypes: [], duplicateTypes: [], works: 0, notSynced: [], gone: [] };
  try {
    const linkTypes = await client.getLinkTypes(brainId);
    report.missingLinkTypes = LINK_TYPES.filter((n) => !linkTypes.some((l) => l.name?.trim().toLowerCase() === n.toLowerCase()));
  } catch (err) {
    if (!(err instanceof LinkTypesUnavailable)) throw err;
  }
  for (const name of TYPES) {
    const ids = types.filter((t) => t.name?.trim().toLowerCase() === name.toLowerCase()).map((t) => t.id);
    if (!ids.length) report.missingTypes.push(name);
    if (ids.length > 1) report.duplicateTypes.push({ name, ids, ...(used[name] && ids.includes(used[name]) ? { used: used[name] } : {}) });
  }
  for (const key of await listMetaKeys(libraryDir)) {
    report.works++;
    const id = (await readMeta(libraryDir, key)).brain?.thoughtId;
    if (!id) report.notSynced.push(key);
    else if (!(await client.getThought(brainId, id))) report.gone.push({ key, thoughtId: id });
  }
  return report;
}

// ---- Pure helpers (tested directly) ------------------------------------------

const FENCE = '```';
const BLOCK = /^\s*```pubkb[^\n]*\n([\s\S]*?)\n?```[ \t]*(?:\n|$)/;
const SEPARATOR = /^\s*(?:-{3,}|\*{3,}|_{3,}|(?:\*\s*){3,}|(?:-\s*){3,})\s*(?:\n|$)/;

/**
 * The note with its pubkb block replaced, or put on top with a separator below it.
 * What follows the block belongs to the human and comes back unchanged.
 */
export function withPubkbBlock(note: string, block: string): string {
  const fenced = `${FENCE}pubkb\n${block}\n${FENCE}\n`;
  const m = BLOCK.exec(note);
  if (m) {
    if (normBlock(m[1]!) === normBlock(block)) return note;
    const rest = note.slice(m[0].length);
    return fenced + (SEPARATOR.test(rest.replace(/^\s*\n/, '')) ? rest : `\n---\n${rest ? `\n${rest}` : ''}`);
  }
  return `${fenced}\n---\n${note.trim() ? `\n${note}` : ''}`;
}

/** The text inside the note's pubkb block, if it has one. */
export function pubkbBlockOf(note: string): string | undefined {
  return BLOCK.exec(note)?.[1];
}

const normBlock = (b: string) =>
  b
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');

export function publicationBlock(meta: WorkMeta): string {
  const authors = (meta.authors ?? []).filter((a) => a.openalex).map((a) => `${a.openalex} (${a.position})`);
  return entityBlock({
    key: meta.key,
    status: meta.status ?? 'verified',
    version: meta.version,
    doi: meta.ids?.doi,
    arxiv: meta.ids?.arxiv,
    openalex: meta.ids?.openalex,
    hal: meta.ids?.hal,
    aliases: meta.aliases?.length ? meta.aliases.join(', ') : undefined,
    reprint: meta.reprint ? [meta.reprint.openalex, meta.reprint.doi && `doi:${meta.reprint.doi}`].filter(Boolean).join(', ') : undefined,
    year: meta.year ? String(meta.year) : undefined,
    venue: meta.venue?.openalex,
    authors: authors.length ? authors.join(', ') : undefined,
  });
}

/** A stub's block: no `key`, since a stub has no meta file and no files in the library. */
export function stubBlock(spec: StubSpec): string {
  return entityBlock({
    status: 'resolved',
    doi: spec.ids.doi,
    arxiv: spec.ids.arxiv,
    openalex: spec.ids.openalex,
    aliases: spec.aliases?.length ? spec.aliases.join(', ') : undefined,
    year: spec.year ? String(spec.year) : undefined,
  });
}

/** A pubkb block's `name: value` lines, in order. */
export function parseBlock(block: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of block.split('\n')) {
    const m = /^\s*([A-Za-z_]+)\s*:\s*(.*?)\s*$/.exec(line);
    if (m && m[2]) fields[m[1]!] = m[2];
  }
  return fields;
}

/** The thought's highest Status tag. */
export function statusOf(graph: ThoughtGraph): StatusTag | undefined {
  const names = new Set((graph.tags ?? []).map((t) => t.name?.trim().toLowerCase()));
  return [...STATUS_TAGS].reverse().find((s) => names.has(s.toLowerCase()));
}

/** The ORCID iDs among a thought's URL attachments. */
export function orcidsOf(attachments: Attachment[] | undefined): string[] {
  const out = new Set<string>();
  for (const a of attachments ?? []) {
    if (a.location && /orcid\.org\//i.test(a.location)) {
      const o = normalizeOrcid(a.location.replace(/^(?!https?:\/\/)/i, 'https://'));
      if (o) out.add(o);
    }
  }
  return [...out];
}

/** The OpenAlex ID letter of each entity type: author, institution, source. */
const OPENALEX_PREFIX = { Person: 'A', Organization: 'I', Venue: 'S' } as const;

/** The identifiers among a thought's URL attachments, in attachment order: ORCIDs, ROR IDs and OpenAlex IDs (of one letter, if given). */
export function identifiersOf(attachments: Attachment[] | undefined, openalexPrefix?: string): { orcid: string[]; ror: string[]; openalex: string[] } {
  const ror = new Set<string>();
  const openalex = new Set<string>();
  for (const a of attachments ?? []) {
    const loc = a.location ?? '';
    const r = /^(?:https?:\/\/)?ror\.org\/([0-9a-z]{9})\/?$/i.exec(loc);
    if (r) ror.add(r[1]!.toLowerCase());
    const o = /^(?:https?:\/\/)?(?:api\.)?openalex\.org\/(?:[a-z]+\/)?([a-z])(\d{1,15})\/?$/i.exec(loc);
    if (o && (!openalexPrefix || o[1]!.toUpperCase() === openalexPrefix)) openalex.add(`${o[1]!.toUpperCase()}${o[2]}`);
  }
  return { orcid: orcidsOf(attachments), ror: [...ror], openalex: [...openalex] };
}

/** A block value that lists identifiers (`A1, A2`), as a list. */
export function idList(value: string | undefined): string[] {
  return [...new Set((value ?? '').split(/[,\s]+/).filter(Boolean))];
}

/**
 * An entity's block fields: `spec`'s, with `orcid`, `ror` and `openalex` taken from the identifiers
 * the thought carries, as comma-separated lists. The order is the current block's, then any new ones,
 * so a block written by hand or by a merge doesn't churn. While a merge is pending (a `merging` line),
 * the block's own IDs stay too: they're the merge's claim, attached once the duplicates are gone.
 * Fields the current block has and `spec` doesn't (`merging`, say) are kept, after spec's.
 */
export function entityFields(
  spec: Record<string, string | undefined>,
  current: Record<string, string>,
  attachments: Attachment[] | undefined,
  openalexPrefix?: string,
): Record<string, string | undefined> {
  const carried = identifiersOf(attachments, openalexPrefix);
  const pending = Boolean(current.merging);
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(spec)) {
    if (k === 'orcid' || k === 'ror' || k === 'openalex') {
      const block = idList(current[k]);
      const have = new Set(carried[k]);
      const list = [...new Set([...block.filter((x) => pending || have.has(x)), ...carried[k]])];
      out[k] = list.length ? list.join(', ') : v;
    } else out[k] = v ?? current[k];
  }
  for (const [k, v] of Object.entries(current)) if (!(k in out)) out[k] = v;
  return out;
}

/** The note's text below the pubkb block and its separator: the human's part. */
export function noteBelowBlock(note: string): string {
  const m = BLOCK.exec(note);
  const rest = m ? note.slice(m[0].length).replace(/^\s*\n/, '') : note;
  return rest.replace(SEPARATOR, '').trim();
}

function entityBlock(fields: Record<string, string | undefined>): string {
  return Object.entries(fields)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
}

/** Why pubkb made no Cites link between a work and `other`. */
export function sameWorkWarning(other: string): string {
  return `no Cites link with ${other}: the same title and a shared author, so most likely another record of this work. If it is, link them with pubkb_link_same_work.`;
}

export function arxivAbstractFile(abstract: string, arxivId: string | undefined): string {
  const source = arxivId ? `arXiv:${arxivId} (https://arxiv.org/abs/${arxivId})` : 'arXiv';
  return `${abstract}\n\n---\nAbstract from ${source}. arXiv's metadata, abstracts included, is released under CC0 1.0.\n`;
}

/** URL attachments match ignoring the scheme, a trailing slash and the host's letter case, as the API does. */
function normUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host.toLowerCase()}${u.pathname.replace(/\/$/, '')}${u.search}`;
  } catch {
    return url;
  }
}

function hasUrl(attachments: Attachment[] | undefined, url: string): boolean {
  const n = normUrl(url);
  return (attachments ?? []).some((a) => a.location && normUrl(a.location) === n);
}

/**
 * The link type a link should have, from the types of its two thoughts, or undefined when it fits
 * none (a tag or type link, or one of the human's own). Relation 1 makes B a child of A, 2 a parent.
 */
export function linkTypeFor(link: Link, typeOf: (thoughtId: string) => string | undefined, types: Record<TypeName, string>): LinkTypeName | undefined {
  if ((link.meaning ?? 1) !== 1) return undefined;
  const [ta, tb] = [typeOf(link.thoughtIdA), typeOf(link.thoughtIdB)];
  if (link.relation === Relation.Jump) return ta === types.Publication && tb === types.Publication ? 'Same work' : undefined;
  const [parent, child] = link.relation === Relation.Child ? [ta, tb] : link.relation === Relation.Parent ? [tb, ta] : [];
  if (child !== types.Publication) return undefined;
  return ({ [types.Person]: 'Authored', [types.Organization]: 'Affiliated', [types.Venue]: 'Published in', [types.Publication]: 'Cites' } as Record<string, LinkTypeName>)[
    parent ?? ''
  ];
}

/** The type of each thought in a graph, by ID. `activeType` stands in for an active thought whose type was just set. */
function typesInGraph(g: ThoughtGraph, activeType?: string): (id: string) => string | undefined {
  const m = new Map<string, string | undefined>();
  for (const t of [...(g.parents ?? []), ...(g.children ?? []), ...(g.jumps ?? [])]) m.set(t.id, t.typeId ?? undefined);
  m.set(g.activeThought.id, g.type?.id ?? g.activeThought.typeId ?? activeType);
  return (id) => m.get(id);
}

/** IDs of thoughts linked to this one as parent, child or jump (not its tags or type). */
function neighbours(g: ThoughtGraph): Set<string> {
  return new Set([...(g.parents ?? []), ...(g.children ?? []), ...(g.jumps ?? [])].map((t) => t.id));
}
