# PLAN

The goal is to grow a brain from papers you choose by hand. Every node can be
traced to open metadata, and every Verified paper has a PDF on disk. There is no
bulk import.

## Phases

Each phase ends with something that works on its own.

0. ✅ **Scaffold.** Load the config (`pubkb.config.json`, `.env`,
   `pubkb-brain.txt`), create the library folders, and write a `pubkb doctor`
   that checks Node, `pdftotext`, the API keys, and whether the TheBrain local
   API can be reached and the brain opened.
1. ✅ **Library server.** `pubkb serve` serves `/w/<key>`, `/w/<key>/pdf`,
   `/abstract` and `/text`, plus alias redirects. It needs no brain yet.
2. ✅ **OpenAlex client.** Lookups by W-id, DOI, arXiv ID, title search, ORCID and
   source (venue) ID; finding the published version of a preprint;
   batched fetches of referenced works; an on-disk cache; rate limiting. Check
   the endpoints against the current OpenAlex docs.
3. ✅ **Ingest without the brain.** PDF → SHA-256 → find a DOI or arXiv ID in the
   text → resolve in OpenAlex → write meta, text and abstract → move the PDF to
   `data/pdf/<key>.pdf`. When the match is uncertain, the PDF goes to
   `ingest/review/`. Abstracts come from the arXiv API (cached in
   `data/cache/arxiv/`) or are clipped from the PDF. See DATA-MODEL.md, "Ingest".
4. **Brain writer.** `pubkb init` (types, tags, link types). Idempotent
   create-or-upgrade for Publication, Person, Organization and Venue thoughts.
   The `pubkb` note block. Local and public URL attachments, and the arXiv
   abstract as a file attachment.
5. **MCP server.** The tools in `docs/MCP.md`, wired to the same core.
6. **Fan-out.** `expand_references`, `expand_cited_by` (always with a limit),
   and `frontier` ranking.
7. **Bootstrap.** Ingest the existing 45 PDFs and the other folders. Retire the
   flat bibliographic Markdown file, and point the Lean project's agent at
   PubKB.

## Decisions

- [x] **Port number: 8780.** It is permanent from phase 4 on. `pubkb doctor`
      reports it if something else is already listening on it.
- [x] **Link direction.** The arrows read as in DATA-MODEL.md: citing → cited
      for `Cites`, Person → Publication for `Authored`, and so on. No link is
      one-way for now, so everything stays visible while we check that things
      work. Revisit one-way `Cites` when a hugely cited paper clutters the view.
- [x] **Public abstracts: `arxiv-cc0`.** An abstract that came from arXiv is
      attached to its thought as a text file. Abstracts from anywhere else stay
      in the local library only.
- [x] **Version policy: one thought per work.** A preprint and its published
      version are one Publication thought, keyed to the published version's
      OpenAlex ID. If OpenAlex has a separate ID for the preprint, that ID
      becomes an alias. The Year tag is the earliest date. The `Version` tag
      says which version the PDF on disk is.
- [x] **Venue thoughts: now.** A Venue thought (journal or conference) is
      created only when there's an OpenAlex source ID. Repositories such as
      arXiv don't get one; the arXiv attachment is enough. See DATA-MODEL.md.
- [x] **License: CC0 1.0** for this repo's code and docs (`LICENSE`).
- [x] **Library metadata: a private git repo of its own.** The library folder
      (`libraryDir`) becomes its own GitHub repo, `pubkb-library`, private for
      now. It tracks `data/meta/` only; PDFs, text, abstracts, the cache and the
      inbox are git-ignored there. That makes it a versioned backup from which the
      brain can be rebuilt. If it's ever made public, first strip what's personal
      or machine-specific: `pdf.source`, `pdf.addedAt` and `brain.thoughtId`.

- [x] **arXiv cache: `data/cache/arxiv/`.** One JSON file per paper (raw Atom
      plus the parsed entry), beside `cache/openalex/`. See DATA-MODEL.md.
- [x] **`pdf.source` without a URL: `file:<original file name>`.** No folder,
      so no local path. It's still personal, like `pdf.addedAt`.
- [x] **A second PDF of a work already in the library** replaces the first
      only when it upgrades a preprint to the published version. The preprint's
      PDF is kept in `ingest/review/`. Anything else (another arXiv revision,
      say) goes to review for the human.

## Open decisions

None right now.
