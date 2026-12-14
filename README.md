# PubKB

A public knowledge base of academic papers organized by citation, built as a
[TheBrain](https://www.thebrain.com) brain, with the papers themselves kept on
your own disk.

PubKB turns a folder of PDFs into a graph. Publications, people and
organizations become thoughts. Citation, authorship and affiliation become typed
links. An AI coding agent (Claude Code, through MCP) does the clerical work:
identifying the paper, fetching open metadata, extracting the text and abstract,
filing the PDF, and adding the thought and its links. You do the vetting: you
choose every paper and download it yourself.

> **Status:** phases 0–2 done (config, library folders, `pubkb doctor`,
> `pubkb serve`, the OpenAlex client and its cache). See [PLAN.md](PLAN.md).

## The three parts

1. **The brain ("PubKB Brain").** A TheBrain brain holding only open
   bibliographic metadata (CC0 data from OpenAlex and arXiv). It can be synced to
   TheBrain Cloud and shared publicly. It contains **no PDFs, no full text, and
   no abstracts except arXiv's CC0 ones** (attached as text files; set
   `publicAbstracts` to `"none"` to leave those out too).
2. **The library.** A git-ignored folder on your machine with an `ingest/`
   inbox and a `data/` store. `data/` holds the PDFs, extracted text, abstracts
   and metadata, each file named by the paper's work key (e.g.
   `W2741809807.pdf`). The names mean nothing to a human; the brain gives them
   meaning.
3. **`pubkb`, the software in this repo.** It has two parts:
   - `pubkb serve`: an HTTP server on `localhost` that serves the library at
     fixed URLs the brain links to.
   - `pubkb mcp`: an MCP server that agents use to add, expand and query papers.
     It writes to the library on disk and to the brain through TheBrain's local
     API.

### How the local links work

Each Publication thought carries local URLs like
`http://localhost:8780/w/W2741809807/pdf`. On your machine, with `pubkb serve`
running, these open your copy of the PDF, its abstract, or its extracted text.
Anyone else viewing the public brain gets a failed request instead. **That is
intentional.** Every thought also carries public links (DOI, arXiv abstract
page, OpenAlex) that work for everyone.

## Repo layout

```
PubKB/
├── README.md              this file
├── CLAUDE.md              instructions for Claude Code working in this repo
├── PLAN.md                build plan and open decisions
├── docs/
│   ├── DATA-MODEL.md      brain schema, on-disk layout, URL routes
│   └── MCP.md             MCP setup and tool contract (copy into other repos)
├── pubkb-brain.txt        Brain ID (GUID) of the brain this repo builds — committed
├── pubkb.config.json      port, library location, policies — committed
├── .env.example           template for secrets (.env is git-ignored)
├── library/               git-ignored except its README
│   ├── ingest/            drop PDFs here
│   └── data/              pdf/ text/ abstract/ meta/ cache/
├── src/
│   ├── cli.ts             the `pubkb` command
│   ├── doctor.ts          `pubkb doctor`
│   ├── serve.ts           `pubkb serve`
│   └── core/              config, library, meta files, URLs, pdftotext, OpenAlex and TheBrain clients
└── test/                  node:test suite (synthetic PDFs only)
```

## Configuration

| File | Committed | Holds |
|---|---|---|
| `pubkb-brain.txt` | yes | The Brain ID (GUID) of the brain, alone on one line. |
| `pubkb.config.json` | yes | `port`, default `libraryDir`, abstract policy. |
| `.env` | **no** | `OPENALEX_API_KEY`, `THEBRAIN_API_KEY`, `THEBRAIN_API_URL`, optional `PUBKB_LIBRARY_DIR`. |

**The port is part of every local URL stored in the brain.** Choose it once,
before the first ingest, and never change it afterwards. Code always builds
local URLs from the config; it never hard-codes them.

## Requirements

- **TheBrain** desktop app with the local API enabled, plus its local API key
  (Settings → User → Local API Key).
- **Node.js 22.18+** (it runs the TypeScript sources and tests directly).
- **Poppler** (`pdftotext`):
  - macOS: `brew install poppler`
  - Debian/Ubuntu: `sudo apt install poppler-utils`
  - Windows: use WSL.
- **OpenAlex API key** (free): <https://openalex.org/settings/api>

## Starting your own brain

PubKB is meant to work for anyone, starting from an empty folder.

1. Fork or clone this repo.
2. In TheBrain, create a new, empty brain. Copy its Brain ID into
   `pubkb-brain.txt`, replacing the existing ID.
3. Run `cp .env.example .env` and fill in your keys. Then run `npm install`,
   `npm run build` and `node dist/cli.js doctor` (or `npm link` once, then
   `pubkb doctor`) to check the setup. The doctor creates any missing library
   folders, but never the library folder itself.
4. Choose a port in `pubkb.config.json`, or keep the default. It's permanent
   from this point on.
5. *(Once built)* Run `pubkb init` to create the thought types, tags and link
   types in the brain.
6. Start `pubkb serve` and leave it running (Ctrl-C stops it; `--quiet` turns
   off the request log). Open `http://localhost:<port>/` to see the library.
   Drop PDFs into the library's `ingest/` folder, and ask your agent to
   "ingest the inbox."

## Data sources and licensing

- **OpenAlex:** metadata released under CC0. Used for identity, authors,
  institutions and references.
- **arXiv:** descriptive metadata, including abstracts, is CC0. Links point to
  arXiv abstract pages rather than straight to PDFs, and nothing implies
  endorsement by arXiv.
- **Publisher abstracts** (which often reach OpenAlex in index form) are never
  written into the brain. They are stored only in your local library.
- **PDFs:** you get each one yourself, from a source you're entitled to use
  (author pages, arXiv, open-access repositories, your institution). `pubkb`
  never downloads PDFs on its own; it can tell you where open-access copies are.
- **Not used:** Google Scholar (no API; fine for a person searching by hand) and
  Semantic Scholar (its terms require attribution and restrict commercial use).

PubKB is an independent project. It is not affiliated with or endorsed by
OpenAlex, arXiv, ORCID or ROR.

## License

The code and docs in this repo are dedicated to the public domain under
[CC0 1.0](LICENSE).

## Using PubKB from other projects

Any repo whose agent needs a bibliography (a Lean formalization project, a
paper draft) can connect to the same PubKB MCP server instead of keeping a flat
`BIBLIOGRAPHY.md`. See [docs/MCP.md](docs/MCP.md).
