# Data model

## Work keys

Every publication in the library has exactly one **work key**. It names the
files on disk and appears in local URLs.

| Case | Key | Example |
|---|---|---|
| Found in OpenAlex | the OpenAlex work ID | `W2741809807` |
| Not found in OpenAlex (tech report, thesis, etc.) | `PKB-` + 10 random [Crockford base32](https://www.crockford.com/base32.html) characters (`0-9`, `A-Z` without `I L O U`) | `PKB-7QH2M4XK9D` |

If a `PKB-` work is matched to OpenAlex later, its files are renamed to the
W-id and the old key is added to `aliases`. The server redirects the old key, so
URLs already stored in the brain keep working. `pubkb doctor` can optionally
rewrite those URLs in the brain.

**One key per work, not per version.** A preprint and its published version are
one work. If OpenAlex gives them separate W-ids, the key is the published
version's W-id and the preprint's W-id goes in `aliases`. If only the preprint
is known so far, its W-id is the key until the published version turns up. At
that point the files are renamed and the preprint's W-id becomes an alias, just
as with a `PKB-` key.

OpenAlex usually merges a preprint into its published work as one record (the
arXiv copy is then one of its locations), and nothing more is needed. Only when
the record found is `type: "preprint"` with no published location outside a
repository does pubkb look for a separate published version. It runs one title
search, which is cached. A candidate counts only if its normalized title is
identical, it shares an author, and it isn't a preprint itself. One candidate:
it becomes the key and the preprint's W-id an alias. Several (a conference and a
journal version, say): the human chooses. None: the preprint keeps the key.

When looking up a paper, identifiers are tried in this order: OpenAlex W-id →
DOI → arXiv ID (without its version number) → title search, only as a
fallback. Ingest accepts a title-search result only when it's the one result
whose full title is printed on the PDF's first page. Anything less certain goes
to the human (see "Ingest" below).

## On-disk layout

```
library/
├── ingest/              inbox — any filenames
│   └── review/          PDFs that couldn't be identified, each with a .md note of candidates
└── data/
    ├── pdf/<key>.pdf
    ├── text/<key>.txt   pdftotext -layout output
    ├── abstract/<key>.md
    ├── meta/<key>.json  source of truth for this work (below)
    └── cache/
        ├── openalex/    raw OpenAlex responses (below)
        └── arxiv/       raw arXiv API responses (below)
```

### `cache/openalex/`

Every OpenAlex lookup reads this cache first. Nothing in it expires; a lookup
can ask to refresh. Requests never contain the API key, which goes in a header.

| Path | Holds |
|---|---|
| `works/W….json`, `authors/A….json`, `sources/S….json` | One entity as the API returned it, with the request and when it was fetched |
| `ids/<kind>/<id>.json` | Which entity a DOI, arXiv ID, ORCID or merged OpenAlex ID names. A work's own DOI, its locations' DOIs and its arXiv ID are all indexed, so looking up a work by W-id also answers later lookups by any of those. |
| `queries/<hash>.json` | Title searches, keyed by request (path and query) |

A list result whose author list was cut short (`is_authors_truncated`) never
replaces a full record.

### `cache/arxiv/`

One file per paper, `<id>.json`, named by its arXiv ID without the version
(old-style slashes encoded: `hep-th%2F9711200.json`). It holds the request,
when it was fetched, the raw Atom XML, and the parsed entry: title, abstract,
v1 and latest dates, authors, DOI, journal reference and primary category. The
entry is `null` when arXiv doesn't know the ID, so that answer is cached too.
Nothing expires; a lookup can ask to refresh.

arXiv's terms allow one request every three seconds, on a single connection,
across all your machines. pubkb's client sends one request at a time and waits
3 s after each answer. Two pubkb processes calling arXiv at once (the MCP server
and the CLI, say) don't coordinate, so avoid running both ingests together.

### `meta/<key>.json`

```json
{
  "key": "W2626778328",
  "aliases": [],
  "status": "verified",
  "version": "preprint",
  "versionFrom": "arXiv stamp on page 1 (arXiv:1706.03762v7)",
  "identifiedBy": "arXiv stamp on page 1 (arXiv:1706.03762)",
  "ids": { "openalex": "W2626778328", "doi": "10.48550/arXiv.1706.03762", "arxiv": "1706.03762" },
  "title": "…",
  "year": 2017,
  "years": { "arxiv": 2017, "published": 2017 },
  "authors": [
    { "position": 1, "name": "…", "openalex": "A…", "orcid": "0000-…", "institutions": ["I…"] }
  ],
  "venue": { "openalex": "S…", "name": "…", "type": "conference" },
  "references": ["W…", "W…"],
  "pdf": { "file": "pdf/W2626778328.pdf", "sha256": "…", "source": "file:1706.03762v7.pdf", "addedAt": "…", "pages": 15 },
  "text": { "file": "text/W2626778328.txt", "status": "ok", "tool": "pdftotext -layout", "poppler": "26.04.0" },
  "abstract": { "file": "abstract/W2626778328.md", "source": "arxiv", "public": true },
  "brain": { "thoughtId": "…" },
  "discrepancies": ["arXiv v1 2017-06; NeurIPS proceedings 2017-12"]
}
```

A meta file's `key` must match its file name. Meta files are always written
atomically (a temporary file in the same folder, then a rename). Readers never
see half a file, and `pubkb serve` notices new aliases without a restart,
because every write changes the folder's modification time.

Fields worth explaining:

- `version`: which version the PDF on disk is, read from its first page. An
  arXiv stamp means `preprint`. The published version's DOI on page 1 (or in
  the PDF's metadata) means `published`. If OpenAlex knows only a preprint, the
  PDF is a `preprint`. Otherwise `version` is left out.
- `versionFrom`: how `version` was decided, or why it couldn't be.
- `identifiedBy`: how ingest identified the PDF. This is the identifier and where
  it was found, `title search ("…")`, or `--id …` when the human chose.
- `year`: the earliest of `years`. `years` can have `arxiv` (v1's date from
  the arXiv API), `preprint` (a separate preprint record, when there's no arXiv
  date) and `published`.
- `pdf.source`: a URL when one is known. A PDF from the inbox, or from a path
  given to `pubkb ingest`, gets `file:` plus its original file name, with no
  folder. Like `pdf.addedAt`, it's personal (PLAN.md, "Library metadata").
- `text`: has no `file`, and `status` is `"unavailable"`, when pdftotext
  found no usable text layer (a scanned PDF). There's no OCR.
- `abstract.source`: `arxiv` when the work has an arXiv ID, otherwise `pdf`
  (clipped from the text). `public` is true only for `arxiv` under
  `publicAbstracts: "arxiv-cc0"`.
- `venue`: the primary location's source, or a published location's, or the
  source of the location that carries the work's own DOI (OpenAlex doesn't
  always mark that one published). Never a repository such as arXiv.
- `discrepancies`: anything a human should know, such as dates that differ
  between versions, arXiv's title when it differs from OpenAlex's, a title
  matched only by its words, or a work identified by title alone. Dates are
  compared by year and month, but only by year when one is just a year:
  OpenAlex writes those as `YYYY-01-01`.

Resolved and Unresolved stubs (papers with no PDF) have no meta file. They exist
only in the brain, with their identifiers in the `pubkb` note block. A stub gets
a meta file when it's promoted to Verified.

## Ingest

`pubkb ingest [path]` and the `pubkb_ingest` MCP tool run one pipeline
(`src/core/ingest.ts`). The path can be a PDF or a folder; the default is the
inbox (not its `review/` folder). Each PDF gets one result:

| Result | Meaning |
|---|---|
| `added` | Filed under its key, with meta, text and abstract. |
| `replaced` | The published version replaced a preprint already in the library. The preprint's PDF is kept in `ingest/review/<key>-preprint-<sha8>.pdf` with a note. |
| `exists` | A meta file already records this SHA-256. Nothing changed, and the file stays where it was. |
| `review` | Moved to `ingest/review/` with a `.md` note giving the reason, the identifiers found and the candidates. Nothing in `data/` changed. |
| `error` | Not a PDF, an API failure, and so on. Nothing moved. |
| `upgraded` | Phase 4: a Resolved stub in the brain became Verified. |

**Identifying the PDF.** A PDF names many papers besides itself, so ingest reads
identifiers only from pages 1–2, stops at a References or Bibliography heading,
and tries them in this order:

1. arXiv's margin stamp on page 1 (`arXiv:1706.03762v7 [cs.CL] …`)
2. a DOI in the PDF's metadata (information dictionary or XMP)
3. DOIs, then `arXiv:` IDs, on page 1
4. DOIs, then `arXiv:` IDs, on page 2

Each is looked up in OpenAlex, which is free. The first one whose work's title
is printed on page 1 wins. For an arXiv stamp, arXiv's own title also counts,
because a published title can differ from the preprint's. If none of them
matches, ingest runs one title search ($0.001). It searches for the PDF's Title
field, or else the first title-like line of page 1, and accepts the result only
if exactly one result's full title is on page 1. One exception: a preprint
record and its published record that share an author count as one work. Then
`findPublishedVersion` applies the version policy above.

**To review** (CLAUDE.md, hard rule 6), and never to a `PKB-` key automatically:

- no identifier matched and the title search gave no single match
- no usable text layer, so the title can't be checked
- several published versions of a preprint
- the work is already in the library and this PDF isn't an upgrade (another
  arXiv revision, say)
- the work is filed under a key that's now an alias, which would need its files
  renamed (not built yet)

After deciding, the human runs `pubkb ingest <the PDF in review/> --id <W-id,
DOI or arXiv ID>`. The PDF and its note then leave `review/`.

**A second PDF of the same work** (same key, different SHA-256) replaces the
first only when it's an upgrade: the new PDF is the `published` version and the
one on disk is a `preprint`. Anything else goes to review.

**Order of writes.** The order is chosen so that a crash leaves nothing
half-done:

1. Copy the PDF to a temporary file beside `data/pdf/<key>.pdf` and check its
   hash. Then hard-link it into place, which fails rather than overwrite; where
   the file system has no hard links (exFAT), check, then rename. Copying works
   when the library is on another drive, and the source stays put until the
   end.
2. Write `data/text/<key>.txt` and `data/abstract/<key>.md` atomically.
3. Write `data/meta/<key>.json` atomically. This is the commit point: until it
   exists the work isn't in the library.
4. Remove the source, but only if it's in the inbox or in `review/`. A PDF
   elsewhere is copied and left where it was.

A crash before step 3 leaves files nothing points to, and running ingest again
reuses the PDF already in place if its bytes match. A file under the key with
different bytes and no meta file is never overwritten; ingest reports an
error. A crash between steps 3 and 4 leaves the PDF in the inbox, and the next
run reports `exists`.

## Local URL routes (`pubkb serve`)

The base is `http://localhost:<port>`, where `<port>` comes from
`pubkb.config.json` and never changes.

| Route | Returns |
|---|---|
| `/w/<key>` | A small HTML page with title, IDs, status, and links to everything below |
| `/w/<key>/pdf` | The PDF (`inline`, so it previews in the browser) |
| `/w/<key>/abstract` | The abstract as Markdown (`text/markdown`) |
| `/w/<key>/text` | The extracted text (`text/plain`) |
| `/w/<key>/meta` | The meta JSON |
| `/` | A list of every work in the library, by year |
| `/health` | `{"service": "pubkb"}`, so `pubkb doctor` can tell pubkb from anything else on the port |

An alias key returns a 301 redirect to the same route under the canonical key.
An unknown key, or a file the library doesn't have (no PDF yet, say), returns
404. Only `GET` and `HEAD` are allowed.

The server listens on `127.0.0.1` and `::1` only, so `localhost` works whichever
address it resolves to. It refuses (403) any request whose `Host` isn't
`localhost`, `127.0.0.1` or `[::1]`, so a web page can't read the library by
pointing its own domain at your machine (DNS rebinding).

## Brain schema

### Thought types

- **Publication** — named by its title.
- **Person** — named by display name.
- **Organization** — named by institution name.
- **Venue** — a journal or conference, named by its display name. Created only
  when there's an OpenAlex source ID, the same rule as for people. Repositories
  such as arXiv don't get a Venue thought.

### Tags

| Group | Tags | Meaning |
|---|---|---|
| Status (Publication) | `Verified`, `Resolved`, `Unresolved` | Verified: PDF on disk, matched to OpenAlex/arXiv, SHA-256 recorded. Resolved: has an OpenAlex ID or DOI, no PDF. Unresolved: raw citation string only. |
| Status (Person / Org) | `Verified` | Person: has a confirmed ORCID. Organization: has a ROR ID. |
| Version | `Preprint`, `Published` | Which version the on-disk PDF is. The thought itself stands for the work, both versions. |
| Venue type (Venue) | `Journal`, `Conference` | From the OpenAlex source type. |
| Year | `1936`, `2004`, … | The **earliest** public date (preprint, tech report or publication). Other dates go in `discrepancies` and the note. |

### Links

| Link type | Parent → child | Arrow reads | Notes |
|---|---|---|---|
| `Cites` | cited → citing | citing → cited | The arrow points from child to parent. Not one-way for now (see PLAN.md). |
| `Authored` | Person → Publication | Person → Publication | Author position recorded in the note's `pubkb` block. |
| `Affiliated` | Organization → Publication | Organization → Publication | Affiliations belong to authorships, not to people permanently. |
| `Published in` | Venue → Publication | Publication → Venue | The published version's venue. |
| `Same work` | jump | — | Rare: only when two versions really are separate works with separate thoughts (a tech report and a much-revised journal paper, say). A preprint and its published version share one thought instead. |
| `Member of` | Organization → Person | — | Optional, informational, can be many-to-one. |

Thought types, tags and link types are created by `pubkb init`. Their API
representation is to be checked against the TheBrain API docs
(<https://api.bra.in>).

### Notes: two owners

````markdown
```pubkb
key: W2626778328
status: verified
doi: 10.48550/arXiv.1706.03762
arxiv: 1706.03762
openalex: W2626778328
authors: A… (1), A… (2)
```

---
Anything below this line belongs to the human (or Cerebro). pubkb never edits it.
````

- **Person:** `orcid`, `openalex` (author ID).
- **Organization:** `ror`, `openalex` (institution ID).
- **Venue:** `openalex` (source ID), `issn_l` when there is one.

The `pubkb` block makes every identifier visible to TheBrain search, so an agent
can find a thought by DOI.

### Attachments (URLs) on Publication thoughts

Local (work only on the owner's machine): `PDF (local)`, `Abstract (local)`,
`Text (local)`, all built from the config port.

Public: `DOI` → `https://doi.org/<doi>`, `arXiv` → `https://arxiv.org/abs/<id>`,
`OpenAlex` → `https://openalex.org/<W-id>`.

### File attachment: the arXiv abstract

When `publicAbstracts` is `"arxiv-cc0"` and the abstract came from arXiv, it is
attached to the Publication thought as a text file, `abstract.md`, with a line
naming arXiv as the source and CC0 as the license. Abstracts from any other
source (publisher, OpenAlex, clipped from the PDF) are never attached; they stay
in the local library.

## Status lifecycle

```
Unresolved ──resolve──▶ Resolved ──ingest PDF──▶ Verified
     │                                              ▲
     └───────────── ingest PDF (resolves too) ──────┘
```

Status only moves upward automatically. Only the human moves it back down.
