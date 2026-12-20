import type {
  AggregateResult,
  DacInitLookup,
  ArtifactProfile,
  CompareItem,
  CompareTree,
  DwgenResult,
  FileNode,
  HmiReport,
  PdfSearchResult,
  ProjectItem,
  ProjectTree,
  QuicksetExtract,
  QuicksetResult,
  AcrtacProjectList,
  SearchResults,
  SwsetGenerateResult,
  SwsetModel,
  Todo,
  TodoFields,
  TodoStatus,
  ToolJob,
  FileViewModel,
  InnerChain,
} from './types'

// Every endpoint speaks JSON, including failures: { error } with a status.
async function parse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.error ?? `${res.status} ${res.statusText}`)
  }
  return res.json()
}

export async function get<T>(url: string): Promise<T> {
  return parse(await fetch(url))
}

export async function send<T>(url: string, method: string, body?: unknown): Promise<T> {
  const isForm = body instanceof FormData
  const res = await fetch(url, {
    method,
    headers: body === undefined || isForm ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  })
  return parse(res)
}

/** The running build, shown in the project menu. Null when the server predates it. */
export async function appVersion(): Promise<string | null> {
  const health = await get<{ ok: boolean; version?: string | null }>('/api/health')
  return health.version ?? null
}

/**
 * The todo board — machine-global, not project state. It lives in the data
 * directory rather than localStorage because the packaged app listens on port
 * 0, so its origin changes every launch and browser-side storage does not
 * survive a restart. Writes are one card at a time and return the board.
 */
export async function listTodos(): Promise<Todo[]> {
  return (await get<{ todos: Todo[] }>('/api/todos')).todos
}

export async function createTodo(fields: TodoFields): Promise<Todo[]> {
  return (await send<{ todos: Todo[] }>('/api/todos', 'POST', fields)).todos
}

export async function updateTodo(id: string, fields: TodoFields): Promise<Todo[]> {
  return (await send<{ todos: Todo[] }>(`/api/todos/${encodeURIComponent(id)}`, 'PATCH', fields)).todos
}

export async function deleteTodo(id: string): Promise<Todo[]> {
  return (await send<{ todos: Todo[] }>(`/api/todos/${encodeURIComponent(id)}`, 'DELETE')).todos
}

/** Into `status`, above card `before` — null for the bottom of the column. */
export async function moveTodo(id: string, status: TodoStatus, before: string | null): Promise<Todo[]> {
  return (await send<{ todos: Todo[] }>(`/api/todos/${encodeURIComponent(id)}/move`, 'POST', { status, before })).todos
}

export async function clearDoneTodos(): Promise<Todo[]> {
  return (await send<{ todos: Todo[] }>('/api/todos/clear-done', 'POST')).todos
}

/** Machine settings — tool paths and window preferences, never credentials.
 *  Read them through lib/settings, which holds the loaded copy. */
export function fetchSettings(): Promise<Record<string, unknown>> {
  return get('/api/settings')
}

/** Shallow-merge; a null value removes the key. */
export function updateSettings(
  patch: Record<string, unknown>,
  init?: { keepalive?: boolean },
): Promise<Record<string, unknown>> {
  if (init?.keepalive) {
    // Page teardown: fetch() with keepalive outlives the window, send() would not.
    return fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
      keepalive: true,
    }).then(() => ({}))
  }
  return send('/api/settings', 'PATCH', patch)
}

// Everything except the project list itself is scoped to one project.
const base = (project: string) => `/api/projects/${encodeURIComponent(project)}`

// --- projects -----------------------------------------------------------------

/** Every project, plus the names filed under Archive (a subset). Read it
 *  through lib/projectList, which shares one live copy across the window. */
export function listProjects(): Promise<{ projects: string[]; archived: string[] }> {
  return get('/api/projects')
}

export function setProjectArchived(name: string, archived: boolean): Promise<unknown> {
  return send(`/api/projects/${encodeURIComponent(name)}/archived`, 'PUT', { archived })
}

export function createProject(name: string): Promise<{ name: string }> {
  return send('/api/projects', 'POST', { name })
}

/** Delete a project and everything in it — its whole file tree and history. */
export function deleteProject(name: string): Promise<unknown> {
  return send(`/api/projects/${encodeURIComponent(name)}`, 'DELETE')
}

export function renameProject(name: string, nextName: string): Promise<{ name: string }> {
  return send(`/api/projects/${encodeURIComponent(name)}`, 'PATCH', { name: nextName })
}

// --- RTAC intake (downloads from AcRTAC, exported-folder uploads) ------------

/** Download a database project into `dir` as <name>.rtac — a NEW VERSION when
 * that entry already exists there. `into` targets an existing .rtac entry by
 * name instead (versioning a renamed export). It runs as a job (the tasks
 * popover shows it); the entry appears in the tree once it lands. */
export async function startRtacExport(
  project: string,
  dir: string,
  name: string,
  note: string,
  into?: string,
): Promise<void> {
  await send(`${base(project)}/artifacts/rtac/export`, 'POST', { dir, name, note, into })
}

/** The entries an exported-folder upload of these paths would add — the
 *  backend's own grouping (a PARENT of several exports is several entries),
 *  so the note dialog can name them before any bytes move. */
export async function previewRtacFolder(project: string, paths: string[]): Promise<string[]> {
  return (await send<{ names: string[] }>(`${base(project)}/artifacts/rtac/upload/preview`, 'POST', { paths })).names
}

/** Upload exported RTAC XML folders into `dir`, as picked or dropped — the
 * backend groups the paths into exports (see previewRtacFolder). Uploads
 * basename filenames, so the paths ride in a parallel field, index-aligned. */
export function uploadRtacFolder(
  project: string,
  dir: string,
  files: { file: File; path: string }[],
  note: string,
): Promise<{ added: { path: string; files: number }[] }> {
  const form = new FormData()
  form.append('dir', dir)
  form.append('note', note)
  form.append('paths', JSON.stringify(files.map((entry) => entry.path)))
  for (const entry of files) {
    form.append('files', entry.file)
  }
  return send(`${base(project)}/artifacts/rtac/upload`, 'POST', form)
}

/** Aggregate a list of setting names across one RTAC export's objects. */
export function aggregateSettings(
  project: string,
  path: string,
  terms: string[],
  files: string[],
): Promise<AggregateResult> {
  return send(`${base(project)}/artifacts/aggregate`, 'POST', { path, terms, files })
}

// --- compare ------------------------------------------------------------------
// Refs address artifacts by tree path ("a.rdb", "dir/x.scd::IED_1", or an
// archived version's ".versions/…" path); the kind is derived server-side.

function comparePair(original: string, updated: string): string {
  return `original=${encodeURIComponent(original)}&updated=${encodeURIComponent(updated)}`
}

export function fetchCompareTree(
  project: string,
  original: string,
  updated: string,
): Promise<CompareTree> {
  return get(`${base(project)}/compare/tree?${comparePair(original, updated)}`)
}

export function fetchCompareItem(
  project: string,
  original: string,
  updated: string,
  file: string,
): Promise<CompareItem> {
  return get(`${base(project)}/compare/item?${comparePair(original, updated)}&file=${encodeURIComponent(file)}`)
}

// --- project files -------------------------------------------------------------
// Entry paths are store-relative with forward slashes ('' = the root).

export async function listFiles(project: string): Promise<FileNode[]> {
  const body = await get<{ tree: FileNode[] }>(`${base(project)}/files`)
  return body.tree
}

/** Upload into `dir`, stamped with the batch's version note. A name already
 * present there becomes that entry's NEW VERSION (old bytes archived). */
export function uploadFiles(
  project: string,
  dir: string,
  files: File[],
  note: string,
  /** Existing entry this (single-file) upload supersedes — the entry takes
   *  the uploaded file's name, its history riding along. */
  versionOf?: string,
): Promise<{ added: string[] }> {
  const form = new FormData()
  form.append('dir', dir)
  form.append('note', note)
  if (versionOf) form.append('versionOf', versionOf)
  for (const file of files) form.append('files', file)
  return send(`${base(project)}/files/upload`, 'POST', form)
}

export function createFileFolder(project: string, dir: string, name: string): Promise<unknown> {
  return send(`${base(project)}/files/folder`, 'POST', { dir, name })
}

export function renameFileEntry(project: string, path: string, name: string): Promise<unknown> {
  return send(`${base(project)}/files/entry`, 'PATCH', { path, name })
}

/** A path a bulk call could not handle, and why. */
export interface EntryFailure {
  path: string
  error: string
}

/** Move entries into `to` ('' = root) as one operation; each carries on past
 *  a failing path. `moved` gives every new path. */
export function moveFileEntries(
  project: string,
  paths: string[],
  to: string,
): Promise<{ moved: { from: string; to: string }[]; failed: EntryFailure[] }> {
  return send(`${base(project)}/files/move`, 'POST', { paths, to })
}

/** Delete entries (with their versions) as one operation; each carries on
 *  past a failing path. */
export function deleteFileEntries(
  project: string,
  paths: string[],
): Promise<{ removed: string[]; failed: EntryFailure[] }> {
  return send(`${base(project)}/files/remove`, 'POST', { paths })
}

/** Open the file with the OS default app (the backend runs on this machine). */
export function openFileEntry(project: string, path: string): Promise<unknown> {
  return send(`${base(project)}/files/open`, 'POST', { path })
}

/** Show an entry ('' = the project root) in the OS file manager. */
export function revealFileEntry(project: string, path: string): Promise<unknown> {
  return send(`${base(project)}/files/reveal`, 'POST', { path })
}

/** Commit a working copy's in-place edits (Excel saving over the live file)
 * as a NEW VERSION — the pre-edit snapshot archives as the superseded
 * version, under the mandatory note. */
export function recordFileEdit(project: string, path: string, note: string): Promise<unknown> {
  return send(`${base(project)}/files/record-edit`, 'POST', { path, note })
}

/** Throw the in-place edits away: restore the pre-edit snapshot. */
export function discardFileEdit(project: string, path: string): Promise<unknown> {
  return send(`${base(project)}/files/discard-edit`, 'POST', { path })
}

/** A text file's content, for the built-in editor. */
export async function readTextFile(project: string, path: string): Promise<string> {
  return (await get<{ text: string }>(`${base(project)}/files/text?path=${encodeURIComponent(path)}`)).text
}

/** Same-origin URL for a file's raw bytes, for the preview pane's PDF viewer. */
export function fileRawUrl(project: string, path: string): string {
  return `${base(project)}/files/raw?path=${encodeURIComponent(path)}`
}

/**
 * Find a string inside a PDF — the embedded viewer has no find of its own,
 * so the backend reads the document's text and answers with pages. An empty
 * query just reads it, which is how the find bar warms a big document before
 * the first keystroke.
 */
export function searchPdfFile(
  project: string,
  path: string,
  query: string,
  inner: InnerChain = [],
): Promise<PdfSearchResult> {
  const params = new URLSearchParams({ path, q: query })
  if (inner.length) params.set('inner', JSON.stringify(inner))
  return get(`${base(project)}/files/pdf-search?${params}`)
}

function fileParams(path: string, inner: InnerChain): URLSearchParams {
  const params = new URLSearchParams({ path })
  if (inner.length) params.set('inner', JSON.stringify(inner))
  return params
}

/** What the in-app viewer draws for a file (or a file inside a zip/email). */
export function fetchFileView(project: string, path: string, inner: InnerChain = []): Promise<FileViewModel> {
  return get(`${base(project)}/files/view?${fileParams(path, inner)}`)
}

/** Raw bytes of a file or of a file inside a container, typed by its name. */
export function fileBytesUrl(project: string, path: string, inner: InnerChain = []): string {
  return inner.length
    ? `${base(project)}/files/inner-raw?${fileParams(path, inner)}`
    : fileRawUrl(project, path)
}

/** Open a file inside a zip or email with the OS default app. */
export function openInnerFile(project: string, path: string, inner: InnerChain): Promise<unknown> {
  return send(`${base(project)}/files/open-inner`, 'POST', { path, inner })
}

/** Save a text file in place (creates it when new). Not a version. */
export function saveTextFile(project: string, path: string, text: string): Promise<unknown> {
  return send(`${base(project)}/files/text`, 'PUT', { path, text })
}

// --- artifacts (inspect) --------------------------------------------------------

/** The profiles inside one artifact (RDB relays, SCD IEDs, the one switch). */
export async function fetchArtifactProfiles(project: string, path: string): Promise<ArtifactProfile[]> {
  const body = await get<{ profiles: ArtifactProfile[] }>(
    `${base(project)}/artifacts/profiles?path=${encodeURIComponent(path)}`,
  )
  return body.profiles
}

export function fetchArtifactTree(project: string, ref: string): Promise<ProjectTree> {
  return get(`${base(project)}/artifacts/tree?ref=${encodeURIComponent(ref)}`)
}

export function fetchArtifactItem(project: string, ref: string, file: string): Promise<ProjectItem> {
  return get(
    `${base(project)}/artifacts/item?ref=${encodeURIComponent(ref)}&file=${encodeURIComponent(file)}`,
  )
}

// --- search -------------------------------------------------------------------

/** Search one artifact's parsed items (names, settings, points, tables, logic). */
export function searchArtifact(project: string, ref: string, query: string): Promise<SearchResults> {
  const params = new URLSearchParams({ ref, q: query })
  return get(`${base(project)}/search?${params}`)
}

// --- tools (global utilities beside the projects) ------------------------------

const toolRun = (tool: string, run: string) =>
  `/api/tools/${encodeURIComponent(tool)}/runs/${encodeURIComponent(run)}`

// --- background work (the job registry) and the AcRTAC project list --------

/** One job in full, result included. Live state arrives on the event stream
 *  (lib/jobs.ts); this is for the result, once. */
export function fetchJob(id: string): Promise<ToolJob> {
  return get(`/api/jobs/${encodeURIComponent(id)}`)
}

/** Forget a finished job (the tasks popover's ✕). */
export function dismissJob(id: string): Promise<unknown> {
  return send(`/api/jobs/${encodeURIComponent(id)}`, 'DELETE')
}

/** Stop a running job (the tasks popover's ■); it settles as "Aborted". */
export function abortJob(id: string): Promise<unknown> {
  return send(`/api/jobs/${encodeURIComponent(id)}/abort`, 'POST')
}

/** Start a failed job again (the tasks popover's ↻). */
export function retryJob(id: string): Promise<{ job: string }> {
  return send(`/api/jobs/${encodeURIComponent(id)}/retry`, 'POST')
}

export function clearFinishedJobs(): Promise<unknown> {
  return send('/api/jobs', 'DELETE')
}

/** The AcRTAC database's projects — cached server-side after the first read. */
export function fetchAcrtacProjects(): Promise<AcrtacProjectList> {
  return get('/api/acrtac/projects')
}

/** Re-read the database, then the list. */
export function refreshAcrtacProjects(): Promise<AcrtacProjectList> {
  return send('/api/acrtac/projects/refresh', 'POST')
}

/** Browser-navigable download URL for one run output file. */
export function toolRunFileUrl(tool: string, run: string, path: string): string {
  return `${toolRun(tool, run)}/file?path=${encodeURIComponent(path)}`
}

/** Copy one run output into a project's Files store (never overwrites). */
export function saveToolFileToProject(args: {
  project: string
  tool: string
  run: string
  path: string
  /** Target folder inside the project's files ('' = root). */
  dir?: string
  /** Stored name; defaults to the file's own basename. */
  name?: string
}): Promise<{ added: string[] }> {
  return send('/api/tools/save-to-project', 'POST', args)
}

/** Run the HMI Tag Tester over one uploaded .hprj/.hprb. */
export function analyzeHmi(file: File): Promise<HmiReport> {
  const form = new FormData()
  form.append('file', file)
  return send('/api/tools/hmi/analyze', 'POST', form)
}

// --- SEL terminal --------------------------------------------------------------

/** Open a relay session; the id feeds the stream/input/close calls below. */
export function openTerminal(args: {
  host: string
  port?: number
  transport?: 'telnet' | 'tcp'
}): Promise<{ sessionId: string }> {
  return send('/api/tools/terminal/open', 'POST', args)
}

/** The SSE stream of relay output: `data` events (JSON string payloads) until
 * a `closed` event carries the reason. */
export function terminalStreamUrl(sessionId: string): string {
  return `/api/tools/terminal/${encodeURIComponent(sessionId)}/stream`
}

export function sendTerminalInput(sessionId: string, data: string): Promise<unknown> {
  return send(`/api/tools/terminal/${encodeURIComponent(sessionId)}/input`, 'POST', { data })
}

export function closeTerminal(sessionId: string): Promise<unknown> {
  return send(`/api/tools/terminal/${encodeURIComponent(sessionId)}/close`, 'POST')
}

// --- QuickSet Extract ----------------------------------------------------------

/** What the backend needs to read a backup from disk: the slice to send. */
export interface QuicksetLocated {
  kind: 'zip' | 'dump'
  range: { start: number; end: number }
  encrypted?: boolean
  entry?: unknown
}

/**
 * Find DMData.dump inside a backup on disk without sending the file: post
 * its tail, and any further byte range the backend asks for, until it can
 * name the slice that holds the dump.
 */
export async function locateQuicksetBackup(file: File): Promise<QuicksetLocated> {
  const ranges: { start: number; end: number }[] = [
    { start: Math.max(0, file.size - 128 * 1024), end: file.size },
  ]
  for (let round = 0; round < 6; round += 1) {
    const form = new FormData()
    form.append('name', file.name)
    form.append('size', String(file.size))
    for (const r of ranges) form.append('range', file.slice(r.start, r.end), String(r.start))
    const answer = await send<QuicksetLocated & { need?: { start: number; end: number } }>(
      '/api/tools/quickset/locate', 'POST', form,
    )
    if (!answer.need) return answer
    ranges.push(answer.need)
  }
  throw new Error('could not read the ZIP directory')
}

/** Start reading a located backup; then send its slice with sendQuicksetSlice. */
export function startQuicksetRead(
  name: string,
  password: string,
  located: QuicksetLocated,
): Promise<{ run: string; job: string }> {
  return send('/api/tools/quickset/start', 'POST', { name, password, located })
}

/** Start reading a backup that is a project file (read in place). */
export function startQuicksetProjectRead(
  project: string,
  path: string,
  password: string,
): Promise<{ run: string; job: string }> {
  return send('/api/tools/quickset/start', 'POST', { project, path, password })
}

/** Stream the located slice of the file to the waiting read. */
export async function sendQuicksetSlice(run: string, file: File, located: QuicksetLocated): Promise<void> {
  const res = await fetch(`/api/tools/quickset/${encodeURIComponent(run)}/data`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file.slice(located.range.start, located.range.end),
  })
  await parse(res)
}

export function fetchQuicksetResult(run: string): Promise<QuicksetResult> {
  return get(`/api/tools/quickset/${encodeURIComponent(run)}/result`)
}

/** The run's device browser, opened in the system browser. */
export function quicksetViewerUrl(run: string): string {
  return `/api/tools/quickset/${encodeURIComponent(run)}/viewer/viewer.html`
}

export function extractQuicksetSettings(
  run: string,
  settings: string[],
): Promise<QuicksetExtract> {
  return send(`/api/tools/quickset/${encodeURIComponent(run)}/extract`, 'POST', { settings })
}

// --- DAC SIM Converter ----------------------------------------------------------

/** The whole pipeline as one job: stage the picked DAC exports (settings.json
 * is generated server-side), convert, and land the simulator projects back
 * in the project's tree. `masterIp` is one address for the whole run. */
export function generateDacsim(project: string, payload: {
  schemes: {
    schemeName: string
    dacPath: string
    dacIps: string[]
    remoteIps: string[]
  }[]
  masterIp: string
}): Promise<{ job: string; run: string }> {
  return send('/api/tools/dacsim/generate', 'POST', { project, ...payload })
}

/** Land a finished run's simulator projects in the project's tree — the
 *  explicit "Save to project" click (nothing lands at generate time). */
export function saveDacsimRun(project: string, run: string): Promise<{ placed: string[] }> {
  return send(`/api/tools/dacsim/${encodeURIComponent(run)}/save`, 'POST', { project })
}

// --- CLECO DAC Inits ----------------------------------------------------------

/** Generate device init blocks into a run-local copy of a DAC .rtac project.
 *  Nothing lands in the tree until saveDacInitRun. */
export function generateDacInit(project: string, payload: {
  path: string
  params: Record<string, string>
  reclosers: unknown[]
  transformers: unknown[]
  feedersBreakers: unknown[]
  connectors: unknown[]
  /** Identifiers already in the project whose init blocks should be
   *  regenerated in place; anything left out is reported as a conflict. */
  overwrite: string[]
}): Promise<{ job: string; run: string }> {
  return send('/api/tools/dacinit/generate', 'POST', { project, ...payload })
}

/** The reclosers a DAC .rtac already initializes — the form prefills an
 *  existing one's capacity and switch mode, and generate updates it in place. */
export function lookupDacInit(project: string, path: string): Promise<DacInitLookup> {
  return send('/api/tools/dacinit/lookup', 'POST', { project, path })
}

/** Land the run's modified project as a new version of the source .rtac entry. */
export function saveDacInitRun(project: string, run: string): Promise<{ placed: string; note: string }> {
  return send(`/api/tools/dacinit/${encodeURIComponent(run)}/save`, 'POST', { project })
}

// --- Automatic FAT -> Excel ----------------------------------------------------

/** One input of the FAT converter: an upload, or a file in a project's tree. */
export type FatInput = { file: File } | { project: string; path: string }

/** Convert an automatic-FAT report into a FAT workbook's checkout sheets, as
 *  one job. Nothing lands in the tree until saveFatSheetsRun. */
function appendFatInput(form: FormData, field: 'workbook' | 'report', input: FatInput) {
  if ('file' in input) form.append(field, input.file)
  else {
    form.append(`${field}Project`, input.project)
    form.append(`${field}Path`, input.path)
  }
}

/** A report's feeders, in report order, with how many tests each has. */
export function fetchFatFeeders(report: FatInput): Promise<{ title: string; feeders: { feeder: string; tests: number }[] }> {
  const form = new FormData()
  appendFatInput(form, 'report', report)
  return send('/api/tools/fatsheets/feeders', 'POST', form)
}

export function generateFatSheets(args: {
  workbook: FatInput
  report: FatInput
  engineer: string
  /** Limit the run to these feeders. */
  feeders: string[]
  /** Which feeder sits under which substation, and each band's colour ('#RRGGBB'). */
  bands: { name: string; color: string; feeders: string[] }[]
}): Promise<{ job: string; run: string }> {
  const form = new FormData()
  appendFatInput(form, 'workbook', args.workbook)
  appendFatInput(form, 'report', args.report)
  form.append('engineer', args.engineer)
  form.append('feeders', JSON.stringify(args.feeders))
  form.append('bands', JSON.stringify(args.bands))
  return send('/api/tools/fatsheets/generate', 'POST', form)
}

/** Land the converted workbook as a new version of the project entry it was
 *  made from. */
export function saveFatSheetsRun(run: string): Promise<{ project: string; placed: string; note: string }> {
  return send(`/api/tools/fatsheets/${encodeURIComponent(run)}/save`, 'POST', {})
}

// --- AcRTAC actions (the project tree's actions on an RTAC entry) ---------------

/** Import RTAC tree entries into the AcRTAC database, as ONE pollable job
 *  (the batch runs in order through a single AcRTAC session). */
export function startAcrtacImport(project: string, payload: {
  items: {
    /** Tree path of the .rtac entry. */
    path: string
    /** What the database project will be called. */
    name: string
  }[]
  deviceType: string
  firmware: string
}): Promise<{ job: string }> {
  return send('/api/tools/acrtac/import', 'POST', { project, ...payload })
}

/** Launch the AcSELerator RTAC GUI on the database project called `name`,
 *  as a pollable job (double-click on an RTAC tree entry). */
export function startAcrtacOpen(name: string): Promise<{ job: string }> {
  return send('/api/tools/acrtac/open', 'POST', { name })
}

// --- SWSET (switch settings editor) --------------------------------------------

/** Parse a switch Configuration XML into the editable model. */
export function parseSwsetXml(file: File): Promise<SwsetModel> {
  const form = new FormData()
  form.append('file', file)
  return send('/api/tools/swset/parse', 'POST', form)
}

/** Apply edited values onto the run's baseline; the updated XML lands in the run. */
export function generateSwsetXml(
  run: string,
  tables: Record<string, { fields?: Record<string, string>; rows?: Record<string, string>[] }>,
): Promise<SwsetGenerateResult> {
  return send(`/api/tools/swset/${encodeURIComponent(run)}/generate`, 'POST', { tables })
}

// --- RTAC Exporter -------------------------------------------------------------

/** List the AcRTAC database's projects (the bridge logs in itself). */
/** Start the bulk export job; poll the job id for results. */
export function startRtacExportJob(args: {
  projects: string[]
  format: 'xml' | 'exp'
  projectPassword?: string
}): Promise<{ job: string; run: string }> {
  return send('/api/tools/rtac-export/export', 'POST', args)
}

// --- Test network ---------------------------------------------------------------

/** One bench device: its identifier ("3555-1"), its kind, the network IP it
 *  is reached at (optional for Other), and the switch it is plugged into (by
 *  IP; '' for none) with its port there. Relays may carry a Telnet port (23) and a level 1
 *  password (blank = SEL's factory OTTER). */
export interface BenchDevice {
  id: string
  kind: 'rtac' | 'relay' | 'pc' | 'other'
  networkIp: string
  port: string
  switch: string
  telnetPort?: number
  /** An RTAC's web login user (blank = SEL), or the user Remote Desktop fills in for a PC. */
  user?: string
  /** A relay's level 1 password (blank = OTTER), or an RTAC's web password (blank = SEL). */
  password?: string
}

/** One switch tab: a name and its IP (all SEL-2730M). */
export interface TestSwitch {
  name: string
  ip: string
  /** Its web login (blank = SEL / SEL). */
  user?: string
  password?: string
}

export interface TestVlan {
  vid: number
  name: string
  untagged: number[]
  tagged: number[]
}

/** What one bench RTAC (Eth_02, project) or relay (ID) said when the
 *  network was read. */
export interface TestDeviceState {
  id: string
  kind?: 'rtac' | 'relay' | 'pc'
  /** The ports the card shows ('A.B.C.D/prefix'), as last read. */
  addresses?: Record<string, { ip: string | null; gateway: string | null }>
  eth02?: string | null
  gateway?: string | null
  project?: { name: string; state: string } | null
  model?: string | null
  fid?: string | null
  deviceId?: string | null
  /** A relay's last settings summary, if one was read. */
  settings?: RelaySummary | null
  error: string | null
}

export interface TestSwitchState {
  name: string
  ip: string
  ports: number[]
  vlans: TestVlan[]
  error: string | null
}

export interface TestScan {
  at: string
  /** The bench table the scan ran against. */
  bench: BenchDevice[]
  switches: TestSwitchState[]
  devices: TestDeviceState[]
}

export function fetchTestNetwork(): Promise<{ scan: TestScan | null; scanning: boolean }> {
  return get('/api/test-network')
}

export function scanTestNetwork(): Promise<TestScan> {
  return send('/api/test-network/scan', 'POST', {})
}

export async function fetchSwitches(): Promise<TestSwitch[]> {
  return (await get<{ switches: TestSwitch[] }>('/api/test-network/switches')).switches
}

/** Whole-list replace; `moved` ({old IP: new IP}) takes a switch's devices
 *  along to its new address. Devices on a removed switch are left on none. */
export async function saveSwitches(switches: TestSwitch[], moved: Record<string, string> = {}): Promise<TestSwitch[]> {
  return (await send<{ switches: TestSwitch[] }>('/api/test-network/switches', 'PUT', { switches, moved })).switches
}

// --- One bench relay, over Telnet at access level 1 -----------------------------

const relayBase = (device: string) => `/api/test-network/relay/${encodeURIComponent(device)}`

export interface RelayOverview {
  device: string
  model: string | null
  fid: string | null
  partNumber: string | null
  serial: string | null
  deviceId: string | null
  fields: Record<string, string>
  status: string
}

export function fetchRelayOverview(device: string): Promise<RelayOverview> {
  return get(`${relayBase(device)}/overview`)
}

/** What Projector keeps from a relay's settings. */
export interface RelaySummary {
  rid: string | null
  tid: string | null
  group: string | null
  ratios: Record<string, string>
  ports: { port: string; ip: string; subnet: string | null; gateway: string | null; protocol: string | null }[]
  at: string
}

export interface RelaySetting {
  section: string
  key: string
  value: string
}

/** One settings class: '' (active group), G, 1-6, P1-P5/PF, L1-L6, R, F. */
export function fetchRelaySettings(device: string, cls: string): Promise<{ command: string; settings: RelaySetting[]; text: string; at: string }> {
  return get(`${relayBase(device)}/settings?class=${encodeURIComponent(cls)}`)
}

export async function fetchRelaySummary(device: string): Promise<RelaySummary | null> {
  return (await get<{ summary: RelaySummary | null }>(`${relayBase(device)}/summary`)).summary
}

/** Read the relay's settings again and keep the summary. */
export function readRelaySummary(device: string): Promise<RelaySummary> {
  return send(`${relayBase(device)}/summary`, 'POST', {})
}

export type RelayRead = 'met' | 'tar' | 'his' | 'ser' | 'sta'

export function readRelay(device: string, what: RelayRead): Promise<{ command: string; text: string; at: string }> {
  return get(`${relayBase(device)}/read/${what}`)
}

/** One line typed at a relay: its output and the prompt after it, or
 *  `asking` when the relay asked something back (the next line answers). */
export function relayCommand(device: string, command: string, answer = false): Promise<{
  command: string
  text: string
  prompt: string | null
  asking: 'password' | 'text' | null
}> {
  return send(`${relayBase(device)}/command`, 'POST', { command, answer })
}

/** Save event `event`'s CEV report; the job's result drags onto a tree folder. */
export function saveRelayEvent(args: { device: string; event: number }): Promise<{ job: string }> {
  return send('/api/test-network/relay/event', 'POST', args)
}

/** Put bench devices' switch ports on VLAN `vid` (untagged), in one switch
 *  save; resolves to the snapshot with the switch's VLANs as re-read. */
export function moveTestDevices(args: { switchIp: string; devices: string[]; vid: number }): Promise<{ scan: TestScan }> {
  return send('/api/test-network/move', 'POST', args)
}

/** Add VLAN `vid` (no ports), rename it, or delete it (its ports go back to
 *  VLAN 1); resolves to the snapshot with the switch's VLANs as re-read. */
export function editTestVlan(args: {
  switchIp: string
  op: 'add' | 'rename' | 'delete'
  vid: number
  name?: string
}): Promise<{ scan: TestScan | null }> {
  return send('/api/test-network/vlan', 'POST', args)
}

/** Set a bench RTAC's Eth_02 address (always /24, gateway .1); resolves to
 *  the snapshot with that address as re-read. */
export function setTestEth02(args: { device: string; ip: string }): Promise<{ scan: TestScan }> {
  return send('/api/test-network/eth02', 'POST', args)
}

/** One RTAC Ethernet port as its settings page reads. */
export interface RtacPort {
  name: string
  id: number
  ipv4: string | null
  gateway: string | null
  enabled: boolean | null
}

/** Every port on a bench RTAC with its address; `reachedAt` is the network IP. */
export function fetchRtacPorts(device: string): Promise<{ device: string; reachedAt: string; interfaces: RtacPort[] }> {
  return get(`/api/test-network/interfaces?device=${encodeURIComponent(device)}`)
}

/** Set any port's address ('A.B.C.D/prefix') and gateway ('' for none). */
export function setRtacPortIp(args: { device: string; name: string; ip: string; gateway: string }): Promise<{
  name: string
  before: string
  after: string
  changed: boolean
  scan: TestScan | null
}> {
  return send('/api/test-network/ip', 'POST', args)
}

export async function fetchBenchDevices(): Promise<BenchDevice[]> {
  const body = await get<{ devices: BenchDevice[] }>('/api/test-network/devices')
  return body.devices
}

/** Whole-table replace; resolves to the table as saved (trimmed). */
export async function saveBenchDevices(devices: BenchDevice[]): Promise<BenchDevice[]> {
  const body = await send<{ devices: BenchDevice[] }>('/api/test-network/devices', 'PUT', { devices })
  return body.devices
}

/** Merge the saved bench's RTACs into AcRTAC's SEL3530.csv connection list. */
export function writeAcrtacConnections(): Promise<{ file: string; added: string[]; updated: string[]; total: number }> {
  return send('/api/test-network/acrtac-connections', 'POST', {})
}


// --- One bench RTAC, through its JSON API ------------------------------------

const rtacBase = (device: string) => `/api/test-network/rtac/${encodeURIComponent(device)}`

/** What /api/v1/id, /status, /fingerprint and the active project's system
 *  settings said; a part that failed is null with its error in `errors`.
 *  `mark` is the fingerprint Projector last left the RTAC with. */
export interface RtacOverview {
  device: string
  id: {
    SerialNumber?: string
    BIOSVersion?: string
    FID?: { Raw?: string; Product?: string; Type?: string; BuildId?: string; Date?: string }
    Hardware?: { SystemVersion?: string }
    LicensedFeatures?: { Id: string; Name: string }[]
  } | null
  status: {
    Online?: boolean
    Project?: { State?: string }
    Memory?: { UsedBytes?: number; AvailableBytes?: number }
    Storage?: { UsedBytes?: number; AvailableBytes?: number }
    Time?: { Value?: string; Source?: string; Accuracy?: string }
    BootTime?: string
    UpTime?: string
    RAID?: { Status?: string }
  } | null
  fingerprint: string | null
  system: { NominalFrequency?: number; StationName?: string; CompanyName?: string } | null
  errors: Record<string, string>
  mark: { fingerprint: string; project: string | null; at: string } | null
  changed: boolean
}

export interface RtacConnection {
  Name: string
  Manufacturer?: string
  Model?: string
  Service?: string
  VirtualPort?: number
  Status?: 'Online' | 'Offline' | 'Disabled' | string
  MessageCount?: {
    Status?: { Failures?: number; Successes?: number }
    Total?: { Sent?: number; Received?: number }
  }
  Egress?: { Physical?: string; Interface?: string; Address?: string; Port?: number }[]
}

export interface RtacInterface {
  Name: string
  MACAddress?: string
  Link?: boolean
  Enabled?: boolean | string
  Statistics?: {
    Received?: { Bytes?: number; Packets?: { Success?: number; Error?: number; Drop?: number } }
    Transmitted?: { Bytes?: number; Packets?: { Success?: number; Error?: number; Drop?: number; Collision?: number } }
  }
}

export interface RtacPorts {
  Ethernet?: {
    Interface: string
    Enabled: boolean
    TCP?: { Port: number; State: string; Service: string }[]
    UDP?: { Port: number; State: string; Service: string }[]
  }[]
}

export interface RtacSymbol {
  name: string
  type: string | null
  task: string | null
}

export type TagValue = string | number | boolean | null | Record<string, unknown>

export function fetchRtacOverview(device: string): Promise<RtacOverview> {
  return get(`${rtacBase(device)}/overview`)
}

export function fetchRtacConnections(device: string): Promise<{ connections: RtacConnection[] }> {
  return get(`${rtacBase(device)}/connections`)
}

export function fetchRtacNetwork(device: string): Promise<{
  network: { Hostname?: string; Interfaces?: RtacInterface[] } | null
  ports: RtacPorts | null
  errors: Record<string, string>
}> {
  return get(`${rtacBase(device)}/network`)
}

export function fetchRtacSymbols(device: string, filter: string): Promise<{ symbols: RtacSymbol[]; total: number }> {
  return get(`${rtacBase(device)}/tags?filter=${encodeURIComponent(filter)}`)
}

export function writeRtacSymbol(device: string, name: string, value: string | number | boolean): Promise<{ name: string; value: TagValue }> {
  return send(`${rtacBase(device)}/tags`, 'PUT', { name, value })
}

/** Follow tags live (Server-Sent Events); returns a function that stops. */
export function watchRtacSymbols(
  device: string,
  names: string[],
  on: {
    values: (values: { name: string; value: TagValue }[]) => void
    problem: (message: string | null) => void
  },
): () => void {
  const query = names.map((n) => `name=${encodeURIComponent(n)}`).join('&')
  const source = new EventSource(`${rtacBase(device)}/tags/watch?${query}`)
  source.addEventListener('values', (e) => {
    on.problem(null)
    on.values(JSON.parse((e as MessageEvent).data))
  })
  source.addEventListener('problem', (e) => {
    const body = JSON.parse((e as MessageEvent).data)
    on.problem(body.message)
    if (body.fatal) source.close()
  })
  return () => source.close()
}

export function fetchWatchList(project: string): Promise<{ project: string; tags: string[] }> {
  return get(`/api/test-network/rtac/watch-lists?project=${encodeURIComponent(project)}`)
}

export function saveWatchList(project: string, tags: string[]): Promise<{ project: string; tags: string[] }> {
  return send('/api/test-network/rtac/watch-lists', 'PUT', { project, tags })
}

export function fetchRtacProjects(device: string): Promise<{ files: string[]; running: string | null }> {
  return get(`${rtacBase(device)}/projects`)
}

export function deleteRtacProject(device: string, file: string): Promise<{ files: string[]; running: string | null }> {
  return send(`${rtacBase(device)}/projects?file=${encodeURIComponent(file)}`, 'DELETE')
}

/** A file to send: a project tree entry, or one picked from disk. */
export type RtacSource = { project: string; path: string } | File

function withSource(url: string, source: RtacSource, fields: Record<string, string>): Promise<{ job: string }> {
  if (source instanceof File) {
    const form = new FormData()
    for (const [k, v] of Object.entries(fields)) form.append(k, v)
    form.append('file', source)
    return send(`${url}-file`, 'POST', form)
  }
  return send(url, 'POST', { ...fields, source })
}

/** Upload an .exp to the RTAC and (by default) activate it; follow the job. */
export function uploadRtacProject(args: { device: string; source: RtacSource; activate: boolean }): Promise<{ job: string }> {
  return withSource('/api/test-network/rtac/upload', args.source, {
    device: args.device, activate: String(args.activate),
  })
}

export function rtacCommand(args: { device: string; file: string; command: 'Activate' | 'Reload' }): Promise<{ job: string }> {
  return send('/api/test-network/rtac/command', 'POST', args)
}

/** Reboot these RTACs at once (through each one's web page); follow the job. */
/** Open Windows Remote Desktop on bench PC `device`. */
export function openRemoteDesktop(device: string): Promise<{ device: string }> {
  return send('/api/test-network/rdp', 'POST', { device })
}

export function rebootRtacs(devices: string[]): Promise<{ job: string }> {
  return send('/api/test-network/rtac/reboot', 'POST', { devices })
}

/** Send AcRTAC database project `project`: AcRTAC exports it to an .exp
 *  here, then it goes over the RTAC API like any other. Follow the job. */
export function uploadRtacDatabaseProject(args: { device: string; project: string; activate: boolean }): Promise<{ job: string }> {
  return send('/api/test-network/rtac/upload-database', 'POST', args)
}

/** Several at once: each RTAC its own database project, exported once,
 *  sent one RTAC after another — one job, queued behind other uploads and
 *  reads. */
export function uploadRtacDatabaseProjects(args: { items: { device: string; project: string }[]; activate: boolean }): Promise<{ job: string }> {
  return send('/api/test-network/rtac/upload-database', 'POST', args)
}

/** Read: download the running project over the RTAC API, import it into
 *  the AcRTAC database and open it there (several: imported, not opened).
 *  Follow the job. */
export function readRtacIntoAcrtac(args: { device: string } | { devices: string[] }): Promise<{ job: string }> {
  return send('/api/test-network/rtac/read', 'POST', args)
}

/** Stage + upgrade one .upg on each device in turn, as one job. */
/** Upgrade firmware: a dropped / tree .upg goes to every device; a library
 *  `release` (R156-V1) sends each device its own model's file. */
export function upgradeRtacFirmware(args: { devices: string[]; source: RtacSource } | { devices: string[]; release: string }): Promise<{ job: string }> {
  if ('release' in args) {
    return send('/api/test-network/rtac/firmware', 'POST', { devices: args.devices.join(','), release: args.release })
  }
  return withSource('/api/test-network/rtac/firmware', args.source, {
    devices: args.devices.join(','),
  })
}

/** One .upg in the firmware library (I:\ReleasesField), read from its name. */
export type FirmwareRelease = {
  /** Its folder's name under the library root: 3555, 3530-4. */
  model: string
  release: string
  version: string
  label: string
  z: string | null
  date: string | null
  name: string
}

export function fetchFirmwareReleases(): Promise<{ root: string; releases: FirmwareRelease[]; error: string | null }> {
  return get('/api/test-network/rtac/firmware-releases')
}

// --- DWGEN (drawing generator) -------------------------------------------------

export async function fetchDwgenModels(): Promise<string[]> {
  const body = await get<{ models: string[] }>('/api/tools/dwgen/models')
  return body.models
}

/** Generate the configured drawings for a part number (model auto-detected). */
export function generateDwgen(args: { partNumber: string; model?: string }): Promise<DwgenResult> {
  return send('/api/tools/dwgen/generate', 'POST', args)
}

/** Launch local AutoCAD on a run's bundled drawing with its layer script. */
export function openDwgenDwg(args: { run: string; stem: string }): Promise<{ ok: boolean; configured: string }> {
  return send('/api/tools/dwgen/open-dwg', 'POST', args)
}

// --- tool inputs from project Files --------------------------------------------
// The analyze/parse/upload endpoints accept { project, path } naming a file
// already in a project's Files store, as the alternative to a fresh upload.

export function analyzeHmiProjectFile(project: string, path: string): Promise<HmiReport> {
  return send('/api/tools/hmi/analyze', 'POST', { project, path })
}

export function parseSwsetProjectFile(project: string, path: string): Promise<SwsetModel> {
  return send('/api/tools/swset/parse', 'POST', { project, path })
}



// --- the Copilot agent (backend services/agent.js) ---------------------------

export type AgentStatus = 'idle' | 'working' | 'waiting' | 'error'

export type AgentItem =
  | { id: string; at: number; type: 'user'; text: string }
  | { id: string; at: number; type: 'assistant'; messageId: string; text: string; done: boolean }
  | { id: string; at: number; type: 'tool'; toolCallId: string; name: string; summary: string; state: 'running' | 'done' | 'failed'; error?: string | null }
  | {
    id: string; at: number; type: 'permission'; requestId: string; kind: string; title: string
    detail: string | null; note: string | null; canSession: boolean; state: 'pending' | 'approved' | 'denied'
  }
  | { id: string; at: number; type: 'versions'; paths: string[]; note: string }
  | { id: string; at: number; type: 'error'; text: string }

export interface AgentChat {
  status: AgentStatus
  model: string | null
  title: string | null
  items: AgentItem[]
}

export interface AgentSignIn {
  available: boolean
  authenticated: boolean
  login: string | null
  message: string | null
}

const agentChatUrl = (project: string) => `/api/agent/chats/${encodeURIComponent(project)}`

export const agentSignIn = () => get<AgentSignIn>('/api/agent/status')
export const agentModels = () => get<{ models: { id: string; label: string }[] }>('/api/agent/models').then((r) => r.models)
export const agentStatuses = () => get<{ statuses: Record<string, AgentStatus> }>('/api/agent/statuses').then((r) => r.statuses)
export const agentChat = (project: string) => get<AgentChat>(agentChatUrl(project))
export const agentSend = (project: string, body: { text: string; model: string | null; allowAll: boolean }) =>
  send<{ ok: true }>(`${agentChatUrl(project)}/messages`, 'POST', body)
export const agentAllowAll = (project: string, on: boolean) =>
  send<{ ok: true }>(`${agentChatUrl(project)}/allow-all`, 'POST', { on })
export const agentAbort = (project: string) => send<{ ok: true }>(`${agentChatUrl(project)}/abort`, 'POST')
export const agentDecide = (project: string, requestId: string, decision: 'once' | 'session' | 'deny') =>
  send<{ ok: true }>(`${agentChatUrl(project)}/permissions/${encodeURIComponent(requestId)}`, 'POST', { decision })
export const agentReset = (project: string) => send<{ ok: true }>(agentChatUrl(project), 'DELETE')

// --- RTAC testing (backend/services/rtacTests.js) ---------------------------

export interface RtacTestPlanSummary {
  title: string
  device: string | null
  /** The RTAC export a run loads first (when the RTAC is not already running it). */
  rtac: string | null
  tests: number
}

/** A test plan's title, its RTAC and how many tests it holds; throws with the
 *  plan's first problem when it does not parse. */
export function fetchRtacTestPlan(project: string, path: string): Promise<RtacTestPlanSummary> {
  return get(`/api/rtac-tests/plan?project=${encodeURIComponent(project)}&path=${encodeURIComponent(path)}`)
}

/** Run plan `path` on `device` as a job; the report lands at `report`. */
export function runRtacTest(project: string, path: string, device: string): Promise<{ job: string; report: string }> {
  return send('/api/rtac-tests/run', 'POST', { project, plan: path, device })
}
