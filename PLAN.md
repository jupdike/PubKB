# PLAN

The goal is to grow a brain from papers you choose by hand. Every node can be
traced to open metadata, and every Verified paper has a PDF on disk. There is no
bulk import.

## Phases

Each phase ends with something that works on its own.

0. **Scaffold.** Load the config (`pubkb.config.json`, `.env`,
   `pubkb-brain.txt`), create the library folders, and write a `pubkb doctor`
   that checks Node, `pdftotext`, the API keys, and whether the TheBrain local
   API can be reached and the brain opened.
1. **Library server.** `pubkb serve` serves `/w/<key>`, `/w/<key>/pdf`,
   `/abstract` and `/text`, plus alias redirects. It needs no brain yet.
2. **OpenAlex client.** Lookups by W-id, DOI, arXiv ID, title search and ORCID;
   batched fetches of referenced works; an on-disk cache; rate limiting. Check
   the endpoints against the current OpenAlex docs.
3. **Ingest without the brain.** PDF → SHA-256 → find a DOI or arXiv ID in the
   text → resolve in OpenAlex → write meta, text and abstract → move the PDF to
   `data/pdf/<key>.pdf`. When the match is uncertain, the PDF goes to
   `ingest/review/`.
4. **Brain writer.** `pubkb init` (types, tags, link types). Idempotent
   create-or-upgrade for Publication, Person and Organization thoughts. The
   `pubkb` note block. Local and public URL attachments.
5. **MCP server.** The tools in `docs/MCP.md`, wired to the same core.
6. **Fan-out.** `expand_references`, `expand_cited_by` (always with a limit),
   and `frontier` ranking.
7. **Bootstrap.** Ingest the existing 45 PDFs and the other folders. Retire the
   flat bibliographic Markdown file, and point the Lean project's agent at
   PubKB.

## Open decisions

- [ ] **Port number.** The default is 8780. It has to be fixed before phase 4.
- [ ] **Link direction.** For each link type, which TheBrain direction flags to
      set so the arrows read correctly (citing → cited for "Cites", Person →
      Publication for "Authored"). Also whether "Cites" should be one-way, which
      hides children of hugely cited papers but keeps the parent visible from
      the child. To be checked against TheBrain's link model.
- [ ] **Public abstracts.** `none` (the default) or `arxiv-cc0`.
- [ ] **Version policy.** One thought per OpenAlex work, or separate thoughts
      for the preprint and the published version whenever both PDFs are on disk.
- [ ] **Venue thoughts** (journals, conferences): add them now or later.
- [ ] **License** for this repo's code and docs.
- [ ] **Library metadata.** `data/meta/` is CC0-derived and could be committed or
      published separately so others can rebuild a brain from it. Do it or not?
