# Data model

## Work keys

Every publication in the library has exactly one **work key**. It names the
files on disk and appears in local URLs.

| Case | Key | Example |
|---|---|---|
| Found in OpenAlex | the OpenAlex work ID | `W2741809807` |
| Not found in OpenAlex (tech report, thesis, etc.), on the human's word | `PKB-` + 10 random [Crockford base32](https://www.crockford.com/base32.html) characters (`0-9`, `A-Z` without `I L O U`) | `PKB-7QH2M4XK9D` |

A `PKB-` key is minted only when the human says the work isn't in OpenAlex
(`pubkb ingest <pdf> --new`; see "New works" below), never by ingest on its
own. It's random, and checked against every key, alias and leftover PDF the
library has.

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

**Reprints.** A reprint (a paper published again in an anthology, say) is one
work with its original, too, but OpenAlex keeps the two as separate records and
nothing links them, so pubkb never decides this on its own: the human says so.
The key is the original's W-id, and the reprint's W-id goes in `aliases`. The
meta file's `version` is `reprint`, and its `reprint` field names the record
the PDF on disk is (its W-id, DOI, year and venue), because its page numbers
aren't the ones people cite. `ids`, `venue` and the authors are the
original's; `years` has both dates, so `year` is the original's.

- A new PDF: `pubkb ingest <pdf> --id <the reprint's record> --reprint-of <the original>`.
- A work already filed under the reprint's W-id: `pubkb reprint <key> --of
  <the original>` (MCP: `pubkb_mark_reprint`) re-files it. See "Re-filing a
  reprint" below.

Either refuses, changing nothing, when the original is the PDF's own record or
only a preprint, or when the library already has a PDF of the original.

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
    ├── brain.json       IDs of the types, tags and link types pubkb uses in the brain (see "Writing the brain")
    ├── chart/           citations.svg, the citation chart, and citations.json, what it was drawn from (see "The citation chart")
    └── cache/
        ├── openalex/    raw OpenAlex responses (below)
        ├── arxiv/       raw arXiv API responses (below)
        └── orcid/       names from ORCID's public API (see "Surnames")
```

### `cache/openalex/`

Every OpenAlex lookup reads this cache first. Nothing in it expires; a lookup
can ask to refresh. Requests never contain the API key, which goes in a header.

| Path | Holds |
|---|---|
| `works/W….json`, `authors/A….json`, `sources/S….json` | One entity as the API returned it, with the request and when it was fetched |
| `ids/<kind>/<id>.json` | Which entity a DOI, arXiv ID, ORCID or merged OpenAlex ID names. A work's own DOI, its locations' DOIs and its arXiv ID are all indexed, so looking up a work by W-id also answers later lookups by any of those. |
| `queries/<hash>.json` | List and search responses (title and author searches, filters), keyed by request (path and query). An author search also caches each author under `authors/` |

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
  "reprint": { "openalex": "W…", "doi": "…", "year": 2007, "venue": "…" },
  "identifiedBy": "arXiv stamp on page 1 (arXiv:1706.03762)",
  "ids": { "openalex": "W2626778328", "doi": "10.48550/arXiv.1706.03762", "arxiv": "1706.03762", "hal": "hal-…" },
  "title": "…",
  "year": 2017,
  "years": { "arxiv": 2017, "published": 2017 },
  "authors": [
    { "position": 1, "name": "…", "surname": "…", "surnameFrom": "orcid", "openalex": "A…", "orcid": "0000-…", "institutions": ["I…"] }
  ],
  "institutions": { "I…": { "name": "…", "ror": "0…" } },
  "venue": { "openalex": "S…", "name": "…", "type": "conference", "issn_l": "…" },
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
  PDF is a `preprint`. `reprint` only when the human said so (see
  "Reprints"), and `techreport` likewise (see "New works"). Otherwise
  `version` is left out.
- `versionFrom`: how `version` was decided, or why it couldn't be.
- `reprint`: only when `version` is `reprint`. The record the PDF on disk is;
  its W-id is also in `aliases`.
- `identifiedBy`: how ingest identified the PDF. This is the identifier and where
  it was found, `title search ("…")`, or `--id …` when the human chose.
- `authors[].surname`: the author's family name, from ORCID
  (`surnameFrom: "orcid"`) or guessed from `name` (`"guess"`). See "Surnames".
- `ids.hal`: a HAL ID without its version (`hal-00637048`), for a work HAL
  has. Only a new work's, from the human, so far: OpenAlex lists HAL copies as
  locations, not as IDs.
- `year`: the earliest of `years`. `years` can have `arxiv` (v1's date from
  the arXiv API), `preprint` (a separate preprint record, when there's no arXiv
  date), `published` and `reprint`. A new work's `years` has the human's year
  under its version (`techreport`), and is empty when no version was given.
- `pdf.source`: a URL when one is known. A PDF from the inbox, or from a path
  given to `pubkb ingest`, gets `file:` plus its original file name, with no
  folder. Like `pdf.addedAt`, it's personal (PLAN.md, "Library metadata").
- `text`: has no `file`, and `status` is `"unavailable"`, when pdftotext
  found no usable text layer: a scanned PDF, or fonts it can't decode
  (the text is letters that don't form words). There's no OCR.
- `text.garbled`: `{ "at": "<ISO 8601>", "by": "human" | "agent", "note":
  "…" }`, only on the human's word that the text layer is there but wrong (a
  scan's poor OCR layer). `by` is who recorded it: the human at the shell, or
  an agent through MCP on the human's say-so. See "A garbled text layer".
- `abstract.source`: `arxiv` when the work has an arXiv ID, otherwise `pdf`
  (clipped from the text). `public` is true only for `arxiv` under
  `publicAbstracts: "arxiv-cc0"`. `clippedBy: "hand"` marks a `pdf` abstract
  clipped by the human or an agent rather than by pubkb, and found in the text
  word for word. `transcribed` marks one that isn't in the text because the
  text layer is garbled or missing: `"pages"` when an agent transcribed it
  from the PDF's page images, `"human"` when the human gave it (see
  "Abstracts after ingest").
- `venue`: the primary location's source, or a published location's, or the
  source of the location that carries the work's own DOI (OpenAlex doesn't
  always mark that one published). Never a repository such as arXiv.
- `discrepancies`: anything a human should know, such as dates that differ
  between versions, arXiv's title when it differs from OpenAlex's, a title
  matched only by its words, or a work identified by title alone. Dates are
  compared by year and month, but only by year when one is just a year:
  OpenAlex writes those as `YYYY-01-01`.

- `institutions`: the names and ROR IDs of the institutions in
  `authors[].institutions`, so that Organization thoughts can be made from
  the meta file alone. `pubkb sync` fills it in for meta files written before
  it existed (from the cached OpenAlex record).
- `authorsFrom`: `PKB-` works only. Where `authors` came from: the human's
  word (OpenAlex author IDs or ORCIDs; "New works").
- `brain.thoughtId`: the Publication thought, written by `pubkb sync` (and by
  ingest) right after the thought is created. Like `pdf.source`, it's personal.

Resolved and Unresolved stubs (papers with no PDF) have no meta file. They exist
only in the brain, with their identifiers in the `pubkb` note block and as URL
attachments (see "Stubs" below). A stub gets a meta file when its PDF is
ingested, which promotes it to Verified.

## Ingest

`pubkb ingest [path]` and the `pubkb_ingest` MCP tool run one pipeline
(`src/core/ingest.ts`). The path can be a PDF or a folder; the default is the
inbox (not its `review/` folder). Each PDF gets one result:

| Result | Meaning |
|---|---|
| `added` | Filed under its key, with meta, text and abstract. |
| `replaced` | The published version replaced a preprint, a reprint, or a PDF of unknown version (an extended abstract, say), already in the library. The old PDF is kept in `ingest/review/<key>-<version>-<sha8>.pdf` (`previous` when its version is unknown) with a note. |
| `exists` | A meta file already records this SHA-256. The library is unchanged, and the file stays where it was. |
| `review` | Moved to `ingest/review/` with a `.md` note giving the reason, the identifiers found and the candidates. Nothing in `data/` changed. |
| `error` | Not a PDF, an API failure, and so on. Nothing moved. |
| `upgraded` | Added to the library, as for `added`, and the brain already had a Resolved (or Unresolved) stub for the work: that thought became Verified. Its Status tag changed, and nothing else about it did. |

`added`, `replaced` and `exists` are then written to the brain (see "Writing
the brain"), and the result says what changed there or why it couldn't. The
brain comes after the library's commit point, so a brain that's closed or
refuses a write loses nothing: `pubkb sync`, or the next ingest of the same
PDF, finishes the job. `pubkb ingest --no-brain` skips the brain.

**Identifying the PDF.** A PDF names many papers besides itself, so ingest reads
identifiers only from pages 1–2, stops at a References or Bibliography heading,
and tries them in this order:

1. arXiv's margin stamp on page 1 (`arXiv:1706.03762v7 [cs.CL] …`)
2. a DOI in the PDF's metadata (information dictionary or XMP)
3. DOIs, then `arXiv:` IDs, on page 1
4. DOIs, then `arXiv:` IDs, on page 2

Each is looked up in OpenAlex, which is free. The first one whose work's title
is printed on page 1 wins. For an arXiv stamp, arXiv's own title also counts,
because a published title can differ from the preprint's. arXiv's margin stamp
in its own form (alone on its line, with the category and the date:
`arXiv:1304.1309v2 [cs.LO] 5 Apr 2013`) needs no title at all: arXiv prints it
only on the paper it belongs to, so it identifies a translation, or a title in
another script, that no record's title matches. The meta file's
`discrepancies` says so. A stamp-like reference (`arXiv:1304.1309 [cs.LO],
2013.`) still has to match the title. If none of them
matches, ingest runs one title search ($0.001). It searches for the PDF's Title
field, or else the first title-like line of page 1 (with any following lines
that start in lower case, for a title broken across lines), and accepts the
result only if exactly one result's full title is on page 1. Letter-spaced
words ("P r o g r a m m i n g", common in OCR'd scans) are closed up before
either step. When some results' titles are the searched title itself, only
those count: a title merely quoted in the page's text doesn't. One exception: a preprint
record and its published record that share an author count as one work. Then
`findPublishedVersion` applies the version policy above.

**To review** (CLAUDE.md, hard rule 6), and never to a `PKB-` key automatically:

- no identifier matched and the title search gave no single match (or gave the
  wrong one: then the human chooses `--id` or `--new`)
- no usable text layer, so the title can't be checked
- several published versions of a preprint
- the work is already in the library and this PDF isn't an upgrade (another
  arXiv revision, say)
- the work is filed under a key that's now an alias, which would need its files
  renamed (not built yet)

After deciding, the human runs `pubkb ingest <the PDF in review/> --id <W-id,
DOI or arXiv ID>`, or `--new` for a work OpenAlex doesn't have (below). The PDF
and its note then leave `review/`.

## New works

`pubkb ingest <pdf> --new --year <yyyy> [--title <t>] [--hal <id>] [--version
techreport|preprint|published] [--author <A-id|ORCID>]…` (MCP: `pubkb_ingest`
with `new: true`) files
one PDF as a work OpenAlex doesn't have: a tech report, a thesis, the long
version of a conference paper. It's the human's word, so nothing is looked up:

- The key is a freshly minted `PKB-` key.
- `year` is required and is the human's. `title` defaults to the PDF's Title
  field, or else the title read from page 1, and `discrepancies` says so (and
  says when the title isn't on page 1).
- `hal` takes a HAL ID or URL (`hal-00637048`, `https://hal.science/hal-00637048v1`).
  The meta file records the ID without its version, in `ids.hal`; the version
  the human named goes in `identifiedBy` and `versionFrom`. A HAL ID the
  library already files is an error, and nothing moves.
- `version`: `techreport` (the `Tech report` tag), `preprint` or `published`.
- `authors`: only the ones the human names, in order, each by OpenAlex author
  ID or ORCID, never by name (CLAUDE.md, rules 6 and 7). Each is looked up in
  OpenAlex (a free singleton, cached) for the person's name and other ID,
  before anything is written: a name, an ID OpenAlex doesn't know, an ORCID
  whose OpenAlex author lists another one, or one person named twice is an
  error, and nothing moves. They become Person thoughts linked `Authored`, as
  for any work. `authorsFrom` records that they're the human's word. No
  `institutions`: an author's affiliation at the time isn't known.
- No references or venue: without an OpenAlex record of the work there are no
  IDs for them. The abstract, if one is clipped, comes from the PDF.
- The same PDF again (same SHA-256) is `exists`, as for any PDF.

**Adding authors later.** `pubkb authors <work> --author <A-id|ORCID>…` (MCP:
`pubkb_add_authors`), on the human's word, adds authors to a `PKB-` work
already filed (named by its key or HAL ID), after the ones it has: a person it
already lists (same OpenAlex ID or ORCID) is skipped, and nothing is removed or
reordered. The meta file is written, then the brain synced. All of them already
there: `unchanged`. A work keyed by OpenAlex is refused: its authors come from
OpenAlex.

The writes are those of any ingest, in the same order. A crash before the meta
file leaves a PDF under a key nothing points to; the next run mints another
key, and never reuses that one. To say the new work is another version of a
work in OpenAlex, link the two with `pubkb_link_same_work`.

**A second PDF of the same work** (same key, different SHA-256) replaces the
first only when it's an upgrade: the new PDF is the `published` version and the
one on disk is a `preprint`, a `reprint` or of unknown version. Anything else
goes to review.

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

## Re-filing a reprint

`pubkb reprint <work> --of <original>` and `pubkb_mark_reprint` move a work's
files from its key (the reprint's W-id) to the original's, and record the old
key as an alias, which `pubkb serve` redirects. Its brain thought, PDF hash and
`pdf.addedAt` carry over. The order of writes:

1. Hard-link (or copy, where there are no hard links) the `data/pdf`, `text`
   and `abstract` files to the new key. Nothing points to them yet.
2. Write `data/meta/<original>.json`, with the old key among its aliases. This
   is the commit point.
3. Remove `data/meta/<old>.json`, then the old files.

A crash between 2 and 3 leaves both meta files; running the command again
finishes step 3. Then it syncs the thought: `Reprint` and the original's year
go on, along with the original's DOI and OpenAlex URLs. The Year tag the work
had stays (pubkb removes only Status and Version tags), and so does a link to
the reprint's venue: the human takes those off if they want. Local URLs already
attached under the old key keep working through the redirect, so sync doesn't
attach them again under the new key.

## Abstracts after ingest

Ingest can leave a work without an abstract, or with a clipping where arXiv's
should be: arXiv's API can time out (ingest then clips from the PDF, with a
warning), and the clipper needs an "Abstract" heading, which some papers
(EPTCS's, among others) don't have. `pubkb abstract <work>` and
`pubkb_set_abstract` fill the gap:

- With no text: arXiv's abstract when the work has an arXiv ID. It replaces an
  abstract clipped from the PDF, and is attached to the thought as
  `abstract.md` under `publicAbstracts: "arxiv-cc0"`. Without an arXiv ID the
  clipper runs again on the PDF. A work that already has an abstract is
  `unchanged`.
- With text (`--text`, `--file`, or the tool's `text`): an abstract clipped by
  hand from the work's extracted text. It is written only if it is in the
  PDF's text word for word, comparing letters and digits alone (Unicode
  compatibility-normalized, lower case), so spacing, punctuation, line breaks
  and the hyphens that split words across lines don't matter. The stored text
  is tried first, then pages 1–3 in reading order; lines that are nothing but
  arXiv's margin stamp are dropped. It is filed with `source: "pdf"` and
  `clippedBy: "hand"`, and is never public. It never replaces arXiv's abstract,
  and replaces an earlier clipping only with `--replace` (`replace: true`).
- With text and `--transcribed pages|human` (`transcribed`), only for a work
  whose text layer the human marked garbled (next section), or whose PDF has
  no text layer at all (`text.status: "unavailable"`, pdftotext's own
  finding, so no mark is needed): an abstract transcribed from the page
  images by an agent reading `pdfPath` (`pages`), or given by the human
  (`human`). It can't be in the text word for word, so it's filed with
  `source: "pdf"` and `transcribed` (never `clippedBy`), and is never public;
  arXiv's abstract and `replace` work as for a clipping. Without
  `transcribed` the word-for-word check runs as usual, and its refusal
  mentions `transcribed` when the layer is marked; with no text layer, text
  without `transcribed` is refused, pointing to it. A work whose text layer
  is there and unmarked is refused `transcribed`, unless the layer has none
  of the page's words (below).

A transcribed abstract still gets a weak check: at least 75% of its distinct
words of four letters or more must be words of pages 1–3 (the stored text's
and in reading order, with words hyphenated across lines joined); the result
reports the share as `wordsFound`. On the first case, a scan of a POPL '98
paper (W2092727913), a clean transcription scored 0.97, another abstract from
the same field 0.48, and an unrelated one 0.09. So the check catches an
abstract of the wrong paper (easy with several PDFs open) or one made up from
nothing; it doesn't catch a paraphrase, which shares most of the words. The
word-for-word rule is what stops paraphrases for clippings; for a
transcription that rests on the agent and the human, which is why only the
human can mark a text layer garbled. OCR so poor that a quarter of the words
are wrong fails the check too: that calls for new OCR, not a looser check.

A PDF with no text layer leaves nothing to check a transcription against, so
none is made: the result has no `wordsFound`, says `unchecked: true`, and
warns that the abstract rests on the transcription alone. pubkb doesn't
pretend to verify it. (First case: W134510267, van Emde Boas, *Machine Models
and Simulations*, filed with a scan of the 1988 ITLI draft.)

A text layer with none of the page's words counts as no text layer. Fonts
whose glyphs decode to the wrong letters can form word-like tokens that pass
ingest's test (`text.status: "ok"`), yet carry none of the paper's words. The
words pubkb knows are on the page are its title's (from OpenAlex, or the
human's) and the transcription's: when the first three pages (stored text and
reading order) have none of either's words of four letters or more, the layer
is called *pageless*, and `transcribed` is taken without a mark, as for no
text layer: `unchecked: true`, `wordsFound: 0`, and a warning that says why.
The title is what makes this safe. Another paper's abstract can share no
words with a real layer's first pages (short, synthetic ones), but a real
layer has the title on page 1, so it never counts as pageless. A title with no
word of four letters or more, or a PDF pdftotext can't read now, leaves the
layer as it is, and the refusals stand. A clipping without `transcribed` that
isn't in a pageless layer is refused with a pointer to `transcribed`. Nothing
is recorded: `text.status` stays `"ok"`, and the judgment is made again on each
call.

The abstract file is written first, then the meta file (the commit point),
then the brain. When a published PDF replaces a work's PDF and ingest finds no
abstract in it, an abstract clipped or transcribed by hand is kept, with its
provenance and a warning.

## A garbled text layer

pdftotext tells pubkb whether a PDF has a text layer, not whether it's right.
A scan's OCR layer can read "L&y's" for Lévy's and "/%rekction" for
β-reduction, and interleave the columns: ingest calls that text `ok`, and
clips a garbled abstract from it. Only the human says when this is so:
`pubkb garbled <work> [--note <why>]` or `pubkb_mark_garbled` (on the human's
word; an agent never marks a text layer on its own judgment of it). It records
`text.garbled` in the meta file with when, who recorded it and the note, and
writes nothing to the brain. `--clear` (`clear: true`) takes it off.
Marking a work already marked changes nothing and keeps the first mark.

While a text layer is marked:

- `pubkb_get` and `pubkb_read_text` report `garbled` with a note: read the
  page images (`pdfPath`), not the text, which is still returned. The
  `/w/<key>` page says so too.
- `pubkb abstract` with no text won't clip from it (arXiv's abstract is still
  fetched for a work with an arXiv ID).
- `pubkb abstract --transcribed` takes an abstract that isn't in the text
  (see "Abstracts after ingest"). So does a PDF with no text layer, without
  a mark.

The mark belongs to the PDF on disk. A PDF that replaces it starts unmarked,
with a warning to mark it too if it's garbled as well; re-filing a work as a
reprint keeps it (the PDF is the same). A text layer pdftotext found unusable
(`status: "unavailable"`) can't be marked: there's no text to distrust, and
`--transcribed` already works for it.

## Surnames

OpenAlex gives an author's display name, not its parts, and a name alone can't
say that Simon Peyton Jones's family name is "Peyton Jones" while Robert Endre
Tarjan's is "Tarjan". ORCID records the split. So every author in a meta file
gets a `surname`, with `surnameFrom` saying where it came from:

- `orcid`: the `family-name` of the author's ORCID record, from ORCID's public
  API (`https://pub.orcid.org/v3.0/<orcid>/personal-details`, no key needed).
  When the display name contains it (letter case and accents aside), it's
  spelled as the name spells it: some records are typed in lower case
  ("asperti") or without accents ("Simon" for Janoš Šimon).
- `guess`: no ORCID, or its record keeps the name private. The guess is the
  last word of `name`, or from its first particle on ("van Emde Boas", "Dal
  Lago"), with a "Jr." or "III" set aside. "Family, Given" gives what's before
  the comma.

Every ORCID answer is cached in `data/cache/orcid/<orcid>.json` and read before
any call, a missing record (404) included; an answer that never came (ORCID
unreachable) isn't cached. Requests go one at a time, at least 200 ms apart, far
below ORCID's limit of 24 a second.

Ingest, `--new`, `pubkb authors` and `pubkb reprint` fill in surnames as they
write a meta file. A surname ORCID gave is kept if ORCID can't be asked on a
later rewrite. `pubkb surnames` fills in the whole library (only the meta files
that change are rewritten), then writes each person's surname into their Person
thought's block, once per person. It's safe to repeat, and run again it turns a
guess into ORCID's surname once the record shows one. `pubkb doctor` counts the
authors still without one.

**Person names sort by surname.** A Person thought is named with the given
names in parentheses before the surname: "(Simon) Peyton Jones", "(Robert
Endre) Tarjan", "(Guy L.) Steele Jr.", so TheBrain's alphabetical lists sort
people by surname. Sync names a new Person so. `pubkb surnames` renames an
older one, but only while its name is still one of the display names the
library has for that person, the name pubkb gave it; a name in that form
already is left as it is (so a second run renames nothing), and a name the
human chose is reported and left alone. A name with no given names before the
surname ("Plato") stays as it is.

A surname is for display and sorting (the chart's labels, say). It never
identifies anyone: people are still told apart only by ORCID or OpenAlex author
ID (CLAUDE.md, rule 7).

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
| `/chart` | The citation chart's page (below): the SVG inline, scaled to the window, with `/chart/hover.js` for the hover |
| `/chart/citations.svg` | The citation chart as an SVG, drawn again whenever a meta file has changed |
| `/chart/hover.js` | The page's script: shows a work's dashed citations while the pointer is on its dot |
| `/health` | `{"service": "pubkb"}`, so `pubkb doctor` can tell pubkb from anything else on the port |

An alias key returns a 301 redirect to the same route under the canonical key.
An unknown key, or a file the library doesn't have (no PDF yet, say), returns
404. Only `GET` and `HEAD` are allowed.

The server listens on `127.0.0.1` and `::1` only, so `localhost` works whichever
address it resolves to. It refuses (403) any request whose `Host` isn't
`localhost`, `127.0.0.1` or `[::1]`, so a web page can't read the library by
pointing its own domain at your machine (DNS rebinding).

## The citation chart

`pubkb chart`, the MCP tool `pubkb_chart`, and `pubkb serve` at `/chart` (a
page) and `/chart/citations.svg` draw the library's citations as an SVG:

- **Dots.** One per work. A dot's diameter grows with the square of its share
  of the most-cited work's citations (counting citations from library works
  only), so a handful of hubs stand out and the rest stay small. Works with no
  citations to or from the others are hollow (filled white, so they take hover
  and clicks like the rest), in a row of their own below.
- **The ring.** Each year with a linked work has a fixed point on an open
  ring, clockwise from the top, oldest first, at equal distances: empty years
  take no room. A work is pulled toward its year's point by a spring, and
  toward the works it cites and is cited by, divided by the square root of its
  number of citations so a hub isn't dragged off its year. Works near each
  other push apart. The layout is seeded, so the same library always gives the
  same chart.
- **Arrows.** From the citing work to the cited one. The thick ones are the
  skeleton, the transitive reduction: A → C is left out of it when A reaches C
  through other citations. The rest are dashed. In the SVG they're hidden until
  the pointer is on one of their two dots. The page does that with a small
  script (`/chart/hover.js`): in TheBrain's content pane, the SVG with CSS
  `:has` alone didn't react to the pointer. The bare SVG does it with `:has`,
  where it's opened directly in a browser. The PDF and PNG show them all. A citation of a newer work is red.
- **Hover.** A dot's tooltip is its first author's surname, with "et al." when
  there are more (see "Surnames"), then the year, title, key and how many
  library works cite it.
- **Click.** A dot is a link to its Publication thought (`brain.thoughtId` in
  the meta file), as a `brain://` link: `brain://api.thebrain.com/<brain>/<thought>/<Name>`,
  where `<brain>` and `<thought>` are the GUIDs' 16 bytes in .NET's order (the
  first three groups little-endian), in base64url, and `<Name>` is the title in
  CamelCase, as TheBrain writes them. In TheBrain's content pane a click opens
  the thought; in a browser, the app.

Graphviz's `neato` draws it, with every position given (`neato -n2`); pubkb
computes the layout. `neato` is looked for on `PATH`, then in
`/opt/homebrew/bin`, `/usr/local/bin` and `/usr/bin`, since launchd starts
`pubkb serve` with a minimal `PATH`. The SVG is kept in `data/chart/citations.svg`, with
`citations.json` holding a SHA-256 of every meta file (and the brain ID and the
chart's version) it was drawn from, so it's drawn again only when the library changes. `pubkb
chart --out <file>` also writes it elsewhere, as SVG, PDF or PNG.

`pubkb_chart` attaches the page's local URL (`/chart`) to the Publication type
thought, once, as `Citation chart`. That URL always serves the current chart,
so nothing in the brain is ever replaced. The page runs only its own script
(`script-src 'self'`). A `Citation chart` attachment that still points at the
bare SVG (as the first version attached it) is moved to the page in place,
with the local API's attachment `PATCH` of `/location`.

## Brain schema

### Thought types

- **Publication** — named by its title.
- **Person** — named by display name, with the given names in parentheses
  before the surname to sort by it: "(Simon) Peyton Jones" (see "Surnames").
- **Organization** — named by institution name.
- **Venue** — a journal or conference, named by its display name. Created only
  when there's an OpenAlex source ID, the same rule as for people. Repositories
  such as arXiv don't get a Venue thought.

### Tags

| Group | Tags | Meaning |
|---|---|---|
| Status (Publication) | `Verified`, `Resolved`, `Unresolved` | Verified: PDF on disk, matched to OpenAlex/arXiv (or filed as a `PKB-` work on the human's word), SHA-256 recorded. Resolved: has an OpenAlex ID or DOI, no PDF. Unresolved: raw citation string only. |
| Status (Person / Org) | `Verified` | Person: has a confirmed ORCID. Organization: has a ROR ID. |
| Version | `Preprint`, `Published`, `Reprint`, `Tech report` | Which version the on-disk PDF is; one at a time. The thought itself stands for the work, every version. |
| Venue type (Venue) | `Journal`, `Conference` | From the OpenAlex source type. |
| Year | `1936`, `2004`, … | The **earliest** public date (preprint, tech report or publication). Other dates go in `discrepancies` and the note. |

### Links

Every link pubkb makes has a **link type** and no name of its own (a link
shows its type's name). Which type a link has follows from the types of its two
thoughts, so pubkb can tell it for any link, whoever made it:

| Link type | Parent → child | Arrow reads | Notes |
|---|---|---|---|
| `Cites` | cited → citing | citing → cited | The arrow points from child to parent. Not one-way for now (see PLAN.md). Never between two records of one work (below). |
| `Authored` | Person → Publication | Person → Publication | Author position recorded in the note's `pubkb` block. |
| `Affiliated` | Organization → Publication | Organization → Publication | Affiliations belong to authorships, not to people permanently. |
| `Published in` | Venue → Publication | Publication → Venue | The published version's venue. |
| `Same work` | jump | — | Rare: only when two versions really are separate works with separate thoughts (a tech report and a much-revised journal paper, say). A preprint and its published version share one thought instead. Made by `pubkb_link_same_work`, never over a link the two thoughts already have, except a Cites link with `replaceCites` (below). |
| `Member of` | Organization → Person | — | Optional, informational, can be many-to-one. Not made yet: pubkb has nothing that makes this link. |
| `Chapter of` | jump | — | A chapter and the volume containing it (a proceedings book, say), when both have thoughts of their own. Made by hand, never by pubkb (below). |

- **Making the types.** `pubkb init` (or the first sync that needs one) finds
  each type by name or creates it, and records its ID in `data/brain.json`. A
  type pubkb creates gets the arrow in the table: the API's `direction` 1 for
  parent → child, 3 for child → parent; `Same work` has none. None is one-way.
  A type that's already there keeps the human's name, color and arrow.
- **Typing links already there.** A link that fits a row of the table and has
  **no type** gets that type: links pubkb made before TheBrain had link types,
  and the human's links of the same shape. `pubkb sync` does it for the links of
  each work it syncs, `pubkb_link_same_work` for its jump, and `pubkb links`
  for every Publication thought in the brain (stubs included; `--check` counts
  without changing anything). A link that already has a type keeps it, whatever
  it is, and a link that fits no row (a Person as a child of a Publication, say)
  stays untyped. Setting a link's type changes nothing else about it. TheBrain
  applies link writes a moment late (up to about 2 s), so `pubkb links --check`
  run straight after `pubkb links` may still count a few; they're done.
- **No Cites between two records of one work.** OpenAlex sometimes lists one
  record of a paper among another's references: the SIGPLAN Notices record of
  a POPL paper citing its proceedings record, say. So pubkb makes no `Cites`
  link between two works whose normalized titles are identical and that share
  an author (by OpenAlex author ID, or failing that by surname), the same test
  as the version policy's. Sync, `pubkb_add` and fan-out each skip the link
  and say so in a warning (fan-out marks the row `sameWork`). A library work
  is judged by its meta file; a stub, when its thought's name is the title, by
  its OpenAlex record (cached, free). A link that's already there is left
  alone.
- **Replacing a Cites link.** TheBrain allows one link between two thoughts,
  so `pubkb_link_same_work` refuses a pair already linked as parent and child.
  With `replaceCites: true`, given only on the human's word that the two are one
  work (so neither cites the other), a Cites link between them (typed `Cites`,
  untyped between two Publications, or a jump still typed `Cites`, as when the
  human changes the link in TheBrain) becomes the `Same work` jump. It's
  changed in place, its relation and then its type, never deleted (CLAUDE.md,
  rule 10). A link the human gave another type stays, flag or not.
- **Chapters and their volumes.** When the library holds both a volume and a
  chapter of it as separate works (each with its own OpenAlex record and DOI),
  the two are joined by a `Chapter of` jump. First case: *Types by Need*
  (W2933535240, DOI 10.1007/978-3-030-17184-1_15), cut by the human from the
  ESOP 2019 proceedings (W2949929386), which stays in the library. pubkb
  neither makes this link nor creates the type (`pubkb init` and `LINK_TYPES`
  leave it out); the human makes it in TheBrain, or an agent does with
  TheBrain's MCP `brain_link`, creating the type the first time. Two rules
  follow from how pubkb reads links:
  - **A jump, not parent → child.** pubkb reads a Publication's Publication
    children as works citing it (`pubkb_cited_by` with scope `brain`, and
    `Cites` typing), so a volume → chapter link would count the chapter as
    citing the volume.
  - **Typed when made.** `linkTypeFor` types an untyped jump between two
    Publications `Same work`, so an untyped chapter link would be mistyped by
    the next `pubkb links` or sync. A typed link keeps its type.
- **A plan without link types.** TheBrain needs a paid plan for link types;
  without one the API answers 403 `LinkTypesNeedPaidSubscription`. pubkb then
  makes its links untyped, with a warning, and `pubkb links` stops with an
  error. `pubkb doctor` reports it.

`pubkb init` creates the thought types, the fixed tags and the link types, and links each type
as a child of the brain's home thought, so the brain opens onto the types and
through them every thought pubkb makes. It links only a type that has no link
to the home thought, and only in `init`: a type the human moves elsewhere
stays there. Year tags are made as needed. Thought types and tags are thoughts of kind 2 and 4 in the local
API. A thought's type is set by linking it to the type as a parent, and a tag
is attached the same way.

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

The Publication block also has `version`, `hal`, `aliases`, `year` and `venue` when
they're known, and `reprint` (the reprint's W-id and DOI) for a reprint.

- **Person:** `orcid`, `openalex` (author IDs). Both are written from the
  identifier URLs the thought carries, as a comma-separated list in the order
  the block already had them, new ones last: a merged Person reads
  `openalex: A5111853114, A5166890364, A5046429639, A5110321257`. While a merge
  is pending, `merging:` names the Persons to be deleted (see "Merging Persons").
  `surname` and `surname_from` (`orcid` or `guess`) when the meta files have
  them (see "Surnames").
- **Organization:** `ror`, `openalex` (institution ID).
- **Venue:** `openalex` (source ID), `issn_l` when there is one.

The separator is a Markdown thematic break (`---`). pubkb rewrites the block
only when its content changes, and keeps everything after it byte for byte. A
note with no block gets one on top, with the separator between it and the
text that was already there.

The `pubkb` block makes every identifier visible to TheBrain search, so an agent
can find a thought by DOI.

### Attachments (URLs) on Publication thoughts

Local (work only on the owner's machine): `PDF (local)`, `Abstract (local)`,
`Text (local)`, all built from the config port.

Public: `DOI` → `https://doi.org/<doi>`, `arXiv` → `https://arxiv.org/abs/<id>`,
`OpenAlex` → `https://openalex.org/<W-id>`, `HAL` → `https://hal.science/<HAL ID>`
(without a version, as OpenAlex lists HAL copies), and for a reprint `DOI (reprint)`
→ the reprint's DOI (unless that URL is already attached).

Local URLs appear only for files the library has (no `Text (local)` when the
text is unavailable, say). A local URL under one of the work's aliases counts
as attached, since the server redirects it.

Person, Organization and Venue thoughts carry their identifiers as URL
attachments too: `ORCID` → `https://orcid.org/<id>`, `ROR` →
`https://ror.org/<id>`, `OpenAlex` → `https://openalex.org/<A-, I- or S-id>`.
Those URLs are how pubkb finds them again. A Person may carry several
`OpenAlex` URLs, one per author record OpenAlex split the person into; any of
them finds it.

**One URL on two thoughts.** Checked against the running app (PubKB Scratch,
December 2026): the local API answers `409` with `{"error": "UrlAlreadyAttached",
"attachmentId": …, "message": "… is already attached to this thought."}` only
when the same thought already carries the URL (the scheme is ignored, so the
`http://` form counts). It **accepts** a URL another thought carries, and
`by-location` then lists both. TheBrain's MCP server does refuse that case
("already attached"), so the two differ. `addUrl` tells the three answers apart:
`added`, `present` (this thought), and `elsewhere` (a 409 when the URL isn't on
this thought, which the local API doesn't send today), by checking a 409
against `by-location`. pubkb never puts one identifier on two thoughts on its
own, except while merging Persons.

### File attachment: the arXiv abstract

When `publicAbstracts` is `"arxiv-cc0"` and the abstract came from arXiv, it is
attached to the Publication thought as a text file, `abstract.md`, with a line
naming arXiv as the source and CC0 as the license. It's attached once and
never replaced. Abstracts from any other
source (publisher, OpenAlex, clipped from the PDF) are never attached; they stay
in the local library.

## Writing the brain

`pubkb sync [key…]`, and ingest after the library, run one writer
(`src/core/brain.ts`). For each work it makes or updates the Publication
thought, its tags, its URL attachments, the arXiv abstract file and its note's
`pubkb` block. Then it makes or finds the Venue, a Person for each author and an
Organization for each of their institutions, linked as parents of the
publication, and the `Cites` links to and from other works the brain has.

**Finding thoughts.** By the ID in `brain.thoughtId`, then by an identifier URL
attached to a thought (TheBrain's `by-location` lookup): the work's OpenAlex
URL, its aliases', its DOI, its arXiv URL, its HAL URL, a reprint's DOI, and
for a `PKB-` work its local PDF URL (unique to its key, and its only
identifier when it has no HAL ID). A new thought gets the first of these as its
first attachment, so a crash before the meta file is written still leaves it
findable. For a Person, the ORCID URL comes
before the OpenAlex author URL; for an Organization, ROR before OpenAlex. Never
by name (CLAUDE.md, rule 7): two authors with one name and different
identifiers are two Person thoughts. If two thoughts carry the same identifier,
pubkb stops (for a publication) or doesn't link (for a person, organization or
venue) and says so. The human merges them: Persons with `pubkb merge-persons`
(see "Merging Persons"), anything else in TheBrain.

**Entity blocks follow the URLs.** When sync attaches a new identifier to a
Person, Organization or Venue, it rewrites the block's `orcid`, `ror` and
`openalex` from every identifier URL the thought carries, not from the one
work being synced, so a merged Person keeps all its author IDs. Other lines
(`issn_l`, `merging`) stay.

**Idempotent.** A sync reads the thought's graph and note first and writes only
what's missing, so an unchanged work costs reads and no writes.

**What pubkb leaves alone.** It never renames a thought (one exception: `pubkb
surnames` renames a Person whose name is still the display name pubkb gave
it, to sort by surname; see "Surnames"), never changes a type
the human set (it sets one only on a thought with none), never changes or
removes a link it didn't make, and never edits a note below the separator.
The only removals it makes are to change a Status or Version tag, since with
tags the old one has to come off (CLAUDE.md, rule 10): when the published PDF
replaces a preprint's, `Preprint` comes off (and likewise among `Preprint`,
`Published` and `Reprint`), and when a work moves up to
`Verified`, `Resolved` or `Unresolved` comes off. The tags themselves stay.
Status only moves up on its own: if the thought already has a higher status
than the meta file, pubkb leaves it and warns.

**A stub that gets its PDF.** Ingest finds it by its identifier URLs like any
other thought, so the work keeps its thought: `Verified` goes on, `Resolved`
comes off, and the ingest result is `upgraded` (the sync result says
`upgradedFrom`).

**Limits.** Person thoughts for the first 50 authors of a work (a warning names
the rest). A Person needs an ORCID or an OpenAlex author ID; `Verified` when
there's an ORCID. An Organization needs an OpenAlex institution ID;
`Verified` when there's a ROR ID.

**`data/brain.json`.** TheBrain's lists of types and tags lag its writes by a
moment, so a list can't tell pubkb whether it has just made a type; two runs
close together would each make one. pubkb records the IDs of the types and tags
it makes in `data/brain.json`, with the Brain ID, and checks them by ID (which
doesn't lag) before it trusts a list. It records the link types' IDs there
too; a link type is found or created by name in one request, so they can't
come out twice. The file isn't tracked by git, and it can
be rebuilt from the brain: delete it and run `pubkb init`. If the brain has two
types with one name and the file doesn't say which, pubkb stops and asks the
human to delete one; `pubkb doctor` reports such duplicates. The same goes for
two link types with one name.

## Stubs

`pubkb_add` makes a **Resolved stub**: a Publication thought for a work that has
an OpenAlex record but no PDF in the library. It is made from the OpenAlex
record alone, with the key the work will have (the version policy in "Work
keys" applies, so a preprint with a separate published record is stubbed under
the published W-id, with the preprint's as an alias). It has:

- the title as its name, and the type Publication;
- the tags `Resolved` and the year (the earliest of its records' years);
- URL attachments `OpenAlex`, `DOI` and `arXiv`, which is how pubkb finds it again
  (the OpenAlex one goes on first, right after the thought is made);
- a `pubkb` block with `status: resolved`, `doi`, `arxiv`, `openalex`, `aliases`
  and `year`, and no `key`, since the library has no files for it;
- `Cites` links to and from works the library has: those it cites are its
  parents, those citing it its children. Not with another record of the same
  work (see "Links").

It gets no Person, Organization or Venue links and no local URLs. Adding a work
the library or the brain already has changes nothing and reports the thought.
A thought pubkb started but didn't finish (no Status tag yet) is finished on the
next add.

**Fan-out.** `pubkb_expand_references` and `pubkb_expand_cited_by` make the same
stubs, for the works one work cites or the works citing it, and link each to that
work with `Cites`. They only preview unless told to write: every stub is a paper
someone may have to go and find. Two things differ from `pubkb_add`:

- No published-version search for each one (a title search, $0.001). A
  preprint record is stubbed under its own W-id. When its PDF is ingested, the
  stub is still found by its arXiv and OpenAlex URLs.
- A stub made this way is linked to the work it was expanded from, even when
  that work is itself a stub (`pubkb_add` links only to works the library has).
  Stubs aren't linked to one another.

`pubkb_frontier` doesn't need stubs: it ranks the works the library cites from
the meta files' `references`.

**Unresolved stubs** (from a raw citation string) aren't made yet. OpenAlex's
`referenced_works` lists only the references it could match to a record, so
these would need the references parsed from a PDF's text.

**People.** `pubkb_verify_person` records an ORCID the human (or the agent, with
the human) has confirmed: an `ORCID` URL attachment, an `orcid` line on top of
the Person's block, and the `Verified` tag. It refuses, changing nothing, when
the thought already carries a different ORCID, when another thought carries
this one (rule 7: the human merges people), or when OpenAlex lists a different
ORCID for one of the person's author IDs. It rewrites the block's `openalex`
line from the thought's URLs, so a merged Person keeps its whole list.

**One person, several Persons.** OpenAlex sometimes splits one person into
several author records, and pubkb makes one Person per author ID (rule 7), so
one human can have several Person thoughts. On the human's word they're merged
with `pubkb merge-persons` (below).

**Finding a person.** OpenAlex sometimes lists an author with `author.id`
null, only a name (first case: Xavier Leroy on W2168254994), so ingest has no
ID to make a Person from. `pubkb author-candidates <work> [--position <n>]`
(MCP: `pubkb_author_candidates`), or `--name` alone, lists OpenAlex's
candidates for that author: an author search by the name the work prints
(`raw_author_name`), with what helps the human choose: ORCID, works count,
last known institutions, top works, the work's identified co-authors each has
written with, and the Person thoughts (by OpenAlex author URL or ORCID URL)
and library works already carrying each. It's read-only and decides nothing:
the human picks by author ID or ORCID. Then `pubkb_add_authors` for a `PKB-`
work, or `pubkb_verify_person` for an ORCID. An OpenAlex-keyed work has no
tool to add an author yet (PLAN.md, open decisions).

## Merging Persons

`pubkb merge-persons <keep> [<other>…] [--ids <A…>…]` (MCP:
`pubkb_merge_persons`) runs **only on the human's word** that the Persons are
one person. A shared name is a reason to look, never an identity. `keep`, the
survivor, is a Person thought ID or ORCID; each `other` is a Person thought ID.
Never a name. First case, merged by hand before the tool existed: Peter van
Emde Boas, one Person carrying his ORCID and four OpenAlex author IDs.

pubkb deletes no thought (CLAUDE.md, rule 10), so a merge is one command run
twice:

1. **While the others exist** (result `pending-delete`). It checks that every
   thought is a Person, that between them they carry at most one ORCID (in
   URLs or blocks), and that OpenAlex lists no other ORCID for any of their
   author IDs (singleton lookups, free and cached). Otherwise it refuses and
   writes nothing. Then it:
   - attaches every ORCID and author ID to the survivor, at once. The local
     API lets a URL sit on two thoughts (see "One URL on two thoughts"), and
     that is the safety net: until the others are deleted, sync finds several
     thoughts carrying the person's IDs, warns "several thoughts carry …", and
     links no work to the person. Nothing goes to a thought about to be
     deleted. If TheBrain refuses an attachment (`elsewhere`), it's left for
     the second pass.
   - writes the survivor's block: the union of every ORCID and author ID, and
     `merging:` with the others' thought IDs (`Verified` too, if it now has an
     ORCID);
   - links the survivor to each of the others' Publications with `Authored`,
     with the old link's type and arrow. The link records nothing else: the
     author's position is in the Publication's block (`authors: A… (n)`), keyed
     by the author ID, which the survivor now carries, so it needs no change;
   - reports without moving it what else is on the others (`leftOnOthers`):
     links pubkb didn't make, tags other than `Verified`, and note text below
     the separator. The human moves those;
   - names each thought for the human to delete (`toDelete`), with what tells
     two thoughts of one name apart: its ORCID or `null`, its author IDs, and
     its works.
2. **After the human deletes them** in TheBrain (deleting, not forgetting: a
   forgotten thought still carries its URLs). Run it again with the same
   arguments, or the survivor alone, since its `merging:` line remembers the
   others. It attaches any ID in the block not attached yet and takes the
   `merging:` line off: `merged`. Run again, `unchanged`. A named thought that
   isn't in the brain and wasn't pending is reported as `missing`.

`--ids` (MCP: `ids`) claims author IDs that have no Person yet, so later
ingests link to the survivor instead of making new Persons. Each must exist in
OpenAlex; it's attached and added to the block at once. One that a Person not
named in the call already carries is refused, naming that thought: that's a
merge. An ID from the merged thoughts that some other, unnamed thought also
carries is only a warning.

No other library file records a Person's thought ID (meta files record only
the Publication's), so a merge touches the brain alone.

## Status lifecycle

```
Unresolved ──resolve──▶ Resolved ──ingest PDF──▶ Verified
     │                                              ▲
     └───────────── ingest PDF (resolves too) ──────┘
```

Status only moves upward automatically. Only the human moves it back down.
