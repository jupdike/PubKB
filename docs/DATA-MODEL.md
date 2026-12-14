# Data model

## Work keys

Every publication in the library has exactly one **work key**. It names the
files on disk and appears in local URLs.

| Case | Key | Example |
|---|---|---|
| Found in OpenAlex | the OpenAlex work ID | `W2741809807` |
| Not found in OpenAlex (tech report, thesis, etc.) | `PKB-` + 10 random base32 characters | `PKB-7QH2M4XK9D` |

If a `PKB-` work is matched to OpenAlex later, its files are renamed to the
W-id and the old key is added to `aliases`. The server redirects the old key, so
URLs already stored in the brain keep working. `pubkb doctor` can optionally
rewrite those URLs in the brain.

When looking up a paper, identifiers are tried in this order: OpenAlex W-id →
DOI → arXiv ID (without its version number) → normalized title plus year (only
as a fallback, and the human must confirm the match).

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
    └── cache/openalex/  raw API responses, keyed by request
```

### `meta/<key>.json`

```json
{
  "key": "W2741809807",
  "aliases": [],
  "status": "verified",
  "version": "preprint",
  "ids": { "openalex": "W2741809807", "doi": "10.48550/arXiv.1706.03762", "arxiv": "1706.03762" },
  "title": "…",
  "year": 2017,
  "years": { "arxiv": 2017, "published": 2017 },
  "authors": [
    { "position": 1, "name": "…", "openalex": "A…", "orcid": "0000-…", "institutions": ["I…"] }
  ],
  "references": ["W…", "W…"],
  "pdf": { "file": "pdf/W2741809807.pdf", "sha256": "…", "source": "https://…", "addedAt": "…", "pages": 15 },
  "text": { "file": "text/W2741809807.txt", "status": "ok", "tool": "pdftotext -layout", "poppler": "26.04.0" },
  "abstract": { "file": "abstract/W2741809807.md", "source": "arxiv", "public": true },
  "brain": { "thoughtId": "…" },
  "discrepancies": ["arXiv v1 2017-06; NeurIPS proceedings 2017-12"]
}
```

Resolved and Unresolved stubs (papers with no PDF) have no meta file. They exist
only in the brain, with their identifiers in the `pubkb` note block. A stub gets
a meta file when it's promoted to Verified.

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

An alias key returns a 301 redirect to the canonical key. An unknown key returns
404.

## Brain schema

### Thought types

- **Publication** — named by its title.
- **Person** — named by display name.
- **Organization** — named by institution name.

### Tags

| Group | Tags | Meaning |
|---|---|---|
| Status (Publication) | `Verified`, `Resolved`, `Unresolved` | Verified: PDF on disk, matched to OpenAlex/arXiv, SHA-256 recorded. Resolved: has an OpenAlex ID or DOI, no PDF. Unresolved: raw citation string only. |
| Status (Person / Org) | `Verified` | Person: has a confirmed ORCID. Organization: has a ROR ID. |
| Version | `Preprint`, `Published` | Which version the on-disk PDF is. |
| Year | `1936`, `2004`, … | The **earliest** public date (preprint, tech report or publication). Other dates go in `discrepancies` and the note. |

### Links

| Link type | Parent → child | Arrow reads | Notes |
|---|---|---|---|
| `Cites` | cited → citing | citing → cited | Direction / one-way flags are an open decision (PLAN.md). |
| `Authored` | Person → Publication | Person → Publication | Author position recorded in the note's `pubkb` block. |
| `Affiliated` | Organization → Publication | Organization → Publication | Affiliations belong to authorships, not to people permanently. |
| `Same work` | jump | — | Preprint ↔ published, tech report ↔ journal version. |
| `Member of` | Organization → Person | — | Optional, informational, can be many-to-one. |

Thought types, tags and link types are created by `pubkb init`. Their API
representation is to be checked against the TheBrain API docs
(<https://api.bra.in>).

### Notes: two owners

````markdown
```pubkb
key: W2741809807
status: verified
doi: 10.48550/arXiv.1706.03762
arxiv: 1706.03762
openalex: W2741809807
authors: A… (1), A… (2)
```

---
Anything below this line belongs to the human (or Cerebro). pubkb never edits it.
````

- **Person:** `orcid`, `openalex` (author ID).
- **Organization:** `ror`, `openalex` (institution ID).

The `pubkb` block makes every identifier visible to TheBrain search, so an agent
can find a thought by DOI.

### Attachments (URLs) on Publication thoughts

Local (work only on the owner's machine): `PDF (local)`, `Abstract (local)`,
`Text (local)`, all built from the config port.

Public: `DOI` → `https://doi.org/<doi>`, `arXiv` → `https://arxiv.org/abs/<id>`,
`OpenAlex` → `https://openalex.org/<W-id>`.

## Status lifecycle

```
Unresolved ──resolve──▶ Resolved ──ingest PDF──▶ Verified
     │                                              ▲
     └───────────── ingest PDF (resolves too) ──────┘
```

Status only moves upward automatically. Only the human moves it back down.
