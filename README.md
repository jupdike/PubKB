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

> **Status:** phases 0–5 done (config, library folders, `pubkb doctor`,
> `pubkb serve` and `pubkb service` to run it at login on macOS, the OpenAlex
> and arXiv clients and their caches, `pubkb ingest`, which files PDFs in the
> library and writes them to the brain, `pubkb init` and `pubkb sync`, and the
> MCP server, `pubkb mcp`). Next is fan-out. See [PLAN.md](PLAN.md).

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
│   └── data/              pdf/ text/ abstract/ meta/ chart/ cache/ (openalex/, arxiv/, orcid/)
├── src/
│   ├── cli.ts             the `pubkb` command
│   ├── doctor.ts          `pubkb doctor`
│   ├── serve.ts           `pubkb serve`
│   ├── service.ts         `pubkb service` (launchd agent for `pubkb serve`, macOS)
│   ├── mcp.ts             `pubkb mcp` (the MCP server over stdio)
│   ├── tools.ts           the MCP tools, over core/
│   └── core/              config, library, meta files, work references, URLs, Poppler, ingest, surnames, the chart, OpenAlex, arXiv, ORCID and TheBrain clients
└── test/                  node:test suite (synthetic PDFs only)
```

## Configuration

| File | Committed | Holds |
|---|---|---|
| `pubkb-brain.txt` | yes | The Brain ID (GUID) of the brain, alone on one line. |
| `pubkb.config.json` | yes | `port`, default `libraryDir`, abstract policy. |
| `.env` | **no** | `OPENALEX_API_KEY`, `THEBRAIN_API_KEY`, `THEBRAIN_API_URL`, optional `PUBKB_LIBRARY_DIR`. `PUBKB_BRAIN_ID` (better set in the shell, for one run) overrides `pubkb-brain.txt`: with `PUBKB_LIBRARY_DIR`, it points pubkb at a scratch brain and a scratch library for trying writes. |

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
- **Graphviz**, optional, for the citation chart only: `brew install graphviz`
  (macOS) or `sudo apt install graphviz`.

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
5. Run `pubkb init` to create the thought types, tags and link types in the
   brain. It puts the four types (Publication, Person, Organization, Venue)
   under the brain's home thought. Link types (`Cites`, `Authored`, …) need a
   TheBrain plan that has them; without one, links are made untyped. If the
   brain has links from before link types, `pubkb links` gives them their
   types (`--check` first to see how many).
6. Start `pubkb serve` and leave it running (Ctrl-C stops it; `--quiet` turns
   off the request log), or on macOS run `pubkb service install` once so it
   starts at every login (see below). Open `http://localhost:<port>/` to see
   the library. Drop PDFs into the library's `ingest/` folder, and run
   `pubkb ingest` (or ask your agent to "ingest the inbox"). See "Ingesting
   PDFs" below.
7. Register the MCP server with your agent (see [docs/MCP.md](docs/MCP.md)).
   In this repo, a git-ignored `.mcp.json` with this machine's absolute path
   does it for Claude Code.

## Ingesting PDFs

```sh
pubkb ingest                      # every PDF in the inbox
pubkb ingest ~/Downloads/x.pdf    # one PDF; it's copied, and the original stays put
pubkb ingest --json               # the results as JSON
pubkb ingest ingest/review/x.pdf --id 10.1234/abcd   # file a reviewed PDF as this work
pubkb ingest x.pdf --id W2 --reprint-of W1           # x.pdf is record W2, a reprint of W1
pubkb reprint W2 --of W1          # re-file a work already filed as W2 under W1
pubkb ingest ingest/review/x.pdf --new --year 2011 --hal hal-00637048 --version techreport \
    --author A5011884066          # a work OpenAlex doesn't have: a new PKB- key
pubkb authors hal-00637048 --author 0000-0002-1825-0097
                                  # add an author to a PKB- work already filed
pubkb abstract W2591995922        # arXiv's abstract, after a timeout at ingest
pubkb abstract W2254465216 --file clip.txt
                                  # an abstract clipped by hand, checked against the PDF
pubkb garbled W2092727913 --note "scan; poor OCR layer"
                                  # your word that a PDF's text layer is garbled
pubkb abstract W2092727913 --file clean.txt --transcribed human --replace
                                  # then an abstract that isn't in that text
pubkb ingest --no-brain           # the library only; pubkb sync writes the brain later
```

For each PDF, ingest finds the paper's own DOI or arXiv ID on its first page
(arXiv's margin stamp, a journal's DOI line, the PDF's metadata) and looks it
up in OpenAlex. It checks that the work's title is printed on page 1. Then it
writes the extracted text, the abstract (arXiv's, or clipped from the PDF) and
the meta file, and moves the PDF to `data/pdf/<key>.pdf`. Each file gets one
result:

- `added`: filed in the library.
- `replaced`: the published version replaced a preprint, a reprint, or a PDF
  of unknown version such as an extended abstract, already filed.
- `upgraded`: filed in the library, and a stub the brain already had for the
  paper (from `pubkb_add`) became Verified.
- `exists`: the same PDF is already in the library, so nothing changed.
- `review`: pubkb couldn't be sure which paper this is, or the library already
  has a PDF of this work. It moves the PDF to `ingest/review/` with a note
  that lists the candidates. Choose one and run ingest again with `--id`.

After the library, ingest writes the work to the brain (`added`, `replaced`,
and `exists` too, so a thought that fell behind catches up). If TheBrain isn't
running, the library is still written, and the result says so.

A reprint (a paper published again in an anthology, say) is filed under its
original's key, with a `Reprint` tag: OpenAlex keeps the two as unlinked
records, so you say which is which with `--reprint-of` or `pubkb reprint`.

A work OpenAlex doesn't have (a tech report, a thesis, the long version of a
conference paper) is filed with `--new`, only on your word: pubkb mints a
`PKB-` key and takes the year, title, HAL ID, version (`techreport`,
`preprint` or `published`) and authors from you. It never decides this on its own: a PDF it
can't identify goes to review. Name each author by OpenAlex author ID or ORCID,
never by name; `pubkb authors` adds authors to a `PKB-` work later, after the ones
it has.

Ingest never downloads a PDF. It needs `pdfinfo` (part of Poppler, like
`pdftotext`). The details are in [docs/DATA-MODEL.md](docs/DATA-MODEL.md#ingest).

## Writing the brain

```sh
pubkb init                        # the thought types, tags and link types (safe to repeat)
pubkb sync                        # every work in the library
pubkb sync W2741809807            # one work
pubkb links --check               # count the links that have no link type yet
pubkb links                       # give them their types
pubkb merge-persons <keep> <other>  # one person as two Person thoughts (run, delete <other>, run again)
pubkb surnames                    # authors' surnames from ORCID (else guessed), into meta files and Person blocks; Persons named "(Simon) Peyton Jones"
```

Each work becomes a Publication thought with its tags (status, version, year),
its URLs (local PDF, abstract and text; DOI, arXiv, OpenAlex, HAL), the arXiv
abstract as a file when `publicAbstracts` is `arxiv-cc0`, and a `pubkb` block at
the top of its note. Its authors, their institutions and its venue become
Person, Organization and Venue thoughts linked above it, and papers in the
library that cite each other are linked too. Each link has its link type:
`Authored`, `Affiliated`, `Published in` or `Cites`. Two records of one paper
(the same title and an author in common) are never linked `Cites`, even when
OpenAlex lists one among the other's references; `pubkb_link_same_work` links
them. A sync is safe to repeat: a work that hasn't changed costs reads and no writes.

pubkb finds thoughts by the ID in the meta file or by an identifier URL
attached to them, never by name. It never renames a thought (except a Person
still named as pubkb named it, which `pubkb surnames` renames "(Simon) Peyton
Jones" to sort by surname), never changes a
type you chose, never changes a link you made (beyond giving an untyped link
that fits the schema its link type; one you typed keeps your type), and never edits the note below
the separator. The only things it removes are its own Status and Version
tags, to change them: `Preprint` (or `Reprint`) when the published PDF replaces a preprint's,
and `Resolved` when a paper you'd only resolved gets its PDF. The details are in
[docs/DATA-MODEL.md](docs/DATA-MODEL.md#writing-the-brain).

OpenAlex sometimes splits one person into several author records, and each
becomes a Person thought. When you say they're one person, `pubkb merge-persons`
moves every ORCID and author ID and every work onto the one you keep, and names
the others for you to delete in TheBrain (pubkb deletes no thought). Run it again
once they're gone, and it finishes. See
[docs/DATA-MODEL.md](docs/DATA-MODEL.md#merging-persons).

## The citation chart

```sh
pubkb chart                       # draw it, if the library changed
pubkb chart --out chart.pdf       # also as a PDF (or .svg, .png)
```

Every work is a dot on a ring of years, oldest at the top, going clockwise,
sized by how many works in the library cite it, with an arrow from each citing
work to each work it cites. The thick arrows are the skeleton: a citation is
left out of it when a longer chain of citations already connects the two
works. In the SVG, hover a dot for its first author, year and title, and its
other citations, dashed; click it to open its thought in TheBrain. `pubkb serve` serves it as a page at
`http://localhost:<port>/chart` (and the bare SVG at `/chart/citations.svg`),
drawn again whenever the library changes; the MCP tool `pubkb_chart` attaches
the page's URL to the Publication type thought, so TheBrain shows it in the
content pane. See
[docs/DATA-MODEL.md](docs/DATA-MODEL.md#the-citation-chart).

## Running `pubkb serve` at login (macOS)

The local links in the brain only work while `pubkb serve` is running.
`pubkb service` runs it as a launchd user agent that starts at login and
restarts if it stops:

```sh
npm run build                     # the agent runs dist/cli.js
pubkb service install --print     # optional: show the plist, change nothing
pubkb service install             # write the plist and load the agent
pubkb service status              # agent state, and whether pubkb holds the port
pubkb doctor                      # "Port  <port>: pubkb serve is running"
```

| Command | Does |
|---|---|
| `install [--node <path>]` | Writes `~/Library/LaunchAgents/local.pubkb.serve.plist` and loads it with `launchctl bootstrap gui/$UID`. Running it again replaces the old one. |
| `restart` | `launchctl kickstart -k`: run it after `npm run build` so the agent picks up the new code. |
| `status` | Exits 0 only if the plist is installed, the agent is loaded and pubkb answers on the port. |
| `uninstall` | `launchctl bootout`, then deletes the plist. The logs stay. |

- **The plist is generated, never committed**, because it holds absolute paths
  for this machine: node, this repo, your home folder. It doesn't hold the
  port; `pubkb serve` reads that from `pubkb.config.json` as always.
- **Node:** launchd's `PATH` is minimal, so the plist names node by absolute
  path. `install` uses the node you run it with, through the `PATH` link to it
  (Homebrew's `/opt/homebrew/bin/node`, not the versioned Cellar folder an
  upgrade deletes). Pass `--node <path>` to choose another. If you switch
  Node installs, run `install` again.
- **Environment:** launchd doesn't read your shell profile. `.env` is read as
  usual (it's in the repo). If `PUBKB_LIBRARY_DIR` is set in your shell when
  you run `install`, it's copied into the plist.
- **Logs** go to `~/Library/Logs/pubkb/serve.log` (the agent runs `serve --quiet`,
  so that's startup lines and errors, not every request).
- **If it keeps exiting:** launchd restarts it every 10 seconds or so, and the
  log says why. The usual causes are that something else holds the port, or
  that the library folder isn't there (an unmounted drive, say). It comes up
  by itself once that's fixed.
- **Privacy folders:** if the repo or library is under `~/Documents`,
  `~/Desktop` or `~/Downloads`, macOS asks the first time the agent's node
  reaches into that folder ("node would like to access files in your
  Documents folder"). Click Allow. macOS ties the permission to the node
  binary, so expect to be asked again after a Node upgrade. If you clicked
  Don't Allow, the log shows "Operation not permitted". To fix it, turn node
  on in System Settings → Privacy & Security → Files and Folders (or give it
  Full Disk Access), then run `pubkb service restart`. Or keep the repo and
  library outside those folders.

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

## The MCP server

`pubkb mcp` serves the tools in [docs/MCP.md](docs/MCP.md) over stdio: find a
paper, read its abstract or text (and get its PDF's path), see what it cites
and what cites it, ingest PDFs, add a paper you don't have yet as a Resolved
stub (with where to find open-access copies; pubkb never downloads them), link
two versions that are separate works, record a confirmed ORCID, and merge
Person thoughts that are one person. Every
result says what it cost in OpenAlex calls and dollars.

## Using PubKB from other projects

Any repo whose agent needs a bibliography (a Lean formalization project, a
paper draft) can connect to the same PubKB MCP server instead of keeping a flat
`BIBLIOGRAPHY.md`. See [docs/MCP.md](docs/MCP.md).
