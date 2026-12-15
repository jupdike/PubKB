# library/

Your local paper library. Everything in this folder except this README is
git-ignored.

- `ingest/` — drop PDFs here, with any filenames. Files that can't be identified
  are moved to `ingest/review/` with a note.
- `data/` — managed by pubkb: `pdf/`, `text/`, `abstract/`, `meta/`, `cache/`
  (`openalex/`, `arxiv/`), and `brain.json` (the IDs of the types and tags pubkb
  made in the brain). Files are named by work key. Don't rename them by hand.

To keep the library somewhere else (an external drive, say), set
`PUBKB_LIBRARY_DIR` in `.env`.

The library can be its own git repo (kept private) that tracks only
`data/meta/`, as a versioned backup from which the brain can be rebuilt. Its
`.gitignore` should leave out `ingest/` and everything in `data/` except
`meta/`. See the "Library metadata" decision in PLAN.md.
