# Projector

A settings workbench for substation devices. One project = one folder tree
holding everything a job is — RTAC exports (via the AcRTAC database or a
folder upload), RDB relay databases, SEL Architect / SCD files, switch
settings exports, PDFs, and plain-text notes — versioned in place, git-style,
and inspectable/comparable without leaving the app.

See `DESIGN.md` for the current design.

## The workbench

The window is laid out like VS Code: a title bar (project switcher, command
center), an activity bar down the left (Explorer, Todo, Test, Tools, Atlas,
theme), the explorer sidebar, tabs for open files and comparisons,
and background tasks and connection status at the title bar's right end.
It wears the GitHub Copilot desktop app's look: GitHub's dark palette, soft
rounded corners and pill-shaped tabs. Dark by default; the theme switch is at
the foot of the activity bar.

| Key | Does |
|-----|------|
| Ctrl+P | Go to a file in the project |
| Ctrl+Shift+P, F1 | Run a command (views, tools, projects, tabs, theme) |
| Ctrl+B | Show / hide the explorer |
| Ctrl+W | Close the active tab |
| Ctrl+Tab, Ctrl+PageDown / PageUp | Next / previous tab |

## The tree

The explorer is the whole model: a real folder structure you organize
yourself. Every entry shows its timestamp and its **version note** — adding a
same-named file does not overwrite or duplicate; it stacks a **new version**
(mandatory "what changed" note), and the `vN` badge accordions out the full
history. Old versions open, inspect, and compare like anything else.

Every file you open gets a tab of its own, which stays until you close it
(✕, middle-click or Ctrl+W).

- **Click** a settings artifact → Inspect (settings tree + preview; RTAC also
  gets Aggregate; everything gets Search).
- **Click** a `.txt` → the built-in notes editor (checkboxes, lists).
- **Click** any other file → details + open with the OS default app
  (double-click opens directly).
- **⇆ on a version** → compare it against the current version (a tab).
- **Ctrl+click** a second artifact of the same kind → compare those two.
- **Drag** rows between folders; **drop** OS files anywhere to add them.

## Finding things

**Ctrl+F** searches whatever you are reading, in place:

- **Atlas page** — words in the open guide, highlighted, `Enter` /
  `Shift+Enter` to step. Matches run across markup and line breaks, so a
  phrase half of which is bold still matches.
- **Inspect / Compare** — words in the panes on screen (settings tree,
  settings, sheets, diff rows). What is off screen it cannot see, so the bar
  offers **whole artifact**, which hands the term to Inspect's Search.
- **PDF** — the backend reads the document's text layer and answers with
  **pages**: every hit listed with the line it sits in; click one and the
  viewer scrolls there with the term highlighted on the page. A scanned PDF
  has no text to find (there is no OCR).

**Ctrl+Shift+F** always filters the file tree by name (and plain **Ctrl+F**
does too whenever the pane on the right has no find of its own). There is no
search across the contents of a project's files.

## Running

- Dev: `npm run dev` in `backend/` and `frontend/` (Vite proxies `/api`).
- Desktop: `npm run app` at the root (the node:http backend runs in its own
  Electron utility process, restarted if it crashes).
- Package for Windows: `npm run dist`.

## Projects

The project switcher (title bar, left; or click the project in the status
bar) creates, renames, and deletes projects.
**Archive** a finished one from its row (⇩) to file it under the menu's
collapsed Archive section — it stays fully usable, it just stops crowding
the list and the tools' project pickers lead with active projects.

## Copilot

The sparkle under Explorer opens GitHub Copilot's agent, working in the open
project: ask it to read, edit or create files, or run commands. It asks before
changing anything (or, with "Allowing everything" switched on in its header,
just does it), and every file it changes is saved as a new version
("Copilot: <your prompt>"). It works on the whole project folder; to point it
at a file, name it, or drag it from the explorer to type its path. The icon
shows when it is working, waiting for you, or done.

It also has the whole public SEL documentation library — every instruction
manual, application guide, data sheet and note — and looks things up there on
its own when a question touches SEL products, citing document and page. That
is the same index Atlas searches; build it with `npm run sel:index -- --text
<the sel folder>` from the text export, or `npm run sel:index` from the PDFs.

It uses the Copilot sign-in already on the computer (the Copilot app, or
`copilot login` / `gh auth login`); your organization must allow Copilot CLI.

### RTAC testing

Copilot can test RTAC logic on the bench RTACs: ask it to write a test plan
for a project (from the FDS and the RTAC export). Everything it makes goes in
a `Testing` folder at the top of the project, created on first use. It makes a
test copy of the export, `Testing/<name> (test).rtac`, with a `TEST_IN` virtual tag list mapped by the
Tag Processor onto the tags the logic reads, writes the plan as
`Testing/<name>.rtactest.json`, and runs it. You can also open any plan and
press Run. Run does everything: if the RTAC isn't already running that version
of the test copy, it imports it into AcRTAC and loads it first (minutes);
otherwise it starts testing at once. Each run saves `Testing/<plan> report.html` (a new
version per run): pass/fail per test and step, what was read and when, and
the requirement each test covers. Timing is to about 0.2 s. Loading a test
copy needs AcSELerator (Windows).

## Todo, Test, Tools & Atlas

Machine-global, in the activity bar beside any project:

- **Todo** — a scratch list.
- **Test** — the bench test network as it stands: the SEL-2730M's VLANs,
  which bench device sits on each, and each RTAC's Eth_02 address and
  running project. Drag a device onto another VLAN to move its switch port;
  click an RTAC to upload an AcRTAC project to it.
- **Tools** — HMI tag tester, SEL terminal, switch settings, QuickSet
  extract, RTAC exporter, drawing generator, DAC SIM converter, CLECO DAC
  inits, and Automatic FAT → Excel.
- **Atlas** — the field-knowledge reference.
