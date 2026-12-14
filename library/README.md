# library/

Your local paper library. Everything in this folder except this README is
git-ignored.

- `ingest/` — drop PDFs here, with any filenames. Files that can't be identified
  are moved to `ingest/review/` with a note.
- `data/` — managed by pubkb: `pdf/`, `text/`, `abstract/`, `meta/`, `cache/`.
  Files are named by work key. Don't rename them by hand.

To keep the library somewhere else (an external drive, say), set
`PUBKB_LIBRARY_DIR` in `.env`.
