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

Project-scoped `.mcp.json` in any repo that should have access. Use absolute
paths:

```json
{
  "mcpServers": {
    "pubkb": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/PubKB/dist/cli.js", "mcp"]
    }
  }
}
```

`pubkb mcp` reads `pubkb.config.json`, `pubkb-brain.txt` and `.env` from the
PubKB repo, so the calling repo needs no keys of its own. Set up TheBrain's MCP
server by following TheBrain's documentation.

`pubkb serve` (the HTTP server) is a separate, long-running process. It's
needed for clicking local links in TheBrain, but **not** for the MCP tools,
which read the library directly.

## Tool contract

Every tool accepts a **work reference**: a work key, an OpenAlex W-id, a DOI,
`arXiv:<id>`, or a TheBrain thought ID. Tools return JSON and include
`thoughtId` and `key` when known.

### Read

| Tool | Args | Returns |
|---|---|---|
| `pubkb_find` | `query`, `status?`, `year?` | Matching works (ID lookup first, then title) |
| `pubkb_get` | `work` | Meta, status, tags, parents and children counts, local and public URLs |
| `pubkb_read_abstract` | `work` | Abstract Markdown plus its source |
| `pubkb_read_text` | `work`, `offset?`, `limit?` | A chunk of the extracted text, plus `pdfPath` for page-image reading |
| `pubkb_references` | `work`, `status?` | Works this one cites, with their status |
| `pubkb_cited_by` | `work`, `scope: "brain" \| "openalex"`, `limit` | Works citing this one |
| `pubkb_frontier` | `n`, `near?` | Resolved (not Verified) works ranked by how many Verified works cite them, with open-access locations |

### Write (idempotent, never destructive)

| Tool | Args | Does |
|---|---|---|
| `pubkb_ingest` | `path?` (file or folder; default: the inbox), `id?` (the work, for a PDF in review) | Full pipeline, the brain included. Returns one result per file: `added`, `replaced` (published PDF replaced a preprint), `upgraded`, `exists`, `review` or `error`; the first three also say what was written to the brain, or why it couldn't be. See DATA-MODEL.md, "Ingest" |
| `pubkb_add` | `identifier` (DOI, arXiv ID, W-id, or title) | Creates a Resolved stub. Title input returns candidates; nothing is created until one is chosen |
| `pubkb_expand_references` | `work` | Adds the work's references as parents, creating stubs as needed |
| `pubkb_expand_cited_by` | `work`, `limit` (required) | Adds citing works as children |
| `pubkb_link_same_work` | `a`, `b` | `Same work` jump link |
| `pubkb_verify_person` | `person`, `orcid` | Records the ORCID and tags the Person Verified |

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
- To suggest reading: `pubkb_frontier` with `near` set to the relevant work.
- Never download PDFs yourself. Report open-access locations to the human.
```
