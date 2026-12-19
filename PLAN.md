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
4. ✅ **Brain writer.** `pubkb init` (types and tags) and `pubkb sync`.
   Idempotent create-or-upgrade for Publication, Person, Organization and Venue
   thoughts. The `pubkb` note block. Local and public URL attachments, and the
   arXiv abstract as a file attachment. Ingest writes the brain after the
   library. See DATA-MODEL.md, "Writing the brain".
5. ✅ **MCP server.** The tools in `docs/MCP.md` (all but fan-out), wired to
   the same core: one resolver for work references (`src/core/works.ts`),
   Resolved stubs, `upgraded` when a stub's PDF arrives, `Same work` links and
   ORCID verification.
6. ✅ **Fan-out.** `expand_references`, `expand_cited_by` (always with a limit,
   and a preview unless told to write), and `frontier` ranking.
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
- [x] **Version tag `Revised`** (not built yet): a fifth Version value (after `Tech report`), for a
      PDF its author revised after publication, sometimes under a new title.
      First case: Tromp's "Functional Bits: Lambda Calculus based Algorithmic
      Information Theory" (2026), filed under W43882553, his 2007 chapter
      "Binary Lambda Calculus and Combinatory Logic". It stays one work (one
      thought per work), and the thought keeps OpenAlex's title.
      - The meta file records `version: "revised"`, set only on the human's
        word, as for `reprint`: nothing on page 1 tells a revision from the
        published version.
      - A new title goes in `discrepancies` and in the note's pubkb block.
      - A revised PDF is newer than the published one, so the published PDF
        isn't an upgrade over it: if one turns up, it goes to review.

- [x] **Link types: `Cites`, `Authored`, `Affiliated`, `Published in`,
      `Same work`.** Until TheBrain's local API had link types (v2/link-types),
      pubkb's links had none. Which link is which follows from the types of its
      two thoughts (Person → Publication is `Authored`, and so on), so
      `pubkb links` gives every untyped link of those shapes its type, and sync
      does it for the links it passes. A link with a type keeps it. Links have
      no name of their own. `Member of` waits until something makes that link.
- [x] **Arrows are set on the link types**, once, when pubkb creates them
      (citing → cited, Person → Publication, Organization → Publication,
      Publication → Venue; none for `Same work`). After that they're the
      human's to restyle.
- [x] **A plan without link types** (the API answers 403
      `LinkTypesNeedPaidSubscription`): links are made untyped with a warning,
      and `pubkb links` refuses. Nothing else changes.
- [x] **Status and Version tags are pubkb's to change.** Changing one means
      adding the new tag and taking the old one off, which is technically a
      removal, but there's no other way to change a status. So when the
      published PDF replaces a preprint's, `Preprint` comes off (likewise
      `Reprint`); when a stub
      gets its PDF, `Resolved` comes off. These are the only removals pubkb
      makes in the brain (CLAUDE.md, rule 10). Status only moves up on its own.
- [x] **Ingest writes the brain.** After the library: for `added`,
      `replaced` and `exists`. `pubkb sync` rewrites the brain from the meta
      files, and `--no-brain` skips it.

- [x] **`pubkb_find` and the search lag.** Identifiers are looked up exactly
      (meta files, then identifier URLs in the brain). A title matches the
      library's titles, then TheBrain's search adds stubs, and the result
      notes that the search lags new thoughts by up to 15 s. No OpenAlex.
- [x] **`pubkb_cited_by` with `scope: "openalex"`:** one filter call
      ($0.0001), `limit` 1–200, most cited first, cached; the result gives
      OpenAlex's total. `pubkb_references` may fetch titles it lacks in
      batches of 100 ($0.0001 each). Costs are in every result's `usage`.
- [x] **`pubkb_verify_person` on a disagreement** refuses and changes
      nothing: a different ORCID already on the thought, this ORCID on
      another thought, or a different ORCID in OpenAlex for the person's
      author ID. The human sorts it out in TheBrain.
- [x] **`.mcp.json`: local and git-ignored.** It holds an absolute path, so
      it's never committed; docs/MCP.md has the template and `claude mcp add`.
- [x] **MCP plumbing:** the SDK's low-level `Server` with plain JSON Schemas,
      since its `McpServer` wants zod schemas and zod would be a second
      dependency. The write tools run one at a time in the server.

- [x] **Fan-out previews by default.** `pubkb_expand_references` and
      `pubkb_expand_cited_by` write nothing unless called with `write: true`,
      and even then make at most `limit` new stubs (`only` picks them). Every
      stub is a paper someone may have to go and find, so the real brain grows
      only by choice.
- [x] **The frontier counts works with no thought.** `pubkb_frontier` ranks
      every work the library's Verified works cite and the library lacks,
      from the meta files, stub or not. It needs no fan-out and writes nothing.
- [x] **No published-version search in fan-out.** It would be a title search
      ($0.001) per preprint. A preprint record is stubbed under its own W-id;
      ingest still finds the stub by its arXiv and OpenAlex URLs.
- [x] **Unresolved stubs: not yet.** OpenAlex's `referenced_works` has only the
      references it matched to records. Unmatched ones would need parsing the
      PDF's reference list.
- [x] **`PUBKB_BRAIN_ID`** overrides `pubkb-brain.txt`, as `PUBKB_LIBRARY_DIR`
      overrides `libraryDir`, so a scratch library and a scratch brain can be
      tried end to end without touching the real ones.

- [x] **`PKB-` works: `--new`, on the human's word.** A PDF OpenAlex
      doesn't have (first case: Balabonski's long HAL version of "A Unified
      Approach to Fully Lazy Sharing", hal-00637048) is filed with `pubkb
      ingest <pdf> --new` (MCP `new: true`) under a minted `PKB-` key. The year
      is the human's (required); the title is theirs or the PDF's; a HAL ID is
      its identifier (`ids.hal`, a `HAL` URL attachment, a work reference).
      `version: "techreport"` is a Version of its own, tag `Tech report`. No
      OpenAlex lookup, so no authors (no IDs for Person thoughts), references or
      venue. Never automatic: identification still sends unknown PDFs to review.
- [x] **No Cites between two records of one work.** OpenAlex can list one
      record of a paper among another's references (the SIGPLAN Notices record
      W2091382363 of a POPL '12 paper cites the proceedings record W4241544125).
      pubkb makes no `Cites` link between two works whose normalized titles are
      identical and that share an author (the version policy's test), in sync,
      `pubkb_add` and fan-out, and warns instead. For a link already there,
      `pubkb_link_same_work` with `replaceCites` (the human's word) turns it
      into the `Same work` jump in place: a PATCH of its relation and type, no
      delete. A link the human gave another type is never touched.

- [x] **Authors of `PKB-` works: the human's IDs.** A `PKB-` work had no
      authors (no OpenAlex record of the work), so its thought floated free of
      its people, even when OpenAlex knows them from another record (first
      case: Balabonski, A5011884066, on W4241544125 and W2091382363 but not on
      hal-00637048). Now the human names them by OpenAlex author ID or ORCID:
      `--author` on `ingest --new`, or `pubkb authors` / `pubkb_add_authors`
      for a work already filed. Each is looked up (free, cached) before
      anything is written; never a name. Append-only: a person already listed
      is skipped, nothing removed or reordered. `authorsFrom` in the meta file
      says they're the human's word. No institutions (the affiliation at the
      time isn't known). Works keyed by OpenAlex are refused.
- [x] **Abstracts after ingest: arXiv again, or a checked clipping.** First
      cases: W2254465216 and W2591995922 (EPTCS-style, no "Abstract" heading,
      and arXiv timed out at ingest). `pubkb abstract` / `pubkb_set_abstract`
      with no text fetches arXiv's (replacing a clipping), or runs the clipper
      again; with text, takes a clipping by the human or an agent, written only
      if the PDF's text has it word for word (letters and digits compared), so
      an agent can't file a paraphrase as the paper's abstract. Recorded as
      `clippedBy: "hand"`, never public, never over arXiv's, over an earlier
      clipping only with `replace`. The clipper itself is unchanged: a heading-less
      block is too easy to misjudge (DATA-MODEL.md, "Abstracts after ingest").
- [x] **A garbled text layer, on the human's word; transcribed abstracts.**
      First case: W2092727913 (Asperti & Mairson, POPL 1998), a scan whose
      OCR layer reads "L&y's" for Lévy's and "/%rekction" for β-reduction.
      pdftotext calls it `ok`, the clipper filed a garbled abstract, and the
      word-for-word rule refused a clean one. `pubkb garbled` /
      `pubkb_mark_garbled` records the human's word in the meta file
      (`text.garbled`: when, who recorded it, a note), reversibly and without
      touching the brain; an agent never marks it on its own judgment. While
      marked, `pubkb_get` and `pubkb_read_text` tell agents to read the page
      images, the clipper leaves the text alone, and `pubkb abstract
      --transcribed pages|human` files an abstract that isn't in the text as
      `transcribed` (never `clippedBy`), never public, over a clipping only
      with `replace`. A weak check stays: 75% of its distinct words (four
      letters or more) must be on pages 1–3. On W2092727913 a clean
      transcription scored 0.97, another paper's abstract from the same field
      0.48: it catches the wrong paper, not a paraphrase. A replacement PDF
      drops the mark (it was about the old text layer); a reprint re-filing
      keeps it (DATA-MODEL.md, "A garbled text layer").
- [x] **Transcribed abstracts for a PDF with no text layer.** First case:
      W134510267 (van Emde Boas, *Machine Models and Simulations*, filed with
      a scan of the 1988 ITLI draft): `text.status: "unavailable"`, so it
      couldn't be marked garbled, and no abstract could be filed. Now
      `transcribed` is allowed there without a mark: "unavailable" is
      pdftotext's own finding, not a judgment. With no text the weak check
      can't run, so it's skipped, not faked: no `wordsFound`, `unchecked:
      true` and a warning. Everything else is as for a garbled layer.
- [x] **A text layer with none of the page's words counts as none.** Fonts
      that decode to the wrong letters can pass ingest's `textUsable` (word-like
      tokens) while carrying none of the paper's words, and `transcribed` was
      refused on such a layer (unmarked), or failed the weak check (marked).
      Now, when the first three pages have none of the words (four letters or
      more) of the title or of the transcription, `transcribed` is taken as for
      no text layer: `unchecked`, `wordsFound: 0`, a warning. The title is the
      safeguard: another paper's abstract can score 0 on a real layer, but a
      real layer has the title. Judged per call; `text.status` isn't changed
      (DATA-MODEL.md, "Abstracts after ingest").

- [x] **Author candidates: read-only, for the human to choose.** OpenAlex
      can list an author with `author.id` null (first case: Xavier Leroy on
      W2168254994, Grégoire & Leroy, ICFP 2002), so ingest can't link them,
      and an agent had no way to offer the human candidates. `pubkb
      author-candidates` / `pubkb_author_candidates` takes a work and an author
      position (or a name), searches OpenAlex's authors by the printed name
      (`raw_author_name`; a search, $0.001), and shows for each candidate its
      ORCID, works count, last known institutions, top works ($0.0001 each),
      the work's co-authors it has written with (one filter, $0.0001), and the
      Person thoughts and library works already carrying its author ID or
      ORCID. All cached. It writes nothing and decides nothing: a name never
      identifies a person, and OpenAlex's relevance favors much-cited
      namesakes. First run on the Leroy case: OpenAlex has the human's ORCID
      (0000-0002-8971-9171) on two author records, one of them mixed with a
      Lille physician's papers, while the ML papers sit on a third record
      with no ORCID. That's exactly why the human has to choose.
- [x] **Merging Person thoughts, on the human's word.** OpenAlex splits
      some people into several author records, and pubkb makes one Person per
      author ID (rule 7), so one human can end up with several Persons. First
      case: Peter van Emde Boas, whom OpenAlex lists as A5111853114 (163
      works), A5046429639 (35), A5110321257 (7) and A5166890364 (1), none with
      an ORCID; two of them became Persons. The human merged them by hand
      (Person 0544cc49-…, his ORCID 0009-0002-8627-0126 and all four IDs),
      which is the end state the tool produces. Built as `pubkb merge-persons
      <keep> [<other>…] [--ids <A…>…]` / `pubkb_merge_persons`, one command
      run twice (DATA-MODEL.md, "Merging Persons"): `pending-delete` while the
      others exist, `merged` once the human has deleted them, then
      `unchanged`. What decided its shape:
      - **TheBrain's local API lets one URL sit on two thoughts; its MCP
        server doesn't.** Through the MCP server, attaching a URL another
        thought carried was refused ("already attached"). Probed against the
        local API on PubKB Scratch: 409 `UrlAlreadyAttached` only for the same
        thought, 200 for another. So pass 1 attaches every ID to the survivor
        at once, and between the passes sync sees two thoughts carrying the
        person's IDs, warns, and links nothing: no work goes to a thought about
        to be deleted, and a human who never runs pass 2 loses nothing.
        `addUrl` now answers `added`, `present` or `elsewhere`, so a refusal
        isn't read as "already there".
      - **A `merging:` line in the survivor's block** names the others until
        they're gone, so pass 2 needs only the survivor and can tell `merged`
        from `unchanged`.
      - **The block follows the URLs.** `#entity` used to rewrite a Person's
        block from one work's authorship, one `openalex:` value, dropping the
        IDs a merge put there. Now the block's `orcid`, `ror` and `openalex`
        are lists of what the thought carries, in the block's order.
      - **An ORCID doesn't stop new duplicates by itself.** Sync tries the
        ORCID first only when OpenAlex lists one for the authorship, and an
        ORCID with no works never appears there, so the survivor carries every
        author ID. `--ids` claims IDs that have no Person yet.
- [x] **Surnames: ORCID's family name, else a guess.** For labels ("Peyton
      Jones et al.") and, later, sorting Persons. Each author in a meta file
      gets `surname` and `surnameFrom` (`orcid` or `guess`), and the Person
      block shows them. Person thoughts are named to sort by surname,
      "(Simon) Peyton Jones": at creation, and by `pubkb surnames` while the
      name is still a display name pubkb gave it; a name the human chose
      stays, and so does one already in that form. ORCID's public
      API needs no key, and every answer is cached in `data/cache/orcid/`.
      Writes that make a meta file fill them in; `pubkb surnames` backfills
      the library and the Person blocks, and doctor counts what's missing.
      A surname never identifies a person (rule 7). See DATA-MODEL.md,
      "Surnames".
- [x] **The citation chart: a ring of years, drawn by Graphviz.** Tried
      first in a Python prototype: `dot` with a row per year (too tall: 34
      rows), the transitive reduction (`tred`) with the other citations
      dashed, then a force layout with fixed year anchors on a line, a ring, a
      spiral, and Sierpiński arrowhead and dragon curves. The ring read best:
      square, old works on one side, citations crossing as chords. Ported to
      TypeScript (`src/core/chart.ts`), with `neato -n2` drawing it. Dashed
      citations show on hover. On the Publication type thought it's a URL
      attachment to `pubkb serve`, which draws it again when the library
      changes, so nothing in the brain is replaced (rule 10). See
      DATA-MODEL.md, "The citation chart".

## Open decisions

- [ ] **Re-OCR a garbled scan.** Out of scope for the garbled mark: pubkb
      only records the human's word and works around the text. Running OCR
      again (ocrmypdf with `--force-ocr`, say) would replace the text layer;
      open are where the new PDF goes (it's a different file, so a new
      SHA-256), whether `pdf.sha256` keeps the original's, and whether the
      mark comes off by itself. Also for a PDF pdftotext found no text in at
      all (`status: "unavailable"`), which can't be marked; an abstract
      transcribed from its pages can be filed already, unchecked.

- [ ] **Translations.** First case: W1953389930, a Russian translation (on
      arXiv, by the translator) of chapter 7 of Fernández, *Models of
      Computation* (Springer, 2009). Unlike a reprint, a translation has its
      own author, language and record, so it keeps its own thought and key.
      Proposed:
      - A link type `Translation of`: original (parent) → translation (child),
        arrow translation → original, like `Cites`. Made only on the human's
        word (OpenAlex doesn't link translations): `pubkb translation <work>
        --of <original>` and an MCP tool, as for reprints. The original is
        found or stubbed (`pubkb_add`) by its DOI or W-id, never guessed.
      - The meta file records `translationOf` (W-id, DOI) and the language
        (OpenAlex's `language`); the note's pubkb block shows both.
      - Two thoughts have one link, so `Translation of` replaces an untyped
        `Cites` between the pair, but never a link the human typed.
      - **Catch:** `linkTypeFor` judges a link by its thoughts' types alone,
        and Publication → Publication means `Cites`. `pubkb links` must check
        the library's `translationOf` before calling such a link `Cites`, or a
        translation link left untyped (a plan without link types) would be
        mistyped later.
      - Open: does a translation of one chapter link to the book, or to a
        Publication for the chapter? OpenAlex has chapter records for some
        Springer books.
- [ ] **Adding an author to an OpenAlex-keyed work, on the human's word.**
      `pubkb_add_authors` refuses those works, since their authors come from
      OpenAlex. But OpenAlex can leave an author unidentified (Xavier Leroy on
      W2168254994), and the human then links the Person by hand. Proposed: a
      tool (or `pubkb_add_authors` with a `position`) that names the author at
      a position whose `author.id` is null, by OpenAlex author ID or ORCID,
      typically chosen from `pubkb_author_candidates`. Open: where the meta
      file records it so a re-sync from OpenAlex keeps it (an
      `authorOverrides` by position, say), and what happens when OpenAlex
      later identifies the author itself, the same person or another.
- [ ] **Sync puts back links the human removed.** Sync makes every link
      the meta file implies that's missing, so a link the human deleted on
      purpose comes back: an `Affiliated` link from CRIStAL Lille to
      W2168254994 was removed by hand, and the next sync of that work would
      add it again. Options: record removals in the meta file (a
      `suppressedLinks` list, set by a command on the human's word), or have
      sync make a link only once (remember in the meta file which links it
      has made, and never remake one the brain no longer has). The second
      needs no new command, but it also means a link lost by accident stays
      lost.
- [ ] **Duplicate Persons: detection, and namesakes judged apart.** The merge
      itself is built (Decisions, "Merging Person thoughts"); what's left:
      - Detection that only suggests: ingest warns "possible duplicate of
        <thought>" when it makes a Person whose normalized name another
        Person has, and `pubkb doctor` lists such pairs. A name is a reason
        to look, never an identity.
      - Namesakes the human has judged apart: a `Different person` jump link
        (the counterpart of `Same work`), which doctor skips.
      Open: whether to report split author records upstream to OpenAlex, and
      whether an author record OpenAlex later merges (its `ids/` redirect)
      should move the URL on its own. (`merge-persons` only warns "OpenAlex
      now lists A… as A…".)
