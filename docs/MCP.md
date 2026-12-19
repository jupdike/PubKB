# MCP

This file is meant to be copied into other repos as well. It covers two MCP
servers:

| Server | Provided by | Used for |
|---|---|---|
| **pubkb** | this repo (`pubkb mcp`) | Adding papers, fan-out, frontier, reading abstracts and text from the local library |
| **TheBrain** | TheBrain's own MCP server | General browsing and editing of any open brain |

The pubkb server talks to TheBrain through its **local API**, not through the
TheBrain MCP server. Agents can use both servers side by side.

## Setup (Claude Code)

Register the server in any repo that should have access, with a project-scoped
`.mcp.json` and an absolute path. Node 22.18+ runs `src/cli.ts` as it is, so no
build is needed (or point at `dist/cli.js` after `npm run build`):

```json
{
  "mcpServers": {
    "pubkb": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/PubKB/src/cli.ts", "mcp"]
    }
  }
}
```

A `.mcp.json` with an absolute path is personal: don't commit it. In the PubKB
repo itself it's git-ignored. Or skip the file and run, once per repo:

```sh
claude mcp add --scope local pubkb -- node /ABSOLUTE/PATH/TO/PubKB/src/cli.ts mcp
```

Claude Code asks you to approve a project's `.mcp.json` servers the first time,
and loads them when a session starts, so start a new session after adding it.

`pubkb mcp` reads `pubkb.config.json`, `pubkb-brain.txt` and `.env` from the
PubKB repo, so the calling repo needs no keys of its own. Set up TheBrain's MCP
server by following TheBrain's documentation. The server speaks only the
protocol on stdout; its log lines go to stderr.

`pubkb serve` (the HTTP server) is a separate, long-running process. It's
needed for clicking local links in TheBrain, but **not** for the MCP tools,
which read the library directly.

## Tool contract

Every tool accepts a **work reference**: a work key, an OpenAlex W-id, a DOI,
`arXiv:<id>`, a HAL ID (`hal-00637048`, or a HAL URL), or a TheBrain thought ID. Tools return JSON and include
`thoughtId` and `key` when known. A stub (a work with no PDF) has no `key`.

A reference resolves through the library's meta files first: the key and its
aliases, the DOI, arXiv ID and HAL ID, `brain.thoughtId`, and DOIs and arXiv IDs the
OpenAlex cache maps to a W-id. Then through the brain: a thought ID directly,
anything else by the identifier URL attached to a thought (`https://openalex.org/W…`,
`https://doi.org/…`, `https://arxiv.org/abs/…`, `https://hal.science/…`). Never by name. Two works or
thoughts that match one reference are an error, not a guess. A thought that
isn't a Publication isn't a work.

Every result has a `usage` object: OpenAlex calls, cache hits and dollars spent;
arXiv calls; TheBrain reads and writes. The write tools run one at a time, so two
quick calls can't both make a thought.

### Read

| Tool | Args | Returns |
|---|---|---|
| `pubkb_find` | `query`, `status?`, `year?`, `limit?` (default 20) | Matching works. An identifier is looked up exactly (see above). Anything else is a title: it matches the library's titles (exact, containing the query, or containing all its words), then TheBrain's search adds stubs. That search lags new thoughts by up to 15 s, which the result's `note` says; a stub's identifier finds it at once. No OpenAlex calls. |
| `pubkb_get` | `work` | Meta (library works), status, tags, parents, children and jumps counts, local URLs (only for files the library has) and public URLs, and `pdfPath`. `garbled` (the mark: `at`, `by`, `note`) and a `note` when the human marked the text layer garbled: read the pages from `pdfPath` |
| `pubkb_read_abstract` | `work` | Abstract Markdown plus its `source` (`arxiv` or `pdf`), whether it's `public`, and `clippedBy` or `transcribed` when it was set by hand. For a stub with an arXiv ID, arXiv's abstract (cached in `data/cache/arxiv/`) |
| `pubkb_read_text` | `work`, `offset?`, `limit?` | A chunk of the extracted text, in characters (default 20 000, at most 100 000), with `nextOffset` (`null` at the end), the pages it spans, and `pdfPath` for page-image reading. Pages are separated by form feeds. A PDF with no usable text layer (scanned, or undecodable fonts) has `status: "unavailable"`, no text, and a note: read the pages from `pdfPath`, and file an abstract printed there with `pubkb_set_abstract` and `transcribed: "pages"`. A text layer the human marked garbled comes with `garbled` and a `note`: the text is returned, but read and quote the pages from `pdfPath` |
| `pubkb_references` | `work`, `status?` | Works this one cites, each with its status: `verified` (the library has it), `resolved` or `unresolved` (a stub's tag), or `absent`. Titles the library and the brain lack come from the OpenAlex cache, or one filter call per 100 W-ids ($0.0001). A stub's references come from its OpenAlex record (free) |
| `pubkb_cited_by` | `work`, `scope: "brain" \| "openalex"`, `limit` (required, 1–200) | Works citing this one. `brain`: its Publication children (free). `openalex`: one filter call ($0.0001), most cited first, cached; `count` is OpenAlex's total, which may be more than were returned |
| `pubkb_author_candidates` | `work?`, `position?`, `name?`, `limit?` (default 10, at most 25), `topWorks?` (default 3, at most 5; 0 skips them) | **Candidates only**, for the human to choose from: it never decides who a person is and writes nothing (a name never identifies a person; DATA-MODEL.md, "Finding thoughts"). Looks for the author of `work` at `position` (default: its one author without an OpenAlex author ID), by the name the work prints (`raw_author_name`), or for `name`. The work may be in the library, the brain, or only in OpenAlex; its authors come from its OpenAlex record (free), or a `PKB-` work's meta file. Each candidate: OpenAlex author ID, name and other names, ORCID, works and citation counts, last known institutions, top works, `sharedCoauthors` (the work's identified authors it has written with, and joint works), `onWork` (already that author of the work), `persons` (Person thoughts carrying its author ID or ORCID) and `library` (works listing it). One author search ($0.001), plus $0.0001 per candidate for top works and $0.0001 for shared co-authors, all cached. See DATA-MODEL.md, "Finding a person" |
| `pubkb_frontier` | `n?` (default 20, at most 100), `near?` | What to read next: every work cited by the library's Verified works that the library doesn't have, ranked by how many of them cite it (ties: OpenAlex's citation count, then the older work, then W-id). A work counts whether or not the brain has a stub for it, so the frontier needs no fan-out. Each has its `score`, the keys citing it, its `status` (`resolved` or `unresolved` stub, or `absent`) and open-access locations. `near` keeps only the works that work cites. Records come from the OpenAlex cache, or one filter call per 100 ($0.0001). Writes nothing |

### Write (idempotent, never destructive)

| Tool | Args | Does |
|---|---|---|
| `pubkb_ingest` | `path?` (file or folder; default: the inbox; a relative path is taken from the library folder), `id?` (the work, for a PDF in review), `reprintOf?` (only on the human's word: the one PDF reprints this work, which becomes its key; DATA-MODEL.md, "Reprints"), `new?` (only on the human's word: the one PDF is a work OpenAlex doesn't have, filed under a new `PKB-` key, with `year` (required, the human's), `title?` (default: the PDF's), `hal?` (HAL ID or URL), `version?` (`techreport`, `preprint` or `published`) and `authors?` (the human's, in order: OpenAlex author IDs or ORCIDs, never names); DATA-MODEL.md, "New works") | Full pipeline, the brain included. Returns one result per file: `added`, `replaced` (published PDF replaced a preprint, a reprint or a PDF of unknown version), `upgraded` (a Resolved stub became Verified), `exists`, `review` or `error`; the first four also say what was written to the brain, or why it couldn't be. See DATA-MODEL.md, "Ingest" |
| `pubkb_add` | `identifier` (DOI, arXiv ID, W-id, or title) | Creates a Resolved stub (DATA-MODEL.md, "Stubs"; no Cites link with another record of the same work, which `brain.warnings` names) and returns `openAccess`: where open-access copies are, best first. pubkb never downloads them. Result `created`, or `exists` (with the thought, and `key` if the library has it) when a thought or meta file already has the work. A title search ($0.001) returns `candidates` and creates nothing until one is chosen; so does a preprint with several published versions |
| `pubkb_expand_references` | `work`, `limit?` (default 10, at most 50), `only?` (W-ids), `write?` (default `false`) | **A preview unless `write` is true**: every stub is a paper the human may have to go and find. Lists the work's references, most cited first, each `in-library`, `exists` (the brain has a thought), `would-create`, `over-limit`, `ambiguous` or `missing` (no OpenAlex record). `limit` is how many works outside the library it covers, most cited first, stubs already in the brain included, so the same call twice makes nothing the second time. With `write`, makes Resolved stubs for those (`only` names the ones wanted) and links every reference the brain has as a parent of the work (`Cites`), giving an untyped link its type. A pair already linked another way (a `Same work` jump, or the reverse direction) is left alone: `link: "refused"`. A reference that is another record of the same work (same title, a shared author) is marked `sameWork` and gets no link: `link: "skipped"`. Never links the stubs to each other. Records: the OpenAlex cache, or $0.0001 per 100 |
| `pubkb_expand_cited_by` | `work`, `limit` (required, 1–50), `only?`, `write?` (default `false`) | The same, for the `limit` most cited works citing this one (one OpenAlex filter call, $0.0001, cached), as its children. `count` is OpenAlex's total. `only` must name works among those fetched |
| `pubkb_link_same_work` | `a`, `b`, `replaceCites?` (default `false`; only on the human's word) | `Same work` jump link (of the link type `Same work`) between two Publication thoughts. `linked`, `exists` (an untyped jump already there gets the type), `replaced` or `refused`: TheBrain allows one link between two thoughts, so a pair already linked as parent and child (Cites) keeps that link, unless `replaceCites` is true: then the Cites link (or a jump still typed Cites) becomes the Same work jump, changed in place, never deleted. A link the human gave another type is always refused. See DATA-MODEL.md, "Links" |
| `pubkb_mark_reprint` | `work`, `original` (W-id, DOI or arXiv ID) | Only on the human's word. Re-files a work already in the library as a reprint of `original`: its files move to the original's key, the old key becomes an alias (old local URLs redirect), and the thought gets the `Reprint` tag and the original's year. `refiled` or `unchanged`; refuses, changing nothing, when the library already has a PDF of the original. See DATA-MODEL.md, "Re-filing a reprint" |
| `pubkb_add_authors` | `work` (a `PKB-` work), `authors` (OpenAlex author IDs or ORCIDs, in order) | Only on the human's word. Adds authors to a `PKB-` work, after the ones it has: each is looked up in OpenAlex (free), recorded in the meta file and linked from its Person thought (`Authored`). A person the work already lists is skipped; `added`, or `unchanged` when all are. Nothing is removed or reordered. Refuses a work keyed by OpenAlex (its authors come from OpenAlex), a name, or an ID OpenAlex doesn't know. See DATA-MODEL.md, "New works" |
| `pubkb_set_abstract` | `work`, `text?`, `replace?`, `transcribed?` (`pages` or `human`) | Sets the abstract of a work in the library. Without `text`: arXiv's, when the work has an arXiv ID (it replaces one clipped from the PDF); otherwise the clipper runs again, unless the text layer is marked garbled (refused). With `text`: an abstract the agent clipped from `pubkb_read_text`, written only if the PDF's text has it word for word (case, spacing, punctuation and line-break hyphens aside), filed as `source: "pdf"`, `clippedBy: "hand"`, never public. With `text` and `transcribed`, only when the human marked the text layer garbled or the PDF has no text layer (`status: "unavailable"`, or a layer whose first pages have none of the words of the work's title nor of the transcription, which counts as none; no mark needed): transcribed from the page images (`pages`) or given by the human (`human`), filed as `transcribed` instead of `clippedBy`, never public. For a garbled layer, after a weak check: at least 75% of its distinct words of four letters or more must be words of pages 1–3 (`wordsFound` in the result). With no text layer there's nothing to check against: `unchecked: true` and a warning, and no `wordsFound` (`0` for a layer that counts as none). A text layer that's there and unmarked is refused `transcribed`. Never replaces arXiv's abstract; replaces an earlier abstract only with `replace`. `added`, `replaced` or `unchanged`. See DATA-MODEL.md, "Abstracts after ingest" |
| `pubkb_mark_garbled` | `work`, `note?`, `clear?` | **Only on the human's word**, never on the agent's own judgment of the text. Marks the work's PDF text layer garbled (a scan's poor OCR layer), recorded in the meta file as `text.garbled` with `at`, `by: "agent"` and the `note`; `clear` takes it off. The brain isn't written. `marked`, `cleared` or `unchanged` (a mark already there keeps its who and when). Refused for a stub and for text pdftotext already found unusable (which needs no mark for `transcribed`). See DATA-MODEL.md, "A garbled text layer" |
| `pubkb_chart` | `attach?` (default `true`), `refresh?` | Draws the citation chart (each dot a `brain://` link to its Publication thought) if the library changed (DATA-MODEL.md, "The citation chart") and attaches the URL of its page in `pubkb serve`, `http://localhost:<port>/chart` (interactive: the SVG inline with a hover script), to the Publication type thought as `Citation chart`: once, since adding it again changes nothing (`attachment.result`: `added`, `present`, `elsewhere`, or `moved` when an attachment of the bare SVG was repointed to the page, in place). The URL always serves the current chart, so the attachment is never replaced. Returns `url` (the page), `svg` (the bare SVG's URL), `file` (the SVG in the library), `drawn` (false: the cached chart was current), `renderedAt` and `stats` (works, isolated works, citations, skeleton citations, years, citations of a newer work). Needs Graphviz; no OpenAlex calls |
| `pubkb_verify_person` | `person` (thought ID or OpenAlex author ID, never a name), `orcid` | Records the ORCID as a URL attachment and in the note block, and tags the Person Verified. `refused`, changing nothing, when the thought already has a different ORCID, another thought has this one, or OpenAlex lists a different ORCID for the person's author ID (a free lookup) |
| `pubkb_merge_persons` | `keep` (thought ID or ORCID), `others?` (thought IDs), `ids?` (OpenAlex author IDs with no Person yet); never names | **Only on the human's word** that the Persons are one person (OpenAlex split them into several author records), never because two names match. Run twice, since pubkb deletes no thought. While `others` exist: checks they're all Persons with at most one ORCID between them, and that OpenAlex lists no other ORCID for their author IDs (free lookups); attaches every ORCID and author ID to `keep` and lists them in its note block with a `merging:` line; links `keep` to the others' works (`Authored`, the same type and arrow); returns `pending-delete` with `toDelete` (each thought's name, ORCID or `null`, author IDs and works, to tell namesakes apart) and `leftOnOthers` (the human's links, tags other than `Verified`, note text: moved by hand). The human deletes those thoughts in TheBrain; until then sync links no work to that person, since several thoughts carry its IDs. Then call it again (`keep` alone is enough): `merged`, and after that `unchanged`. `ids` are checked in OpenAlex and attached at once. `refused`, changing nothing, on two ORCIDs, an ID OpenAlex doesn't have, or an `ids` entry another Person carries (that's a merge). TheBrain's MCP server refuses to attach a URL another thought carries; pubkb's local API doesn't, which is how pass 1 can attach. See DATA-MODEL.md, "Merging Persons" |

## Snippet for other repos' CLAUDE.md

```markdown
## Bibliography (PubKB)

This project's bibliography lives in PubKB (a TheBrain brain plus a local PDF
library), reached through the `pubkb` MCP server. Don't keep bibliographic
entries in Markdown files here.

- Refer to papers by PubKB key (e.g. `W2741809807`) or DOI in notes and code comments.
- To read a paper: `pubkb_read_abstract`, then `pubkb_read_text`. When the math
  needs to be read accurately, open the returned `pdfPath` directly.
- To add a paper the human has downloaded: `pubkb_ingest` with its path.
- A work ingest left without an abstract: `pubkb_set_abstract` with no text
  (arXiv's, if it has an arXiv ID), else with the abstract copied word for
  word from `pubkb_read_text`.
- When `pubkb_get` or `pubkb_read_text` says `garbled`, the human has marked
  the PDF's text layer unreliable: read the pages from `pdfPath` instead. Only
  the human decides that a text layer is garbled (`pubkb_mark_garbled`).
- When the text is garbled, or `pubkb_read_text` says `status: "unavailable"`
  (no text layer), an abstract can still be filed: transcribe it from the
  pages exactly as printed and pass it to `pubkb_set_abstract` with
  `transcribed: "pages"`. Never paraphrase or fill gaps.
- To suggest reading: `pubkb_frontier` with `near` set to the relevant work.
- `pubkb_expand_references` and `pubkb_expand_cited_by` only preview unless
  given `write: true`. Don't write without the human's say-so.
- Never download PDFs yourself. Report open-access locations to the human.
- An author OpenAlex lists without an ID: `pubkb_author_candidates`, then let
  the human pick. Never choose a person by name yourself.
- One person as several Person thoughts: `pubkb_merge_persons`, only when the
  human says they're one person. It returns `pending-delete` and the thoughts
  for the human to delete in TheBrain; after that, call it again to finish.
```
