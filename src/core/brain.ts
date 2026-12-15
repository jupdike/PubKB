// Writes the library's metadata into the brain: Publication, Person,
// Organization and Venue thoughts, with their tags, links, notes and
// attachments. The schema is in docs/DATA-MODEL.md, "Brain schema".
//
// Every sync is create-or-upgrade and idempotent: a second run on an
// unchanged meta file writes nothing. Thoughts are found by ID (the meta
// file's brain.thoughtId) or by an identifier URL attached to them (OpenAlex,
// DOI, arXiv, ORCID, ROR), never by name. pubkb never renames a thought,
// never changes a type the human set, never touches a link the human made,
// and never edits a note below the pubkb block. The only links it removes are
// its own Status and Version tags, to change a status or a version: with tags,
// changing one means taking the old tag off.
//
// Links carry no name or type: the local API can't create link types yet
// (PLAN.md). Which link is which follows from the types of its two thoughts.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from './config.ts';
import { workParties } from './ingest.ts';
import { listMetaKeys, readMeta, type WorkMeta, writeMeta } from './meta.ts';
import type { OpenAlexClient } from './openalex.ts';
import { writeJsonAtomic } from './fsutil.ts';
import { normalizeOrcid } from './ids.ts';
import { type Attachment, Relation, type TheBrainClient, type Thought, type ThoughtGraph, ThoughtKind } from './thebrain.ts';
import { localWorkUrls, publicWorkUrls } from './urls.ts';

export const TYPES = ['Publication', 'Person', 'Organization', 'Venue'] as const;
export type TypeName = (typeof TYPES)[number];
export const BASE_TAGS = ['Verified', 'Resolved', 'Unresolved', 'Preprint', 'Published', 'Reprint', 'Journal', 'Conference'] as const;
/** A Publication's Version tags: which version the PDF on disk is. One at a time. */
export const VERSION_TAGS = { preprint: 'Preprint', published: 'Published', reprint: 'Reprint' } as const;
/** A Publication's Status tags, lowest first. Status only moves up on its own. */
export const STATUS_TAGS = ['Unresolved', 'Resolved', 'Verified'] as const;
export type StatusTag = (typeof STATUS_TAGS)[number];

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

export interface VerifyPersonResult {
  result: 'verified' | 'exists' | 'refused';
  thoughtId: string;
  orcid: string;
  reason?: string;
  /** The ORCIDs the thought carries, when one differs. */
  orcids?: string[];
  changes: string[];
}

export interface BrainWriterOptions {
  client: TheBrainClient;
  brainId: string;
  libraryDir: string;
  config: Pick<Config, 'port' | 'publicAbstracts'>;
  /** Fills in institutions for meta files written before they were recorded (a cached, free lookup). */
  openalex?: OpenAlexClient;
}

interface LibraryEntry {
  key: string;
  thoughtId?: string;
  references: string[];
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
    const identity = [
      ...[meta.key, ...(meta.aliases ?? [])].map((k) => `https://openalex.org/${k}`).filter((u) => /\/W\d+$/.test(u)),
      pub.doi,
      pub.arxiv,
      reprintDoi,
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
      // The identity URL first, so a crash before the meta write still leaves the thought findable.
      if (pub.openalex) await this.#c.addUrl(this.#b, id, pub.openalex, 'OpenAlex');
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
    const local = localWorkUrls(this.#config, meta.key);
    const aliasLocal = (meta.aliases ?? []).map((k) => localWorkUrls(this.#config, k));
    const urls: { name: string; url: string | undefined; also?: string[] }[] = [
      { name: 'PDF (local)', url: meta.pdf?.file ? local.pdf : undefined, also: aliasLocal.map((l) => l.pdf) },
      { name: 'Abstract (local)', url: meta.abstract?.file ? local.abstract : undefined, also: aliasLocal.map((l) => l.abstract) },
      { name: 'Text (local)', url: meta.text?.status === 'ok' ? local.text : undefined, also: aliasLocal.map((l) => l.text) },
      { name: 'DOI', url: pub.doi },
      { name: 'arXiv', url: pub.arxiv },
      { name: 'OpenAlex', url: pub.openalex },
      { name: 'DOI (reprint)', url: reprintDoi },
    ];
    for (const u of urls) {
      if (!u.url || [u.url, ...(u.also ?? [])].some((x) => hasUrl(graph.attachments, x))) continue;
      if (await this.#c.addUrl(this.#b, id, u.url, u.name)) changes.push(`attachment ${u.name}`);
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

    // Venue, people and organizations, each linked as a parent of the publication.
    const linkParent = async (parentId: string, what: string) => {
      if (near.has(parentId) || parentId === id) return;
      await this.#c.createLink(this.#b, { thoughtIdA: parentId, thoughtIdB: id!, relation: Relation.Child });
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
      if (vid) await linkParent(vid, `Venue ${meta.venue.name ?? meta.venue.openalex}`);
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
        { type: 'Person', name: a.name || a.openalex || a.orcid!, urls: personUrls, tags: a.orcid ? ['Verified'] : [], block: { orcid: a.orcid, openalex: a.openalex } },
        changes,
        warnings,
      );
      if (pid) await linkParent(pid, `Person ${a.name}`);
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
      if (oid) await linkParent(oid, `Organization ${inst?.name ?? iid}`);
    }

    // Cites: the cited work is the parent, the citing work its child. Both directions, so the
    // order in which papers arrive doesn't matter.
    const self = new Set([meta.key, ...(meta.aliases ?? [])]);
    for (const ref of meta.references ?? []) {
      if (self.has(ref)) continue;
      const rid = lib.get(ref)?.thoughtId ?? (await this.#findOne([`https://openalex.org/${ref}`])).id;
      if (rid && rid !== id) await linkParent(rid, `Cites ${ref}`);
    }
    const citing = new Map<string, string>();
    for (const e of lib.values()) {
      if (e.thoughtId && e.thoughtId !== id && e.references.some((r) => self.has(r))) citing.set(e.thoughtId, e.key);
    }
    for (const [cid, ckey] of citing) {
      if (near.has(cid)) continue;
      await this.#c.createLink(this.#b, { thoughtIdA: id, thoughtIdB: cid, relation: Relation.Child });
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
      if (await this.#c.addUrl(this.#b, id, u.url, u.name)) changes.push(`attachment ${u.name}`);
    }
    if (await this.#writeBlock(id, stubBlock(spec))) changes.push('note');

    // Cites, with the works the library has: the cited work is the parent.
    const lib = await this.#libraryIndex();
    const self = new Set(keys);
    const link = async (parent: string, child: string, what: string) => {
      const other = parent === id ? child : parent;
      if (near.has(other) || other === id) return;
      await this.#c.createLink(this.#b, { thoughtIdA: parent, thoughtIdB: child, relation: Relation.Child });
      near.add(other);
      changes.push(`link ${what}`);
    };
    for (const ref of spec.references ?? []) {
      const rid = lib.get(ref)?.thoughtId;
      if (rid) await link(rid, id, `Cites ${ref}`);
    }
    for (const e of new Set(lib.values())) {
      if (e.thoughtId && !self.has(e.key) && e.references.some((r) => self.has(r))) await link(id, e.thoughtId, `cited by ${e.key}`);
    }
    return { thoughtId: id, created, status: 'Resolved', changes, warnings };
  }

  /**
   * A `Same work` link: a jump between two Publication thoughts (links have no name or type yet).
   * Two thoughts can have only one link, and posting a pair that has one would change it, so a
   * pair already linked another way is left alone and reported.
   */
  async linkSameWork(a: string, b: string): Promise<{ result: 'linked' | 'exists' | 'refused'; reason?: string }> {
    if (a === b) return { result: 'refused', reason: 'both references name the same thought' };
    const types = await this.typeIds();
    const [ga, gb] = [await this.#c.getGraph(this.#b, a), await this.#c.getGraph(this.#b, b)];
    for (const g of [ga, gb]) {
      if (g.type?.id !== types.Publication) {
        return { result: 'refused', reason: `${g.activeThought.name ?? g.activeThought.id} (${g.activeThought.id}) isn't a Publication thought` };
      }
    }
    const existing =
      (ga.links ?? []).find((l) => (l.thoughtIdA === a && l.thoughtIdB === b) || (l.thoughtIdA === b && l.thoughtIdB === a)) ??
      (await this.#c.getLink(this.#b, a, b));
    if (existing?.relation === Relation.Jump) return { result: 'exists' };
    if (existing) {
      return {
        result: 'refused',
        reason: 'the two thoughts are already linked as parent and child (Cites, say), and TheBrain allows one link between two thoughts. pubkb leaves that link as it is.',
      };
    }
    await this.#c.createLink(this.#b, { thoughtIdA: a, thoughtIdB: b, relation: Relation.Jump });
    return { result: 'linked' };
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
    const fields = parseBlock(pubkbBlockOf(await this.#c.getNoteMarkdown(this.#b, id)) ?? '');
    delete fields.orcid;
    const block = entityBlock({ orcid, ...fields });
    if (await this.#writeBlock(id, block)) changes.push('note');
    return { ...base, result: changes.length ? 'verified' : 'exists', changes };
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
    for (const u of spec.urls) {
      const ids = found.get(u.url)!;
      if (!ids.includes(id)) {
        if (ids.length) {
          // This identifier belongs to another thought: two records of one person, say. The human decides.
          warnings.push(`${label}: ${u.url} is on another thought (${ids[0]}) as well`);
          continue;
        }
        if (await this.#c.addUrl(this.#b, id, u.url, u.name)) {
          if (!changed) changes.push(`${label}: attachment ${u.name}`);
          changed = true;
        }
      }
      this.#entityCache.set(normUrl(u.url), id);
    }
    // The block only follows a new thought or a new identifier: an unchanged person costs no note read.
    if (changed) await this.#writeBlock(id, entityBlock(spec.block));
    return id;
  }

  // ---- Notes ---------------------------------------------------------------

  /** Rewrites the pubkb block when it differs. Everything below it is left as it was. */
  async #writeBlock(id: string, block: string): Promise<boolean> {
    const current = await this.#c.getNoteMarkdown(this.#b, id);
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
      const entry: LibraryEntry = { key, thoughtId: m.brain?.thoughtId, references: m.references ?? [] };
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

  async #readRecord(): Promise<{ brainId?: string; types?: Partial<Record<TypeName, string>>; tags?: Record<string, string> }> {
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
  async #record(add: { types?: Record<string, string>; tags?: Record<string, string> }): Promise<void> {
    const r = await this.#readRecord();
    await writeJsonAtomic(this.#recordFile, {
      brainId: this.#b,
      types: { ...r.types, ...add.types },
      tags: { ...r.tags, ...add.tags },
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

function entityBlock(fields: Record<string, string | undefined>): string {
  return Object.entries(fields)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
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

/** IDs of thoughts linked to this one as parent, child or jump (not its tags or type). */
function neighbours(g: ThoughtGraph): Set<string> {
  return new Set([...(g.parents ?? []), ...(g.children ?? []), ...(g.jumps ?? [])].map((t) => t.id));
}
