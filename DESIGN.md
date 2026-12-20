# projector — design document

*A settings workbench for substation automation. Rewritten 2026-09: the
canvas/linker era is gone (see git history for that design); the app is now a
versioned file tree with inspection and comparison built in.*

## What it is

A desktop workbench in the VS Code / GitHub idiom (since 2026-12-17; before
that, a tinted left "margin" beside one page):

```
┌──────────────────────────────────────────────────────────────────────┐
│ ☰ Project ▾   [ 🔍 Search files and commands ]  (◌ 1 running) ─ □ ✕ │ title bar
├──┬─────────────┬─────────────────────────────────────────────────────┤
│▣ │ [filter   ] │ [SW map.xml] [notes.txt v2 ✕] [a.rdb ↔ b.rdb]       │ tabs
│☑ │ Station A/  │                                                     │
│⧉ │  GP.rtac ▸v3│   the active tab:                                   │
│⚒ │  feeder.rdb │     settings artifact → INSPECT                     │
│▤ │  oneline.pdf│       (Browse | Aggregate | Search, profiles)       │
│  │ notes.txt   │     .txt → built-in editor (notes live here)        │
│  │             │     other file → its viewer, or details + OS open   │
│▥ │             │     a comparison → union tree + structured diff     │
│☼ │             │                                                     │
└──┴─────────────┴─────────────────────────────────────────────────────┘
```

- **Title bar** (drawn by the page; the window is frameless): the application
  menu button, the project switcher (finished projects file under its
  collapsed Archive section — still fully usable, just out of the way), the
  command center (opens the palette), then at the right the tasks and
  connection pills (see "No status bar" below). The OS window
  controls overlay its right end (Windows, Linux) or sit inset at its left
  (macOS); `electron/preload.cjs` re-tints them on a theme change and pops
  the application menu.
- **Activity bar**: Explorer (the project), then Todo, Test, Tools and Atlas,
  which take the editor area over. Clicking Explorer while it shows folds the
  sidebar (Ctrl+B). Tools opens on a landing page, one card per tool (icon,
  name, one line on what it does); "Tools" at the top of its rail returns to it.
- **Explorer**: THE tree, unchanged in behaviour, under just its filter box
  (no heading; the project's name is the title bar's switcher). It stays up beside every
  pane (tool outputs drag onto its folders) unless folded away — except the
  Atlas, which has its own contents column and page outline: the explorer
  folds away while the Atlas shows, and Ctrl+B there brings it back for the
  Atlas alone, leaving the other views' setting as it was.
- **Command center** (title bar, centre): says what it does — "Search files
  and commands", Ctrl P — not the project's name, which the switcher beside
  it already shows.
- **Editor tabs**: every file opened (tree click, palette) gets a tab of its
  own, kept until closed — no VS Code-style preview tab (removed at the
  user's request: tabs should stay). Comparisons are tabs too. Tabs are per project (stashed and restored
  on a project switch); only the active one is mounted, since every viewer
  binds Ctrl+F and a large RTAC inspection is heavy DOM. The explorer's
  selection follows the active tab. A file that leaves the tree closes its
  tab. Every tab keeps a slot for its ✕ (shown when active or hovered), so
  clicking or hovering a tab never changes its width — a tab that grew when
  clicked was rejected.
- **No header over an open file**: the content starts right under the tabs.
  The tab names the file; double-clicking it in the tree opens it in its own
  program. (A path row with an Open button was tried and removed at the
  user's request; Inspect's bar holds only Browse/Aggregate/Search.)
- **No status bar** (removed at the user's request). Its live items moved to
  the title bar's right end, as small pills: the tasks button (always there,
  "No tasks" when idle; every
  background job — AcRTAC downloads/imports/opens, RTAC reads and uploads,
  tool runs — with its list dropping below) and an amber "Reconnecting…"
  while the backend is away. The active file's version / date / size / kind
  are not shown anywhere; the tree row and the tab carry the version.
- **Explorer toggle** (Ctrl+B) sits at the foot of the activity bar, just
  above the theme switch, not in the title bar.
- **Command palette**: Ctrl+P goes to a file (fuzzy, open tabs first);
  Ctrl+Shift+P / F1 (or ">") runs a command: views, tools, projects
  (open, new, rename, archive), editor tab actions, theme.

Keys: Ctrl+P, Ctrl+Shift+P/F1, Ctrl+B, Ctrl+Shift+E, Ctrl+W,
Ctrl+Tab / Ctrl+PageUp/PageDown, plus Ctrl+F / Ctrl+Shift+F (below).

The LOOK is the GitHub Copilot desktop app's (layout stays the workbench
above): GitHub's dark palette — a blue-black page (#0d1015) with the sidebar
and activity bar one step lighter (#141b23), hairline borders — soft corners
(6px rows and controls, 10–12px cards and overlays), 14px body type, labels
in sentence case, and a neutral grey pill (`--selected`) for the selected
row, tab or icon rather than an accent wash. Primary buttons are GitHub
green. Light theme kept, in GitHub's light palette. The platform's UI face
on a Mac (SF) and Windows (Segoe UI); everywhere else Geist, picked by
`:root[data-os]` (lib/shell `os`) because Linux fontconfig answers "Segoe UI"
with a stand-in. Monospace is Geist Mono everywhere. Both are vendored in
`frontend/src/fonts/`. Scrollbars are thin rounded thumbs in the ink's grey,
no arrow buttons (the Atlas frame gets the same rules in its skin).
Settings artifacts lead with a page icon tinted by kind, in the same slot as
every other row's icon (names stay in one column), and the kind's label
rides after the name as a tag.
(A brutalist, monospaced "workstation" variant was tried and rejected as
too gamer-like.)

## Core concept: one tree, versioned in place

A project is a real directory (`data/projects/<name>/files/`). Folders are
directories; files keep their names; opening hands the OS a real path
(loopback backend). Settings artifacts are ordinary entries in that tree,
recognized by extension:

| kind | entries |
|------|---------|
| rtac | `<name>.rtac/` — a folder of exported XML, shown as a single leaf |
| rdb  | `.rdb` QuickSet databases (multi-relay) |
| scd  | `.scd .ssd .sed .cid .icd` SCL files (multi-IED) |
| sw   | `.xml .cfg .bin` SEL-2730M switch exports |

**Versions.** Adding a name that already exists in a folder stacks: the live
entry stays the newest version under its plain name; the replaced bytes move
to the folder's hidden `.versions/` directory. Every arrival carries a
mandatory NOTE (what changed) and a timestamp, kept in a per-folder
`.versions.json` sidecar (mtimes don't survive copies between machines).
Renames and moves carry the record and archive along; deleting an entry
deletes its history. Old versions are addressed by their real
`dir/.versions/<stamp>-<name>` path and inspect/compare like any artifact.
Editing a `.txt` in place is NOT a version — versions mark deliberate
arrivals, not autosaves.

**Intake paths that all version the same way:** OS-file drop / upload,
AcRTAC database download (lands in the selected folder as `<name>.rtac`,
staged in a hidden temp dir so a half-written export never looks ready),
exported-folder upload, tool-output save.

## The Copilot agent

GitHub Copilot's coding agent, working in the open project (added
2026-12-19). It is the Copilot SDK (`@microsoft/copilot-sdk`, the runtime the
Copilot app and CLI run on), so it is the same agent, models and billing.

- **No pane any more** (removed 2026-12-20): the organization's Copilot policy
  turns Copilot CLI off, and the SDK is that runtime, so a chat in Projector
  could never start. Copilot now works from the Copilot desktop app on a
  project's folder, with the same tools through the agent kit (next section).
  The window's pane, its activity-bar item and status light, and its client
  (components/AgentView.tsx, lib/agent.ts) are gone — in git history before
  this change. The backend below still holds the chat service (its routes
  and tests) and the tools the kit serves; the bullets describe the chat as
  it was.
- **Scope**: everything — read, edit, create, run commands — inside the
  project's `files/` folder (the session's working directory). It works on
  the folder, not on picked files: nothing is attached to a prompt, the open
  tab included; a prompt names the files it means in words.
- **Approvals**: reads inside the project need none; edits, commands and
  anything outside the project raise a card in the chat (Allow / Allow for
  this chat / Deny). With no answer the runtime denies.
- **Allow everything**: a header toggle (setting `agentAllowAll`, one for all
  projects, off by default) answers every request yes with no card; the tool
  rows still show what ran. Sent with each message and applied at once by
  `POST /chats/:project/allow-all`, which also answers a card already
  waiting. Versioning still brackets the turn, so edits stay undoable;
  commands (deletes, anything outside the project) are not.
- **Versioning**: a turn is bracketed. Before it, every file gets its
  committed copy and the hand-edited and existing paths are noted; after it,
  each file the turn edited becomes a NEW VERSION and each file it created
  is recorded, all under "Copilot: <the prompt>". Hand edits made before the
  turn stay uncommitted. A file the turn created gets one first version
  however often it was written. The project is walked as the explorer walks
  it, so a folder artifact (an RTAC export) is one entry and left alone — no
  committed copies or sidecars inside it, and edits inside it are not
  versioned. The agent is told the dot-entries are history and not to touch
  them, but it has a shell, so that is instruction, not a wall.
- **Moves**: the `move_entry` tool (asks like an edit) runs Projector's own
  move/rename, so the record, the archived versions and the committed copy
  follow the file, and the turn's notes follow it too; the agent is told to
  move only with it, never with mv. A rename keeps the extension, as in the
  explorer.
- **Ending a turn**: one end at a time (`chat.ending`) — the runtime follows an
  error with an idle, and a second end must not settle the status while the
  first is still recording versions; a send waits it out (409). A new chat,
  rename or delete marks the chat disposed and unsubscribes before anything
  else, so the old session's late events and approval requests are ignored,
  and it lets a turn already recording finish before the folder moves.
- **Approvals answered automatically** (reads, "Allow everything") are not
  labelled as a person's; only a click is. Turning "Allow everything" on
  answers the waiting cards except those the runtime says a person must
  answer.
- **Sign-in**: none of Projector's. The runtime uses the login already on the
  machine — the Copilot app or CLI (`copilot login`), or the GitHub CLI. An
  organization must allow Copilot CLI in its Copilot policies. Each prompt
  counts against the user's Copilot allowance.
- **Runtime**: a child process (spawned stdio), started on first use of the
  pane, never at startup; a crash cannot take the backend down. Packaged, the
  platform package is asarUnpack'd and its path rewritten to
  `app.asar.unpacked` (it is an executable). It adds ~250 MB per platform.
- **One chat per project**, in memory in the backend; the window follows it
  over the `agent` event and re-reads it on reconnect. The window reads a
  project's whole chat once before trusting what it holds: an entry may be a
  stand-in made of the status light's status and the events since start.
  Nothing is attached to a prompt (the API takes text only). A project rename or
  delete ends its chat first (`ProjectsService.onRelease`).
- **Model output is rendered as markdown, never as HTML**: raw HTML is
  escaped, links only to http(s)/mailto, images as their alt text.
- **The SEL library** (services/agentSel.js): every session gets the public
  SEL documentation as three read-only tools that run in the backend against
  the same full-text index Atlas searches — `sel_docs_search` (ranked page
  snippets, grouped by document type), `sel_docs_find` (documents by name or
  title) and `sel_docs_read` (page text, at most 6 pages / 40k characters a
  call). They skip the approval card and are never deferred behind tool
  search, and the instructions tell the agent the library is there and to
  look things up and cite title + page rather than answer from memory.
  Tools, not files: no disk access or shell, nothing to grant, a few ranked
  snippets instead of a grep over 1,660 documents, and it works wherever the
  installer put the index. No index → no tools and no mention; the next new
  chat picks one up. Page reads go through `page_meta.row` (the page's row in
  `pages_content`); an older index without it still reads, by a scan.
- **The index** (`sel_fulltext.sqlite`, repo root, shipped in resources/):
  `npm run sel:index` builds it from the PDF library with pdftotext, or
  `npm run sel:index -- --text <folder>` from the text export (one .txt per
  PDF, pages opened by `<<< <folder>/<file>.pdf | page N >>>`; the USB copy's
  `sel/`). Same paths and pages either way. Built from the text export on
  2026-12-19: 1,660 documents (the `_RENAMED_` revisions skipped), 138,396
  pages, 492 MB, 94 s.
- `PROJECTOR_AGENT_DEMO=1` plays a scripted agent (services/agentDemo.js)
  for working on the pane without a sign-in.

## Copilot outside Projector (the agent kit)

An organization can turn Copilot CLI off — and with it the SDK the pane runs
on — while the Copilot desktop app stays allowed (added 2026-12-20). Opened on
a project's `files/` folder, that app reads the folder's `.github/`, so
Projector keeps one there (services/agentKit.js) and the outside agent gets
the same rules and tools as the pane's:

- **What is written**: `.github/copilot-instructions.md` (the rules, how to
  call Projector, and begin_task / finish_task / move_entry), the skills
  `.github/skills/projector-sel-docs/` and `projector-rtac-testing/` (each a
  SKILL.md; a skill whose tools are missing — no index — is removed), and
  `.github/projector/` with `tool.mjs` and its launcher (`tool.cmd` on
  Windows, `tool` elsewhere). The instructions are a managed block between
  `projector:begin` / `projector:end`; anything outside it is kept.
- **Tools stay in the backend.** The script only POSTs
  `/api/agent/tools/:project/:tool` (args → `{ text }`), which runs
  `AgentService.externalTools` — the very handlers the pane's session gets —
  so a skill is a description, never stale code. Its reference is rendered
  from the tool definitions. The script finds the project from its own path
  and the backend from `<dataDir>/api.json` (port, pid, version; written on
  every start, removed on close); with neither it says Projector is not
  running. node:http, not fetch: rtac_run_test can take many minutes.
- **No Node needed**: the launcher runs `tool.mjs` with Projector's own
  executable and `ELECTRON_RUN_AS_NODE=1` (the way VS Code's `code.cmd` does;
  no fuse turns RunAsNode off). Its absolute path is baked into the launcher
  and the instructions, so the kit is rewritten at every start and when a
  project is made or renamed (`projects.onReady`), only where it changed.
- **Versioning**: begin_task takes a chat turn's baseline; finish_task records
  every file edited or created since as a version under "Copilot: <note>",
  hand edits made before it left alone. A second begin_task finishes the open
  task first. An agent that never calls them leaves its edits as ordinary
  uncommitted edits. Tasks live in memory: a restart forgets an open one.
- **Hidden**: dot-entries are not in the explorer and never versioned, and a
  project copy skips them (lib/fs.js), so the kit never shows in Projector.
  The pane's own agent may read the same files: they tell it to use its own
  tools when it has them.
- **Approvals** are the outside app's: each tool call is a shell command it
  asks about (or not, as the user set it). The pane's cards do not apply.

## RTAC testing

Test plans run against bench RTACs over the JSON API, with an HTML report in
the project. Copilot writes the plans; a deterministic runner carries them out
(the AI is never in the loop while tags are being driven), so a run is
repeatable and its report can serve as FAT/SAT evidence.

- **One folder**: everything testing makes lives in `Testing/` at the top of
  the project, made on first use: the test copies, the plans (Copilot is told
  to write them there) and the reports, so deliverables elsewhere stay as
  they were. A plan kept anywhere still runs; its report still goes to
  Testing/. Two exports with the same name in different folders would share
  one test copy name there (rare; the copy is rebuilt anyway).
- **Test inputs** (lib/rtacTest/harness.js). Logic usually reads tags that
  devices write, so the inputs a test drives live in a TEST COPY of the RTAC
  export: `Testing/<name> (test).rtac`, a versioned entry rebuilt
  from the original every time. It adds a virtual tag list (`TEST_IN`) with
  one tag per input and one Tag Processor row per input mapping
  `TEST_IN.<name>` onto the tag the logic reads, solved after every other row
  so it wins, plus the list's entry in Navigator Layout.xml. Rows are cloned
  from the project's own XML (a virtual tag of the same type, a plain mapping
  row, the ExportSource) because the shape differs between AcSELerator
  schemas; SPS and MV have built-in schema 39 rows for a project with none to
  copy, any other type must already exist somewhere in the project. Earlier
  `TEST_IN` rows are removed first, so rebuilding never duplicates.
- **Load is part of Run.** A plan names the export it tests (`"rtac"`); a
  run first makes sure the RTAC runs it: AcRTAC import (model and R-number
  from the RTAC's FID), then the Test pane's own upload-and-activate — two
  existing jobs, chained inside the run's job. It skips that when the last
  load (kept in `<dataDir>/rtac-tests.json`, so across restarts) put this
  very version of the export on this RTAC and the RTAC's fingerprint is
  unchanged since — so a re-run starts at once, and a rebuilt copy or
  anything else loaded in between triggers a reload. Each version of a copy
  is its own AcRTAC project (`<name>_TEST_<n>`), so an import never meets an
  existing name; older ones can be deleted in AcRTAC. No fingerprint from the
  firmware → it always reloads. Needs selacrtac, so Windows + AcSELerator
  only. A plan without `"rtac"` runs against whatever is loaded.
- **Plans** are `*.rtactest.json` files (lib/rtacTest/plan.js has the format
  and the validation): tests of `set` / `wait` / `expect` steps; expect takes
  equals / notEquals / min / max (+ tolerance), `within` and `holdFor`.
  IEC 61850 structures compare as their value (SPS → stVal, MV → instMag.f).
- **Runner** (lib/rtacTest/runner.js), through `{ read, write }` so tests
  drive it with a simulated RTAC: reads each tag's value before a test first
  writes it and writes it back afterwards — after a failure, an error or
  Stop too; a failed step skips the rest of its test, the next test runs.
  Expects poll every 200 ms, so timing is to that, not the scan.
- **Report** (lib/rtacTest/report.js): one self-contained HTML file, no
  scripts, prints cleanly; saved as `Testing/<plan> report.html`, each
  run a new version of it. `.html` files preview in a sandboxed iframe
  (FileView), so any HTML in a project is safe to open.
- **Window**: an open plan gets a bar (RtacTestBar.tsx) with its title, the
  export it runs on, the RTAC (the plan's own by default) and Run; the run is a normal job (tasks
  pill, Stop), and the bar ends with the result and "Open report".
- **Copilot** (services/agentRtac.js): `rtac_bench`, `rtac_tags`, `rtac_read`
  (read-only, no card) and `rtac_test_inputs`, `rtac_run_test` (cards unless
  allow-all), plus instructions with the plan format and the workflow:
  inputs → plan naming the copy → run. The run tool waits up to 20 minutes
  (a load takes minutes) and returns every failure.
- Routes: `/api/rtac-tests/{plan,inputs,run}`. Bench RTACs only — every
  device goes through the Test pane's device table.
- Demo: `PROJECTOR_TEST_NETWORK_DEMO=1` gives the simulated RTACs `TEST_IN`
  tags and a sliver of logic (HMI follows the inputs; the overcurrent alarm
  trips at 3000 A) plus a stand-in AcRTAC import; with `PROJECTOR_AGENT_DEMO=1`
  too, a prompt mentioning "test" plays the whole workflow through the real
  tools (needs `Settings/NSD_2C_Switchgear.rtac` in the project).

## Backend

Node on node:http alone (loopback; `lib/router.js`), per-project service bundle:

```
services/files.js     the tree: bytes, versions sidecar, text save, OS open
lib/artifacts.js      meaning: kind registry, refs, bounded parse cache,
                      RTAC intake (catalog export + folder upload)
services/rdb|scd|sw   ArtifactKind subclasses: parse + inspect sections
                      (RtacKind lives in lib/artifacts.js)
services/compare.js   union tree + structured diff over one loader
services/search.js    free-text search over the same loader
lib/extract/          the in-app viewers' readers: csv/json/xml/text,
                      docx/xlsx/xlsm/pptx, msg/eml, zip; views.js builds
                      their models, pdf.js reads a PDF's text layer
```

**Files, not their text.** The tree's filter box matches file and folder
NAMES only. There is no project-wide text search and no OCR (both removed
2026-12-17, with the `<project>/text-index/` cache, which is deleted when a
project opens). A file inside a zip or an email is addressed by an `inner`
chain from its tree entry (entry names, attachment indexes) — `/files/view`,
`/files/inner-raw`, `/files/open-inner`. Email HTML renders in a
sandboxed frame under a no-remote CSP; main.js only hands http/https/mailto
links to the OS.

Refs: an artifact is its tree path; a profile inside one is
`"<path>::<profile>"` (`:` is invalid in names, so no collisions). Kind is
derived server-side; compare rejects mismatched kinds.

Machine-global pieces, beside the per-project bundles:

```
services/jobs.js         THE job registry — every piece of background work
                         (tool runs, AcRTAC downloads/imports/opens,
                         uploads); in memory, gone on restart
lib/events.js            one Server-Sent Events stream (/api/events): jobs,
                         `tree` (a project's files changed), `projects`
services/projects.js     also watches each open project's files/ folder and
                         publishes `tree` — the window never polls
services/rtacCatalog.js  THE AcRTAC project list, read once and shared
                         (/api/acrtac/projects); every picker uses it
lib/acrtac/pythonClient  runs the py/ bridges (JSON in on stdin, JSON out on
                         stdout, narration on stderr → the job's log); the
                         AcRTAC ones queue machine-wide, and a queued job
                         shows its `waiting` reason
py/acrtac_bridge.py      THE database bridge: list + export (xml/exp)
lib/jsonFile.js          the one shape every machine-global store has: a
                         JSON document, missing = empty, corrupt = error,
                         writes serialized. Todos (todos.json, keyed by
                         project name — a rename re-keys them), settings
                         (tools/settings.json: tool paths AND window
                         preferences), the VLAN bench table
```

Window preferences (pane widths, remembered form fields) are
settings, never localStorage: the packaged app listens on port 0, so its
origin — and Chromium's per-origin storage with it — changes every launch.

One way to do each thing: background work is a job (never a private status
map), "something changed" is an event (never a poll or a window event), and
the AcRTAC project list is the catalog (never a fresh listing per feature).

### Memory (the reason artifacts.js exists)

A large RTAC export (GP Naheola: ~550 MB of XML, 180+ files) parses into a
model of **1.3 GB retained / 2.7 GB peak** — measured. The backend used to
live in the Electron main process, so the old design (every parsed model
cached forever, all XML strings read before parsing) blew V8's ~4 GB ceiling
after inspecting/comparing a few exports and killed the whole app. Now:

- parse cache is LRU with per-weight caps: 2 heavy (RTAC), 12 light —
  compare needs exactly two models live;
- RTAC parses one file at a time (read → parse → hash → drop the string);
- the backend runs in its own Electron utility process
  (electron/backendHost.js) with `--max-old-space-size` at 12 GB as margin;
  if it still dies, main restarts it on the same port while the window shows
  "Reconnecting…" (three crashes in two minutes and the app says so and
  quits);
- a GPU-process crash (seen on NVIDIA/Linux: Chromium aborts with "GPU
  process isn't usable") writes a marker and relaunches into software
  rendering; Help > Re-enable GPU acceleration opens the way back.

## Frontend

React/Vite, ui.tsx primitive seam preserved.

```
components/workbench/        THE shell: TitleBar, ActivityBar, EditorTabs,
                             CommandPalette, icons
lib/useEditorTabs.ts         the open tabs (preview/pinned, per project)
lib/shell.ts                 the Electron bridge (platform, overlay tint,
                             application menu); absent in the browser
components/ProjectTree.tsx   THE sidebar: folders, artifact rows (kind icon + tag,
                             inline note + timestamp, vN accordion), drop
                             uploads → VersionNoteModal, RTAC intake, filter
components/InspectView.tsx   header bar (breadcrumbs · Browse/Aggregate/Search ·
                             profile picker) over FileTree + Preview
components/CompareView.tsx   union tree + DiffPreview for two refs
components/TextFileView.tsx  the notes editor (checkbox overlay, list markers)
components/FileView.tsx      the plain-file viewers: image, sheet
                             grid (xlsx/xlsm/csv), docx HTML, slides, mail,
                             zip browser, json/xml text; nests for inner files
components/VersionNoteModal  the mandatory what-changed dialog
components/FindBar.tsx       the one find bar + the DOM find hook every
                             readable pane uses (lib/findInPage.ts is the
                             engine: flattened-text matching, CSS Custom
                             Highlight painting, no DOM mutation)
components/TasksPopover.tsx  title bar, right: every job, running or
                             finished, with its log; always shown ("No tasks"
                             when idle)
components/AcrtacProjectList THE AcRTAC picker (single or multi), over the
                             shared list in lib/acrtacProjects.ts
lib/events.ts, lib/jobs.ts   the event stream and the live job store;
                             useToolJob follows one job through them
lib/fileNodes.ts             tree walking/naming helpers (findLeafFor,
                             refLabel, …) shared by sidebar, panes, tools
lib/projectList.ts           THE project list (with the archived subset),
                             live via the `projects` event; every project
                             picker reads it and projectOptions() orders it
lib/settings.ts              settings, loaded before first render and read
                             synchronously; saveSettingSoon debounces
```

A dropped event stream shows an amber "Reconnecting…" in the title bar; on reconnect the window
re-reads the tree and the project list and gets a fresh job snapshot.

Ctrl+F belongs to the pane being read (atlas page, inspection, comparison,
PDF); the file-tree filter keeps it when that pane has no find, and answers
to Ctrl+Shift+F always. PDFs answer with pages: `services/pdfText.js` reads
the text layer with PDFium, the bar lists page hits, and picking one scrolls
the viewer there, where the term is highlighted on the page. A scanned PDF
has no text layer and says so.

PDF viewer (components/PdfPages.tsx, lib/pdfjs.ts): pdf.js draws the pages,
the toolbar is ours (page box "3 of 12", ‹ ›, zoom − / +; a PDF opens fitted
to the pane's width and keeps fitting as the pane resizes until zoomed), so it
wears the app's theme instead of Chromium's grey viewer. One viewer for tree
PDFs and PDFs inside zips or email attachments.
- Pages scroll continuously and stay paper-white in both themes; only pages
  within about a view-and-a-half are drawn, and far pages give their
  canvases back, so a 600-page set opens as fast as a one-pager. Each page
  is sized like page 1 until drawn. Zoom keeps the same spot in view.
- A text layer sits over each drawn page: text selects and copies, and the
  find term is painted with the CSS Custom Highlight API (no DOM changes).
  A match split across two text runs is not painted; its page jump works.
- Everything is offline: the worker is bundled, and vite.config.ts serves
  pdf.js's standard fonts, image decoders (JBIG2/JPEG 2000 for scans) and
  colour profile at /pdfjs/ — from node_modules in dev, copied into dist on
  build. The CJK CMaps (1.7 MB) are left out. The viewer and pdf.js load
  the first time a PDF opens, not with the app.
- Dropped against Chromium's viewer: thumbnails, annotation tools, print.
  Double-click the file in the tree to use the PDF program for those.

Selection model (lib/useTreeSelection.ts): `selected` (the highlighted row:
a live entry, a version, or a folder) and `held` rows beside it
(ctrl/shift+click). What the editor shows is the active tab
(lib/useEditorTabs.ts), not the selection. ⇆ on a version row opens a
comparison tab against the live entry; two held rows of one kind offer
Compare.

## Decisions taken

- Canvas, linker, CommModel, network review: **removed** (2026-09-02).
- Notes are `.txt` files in the tree; the notes.json service is gone.
- No migration of pre-tree project layouts (old rtac/rdb/scd/sw stores are
  simply ignored).
- Compare = any two same-kind refs; the same-artifact version compare is the
  one-click case.
- AcRTAC downloads land in the currently selected folder.
- Few dependencies (2026-11-11). HTTP, uploads, PNG writing, Word-to-HTML
  and Outlook .msg reading are in-house (`lib/router.js`, `lib/png.js`,
  `lib/extract/wordHtml.js`, `lib/extract/msg.js`). The Geist fonts are
  vendored in `frontend/src/fonts/`. What stays does work that is not
  reasonable to rewrite: pdfium (PDF render/text), pdf-lib (PDF layer
  edits), fast-xml-parser, fflate, cfb and
  postal-mime (MIME). QuickSet backups are read without Postgres: WinZip-AES
  ZIP reading and the pg_dump parser are in-house
  (`services/tools/quickset/`). Install scripts are opt-in through
  `allowScripts`.
