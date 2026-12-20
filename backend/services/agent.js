// The Copilot agent — GitHub Copilot's coding agent (the Copilot SDK, the
// same runtime as the Copilot app and CLI), working inside one project's
// files/ folder. One chat per project, kept in memory; the window follows it
// over the event hub:
//
//   agent   { project, item }     one timeline item, whole (added or grown)
//   agent   { project, status }   idle | working | waiting | error
//   agent   { project, reset }    the chat was cleared
//
// Signing in is the Copilot CLI's / app's business: the runtime uses the
// login already on this machine (Copilot app or CLI, or the GitHub CLI), and
// Projector never sees a token.
//
// VERSIONING. The agent edits files in place, which Projector already
// understands (an in-place edit reads as "edited"). A turn is bracketed:
//
//   start  every file gets its committed copy (so an edit can be detected and
//          the old bytes archived), and the paths already edited by hand, and
//          the paths that exist, are noted;
//   end    every file the turn edited becomes a NEW VERSION under the note
//          "Copilot: <the prompt>", and every file it created is recorded under
//          the same note. Hand edits that predate the turn are left alone.
//
// Folder artifacts (an RTAC export) are not walked into: they stay one entry,
// untouched by the bracketing. Moves go through the move_entry tool, which
// uses Projector's own move, so a file's history travels with it.
//
// Reads inside the project are allowed; edits, commands and anything outside
// the project ask the user (Allow / Allow for this chat / Deny).

import { createRequire } from 'node:module';
import path from 'node:path';

import { httpError } from '../lib/http.js';
import { selInstructions, selTools } from './agentSel.js';
import { RTAC_INSTRUCTIONS, describeRtacRequest, rtacTools } from './agentRtac.js';

const NOTE_PREFIX = 'Copilot: ';
const NOTE_MAX = 90;
// A streaming reply republishes its item at most this often.
const DELTA_FLUSH_MS = 60;

const INSTRUCTIONS = `You are working inside Projector, a desktop app that keeps a substation-settings project as a versioned folder tree. Your working directory is the project's files folder; the user sees it as the explorer tree.
- Files and folders whose names start with "." (.versions, .committed, .versions.json) are Projector's version history. Never read, change, move or delete them.
- Edit files in place. Projector records every file you change or create as a new version when your turn ends, so do not make backup copies.
- To move or rename a file or folder, always use the move_entry tool: it keeps the version history. Never move or rename with shell commands (mv, Move-Item, ren, git mv) or by creating a copy and deleting the original.
- Prefer moving a file over deleting it; ask before deleting anything.
- Paths you mention should be relative to the working directory.`;

const STATUSES = new Set(['idle', 'working', 'waiting', 'error']);

/** "Copilot: <first line of the prompt>", trimmed to fit a version note. */
function noteFor(prompt) {
  const line = String(prompt ?? '').split('\n').map((s) => s.trim()).find(Boolean) ?? 'edit';
  const note = `${NOTE_PREFIX}${line}`;
  return note.length > NOTE_MAX ? `${note.slice(0, NOTE_MAX - 1)}…` : note;
}

/** Every plain file in a project, flattened. The tree is walked the way the
 *  explorer walks it — a folder artifact (an RTAC export) is one entry, not a
 *  folder — and those entries are left out: a turn never versions or adds
 *  history files inside one. */
async function filesOf({ files, artifacts }) {
  const out = [];
  const walk = (nodes) => {
    for (const node of nodes) {
      if (node.type === 'folder') walk(node.children);
      else if (node.size !== null) out.push(node);
    }
  };
  walk(await files.tree((name, isDirectory) => artifacts.kindOf(name, isDirectory)));
  return out;
}

/** A short, human line for a tool call, from its name and arguments. */
function toolSummary(name, args) {
  const a = args && typeof args === 'object' ? args : {};
  const target = a.path ?? a.file ?? a.filePath ?? a.fileName ?? a.pattern ?? a.query ?? a.name ?? a.url ?? null;
  const command = a.command ?? a.cmd ?? null;
  if (command) return String(command);
  // An SEL page read: the document's file name and the page.
  if (name === 'sel_docs_read' && target) return `${String(target).split('/').pop()}, p. ${a.page ?? 1}`;
  // RTAC testing: the RTAC, and the file or filter it works on.
  if (String(name ?? '').startsWith('rtac_')) {
    const what = a.plan ?? a.rtac ?? a.path ?? a.filter ?? (Array.isArray(a.tags) ? `${a.tags.length} tag(s)` : null);
    return [what, a.device ? `on ${a.device}` : null].filter(Boolean).join(' ');
  }
  if (target) return String(target);
  if (typeof a.description === 'string') return a.description;
  return '';
}

/** A path as the user knows it: relative to the project when inside it. */
function shown(root, target) {
  if (!target) return '';
  const rel = path.relative(root, path.resolve(root, target));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : target;
}

/** What an approval card shows for one permission request. */
function describeRequest(request, root) {
  switch (request.kind) {
    case 'shell':
      return { title: 'Run a command', detail: request.fullCommandText, note: request.intention };
    case 'write':
      return { title: `Edit ${shown(root, request.fileName)}`, detail: request.diff, note: request.intention };
    case 'read':
      return { title: `Read ${shown(root, request.path)}`, detail: null, note: request.intention };
    case 'url':
      return { title: `Fetch ${request.url ?? 'a web page'}`, detail: null, note: request.intention };
    case 'custom-tool':
      if (request.toolName === 'move_entry') {
        return { title: `Move ${request.args?.from ?? ''} to ${request.args?.to ?? ''}`, detail: null, note: null };
      }
      if (describeRtacRequest(request)) return { title: describeRtacRequest(request), detail: null, note: null };
      return { title: `Use ${request.toolName}`, detail: null, note: request.toolDescription ?? null };
    case 'mcp':
      return { title: `Use ${request.serverName ?? 'a tool'}: ${request.toolName ?? ''}`.trim(), detail: null, note: request.intention };
    default:
      return { title: `Allow ${request.kind}`, detail: null, note: request.intention ?? null };
  }
}

/**
 * The runtime executable, when the SDK's own lookup would land inside
 * app.asar (the packaged app): a binary cannot run from the archive, so
 * electron-builder unpacks the platform package (asarUnpack) and we point at
 * that copy. From source this is undefined and the SDK finds its own.
 */
function packagedRuntimePath() {
  const platform = `${process.platform}-${process.arch}`;
  try {
    const require = createRequire(import.meta.url);
    const pkg = require.resolve(`@microsoft/copilot-sdk-${platform}/package.json`);
    const exe = path.join(path.dirname(pkg), 'prebuilds', platform,
      process.platform === 'win32' ? 'copilot-runtime.exe' : 'copilot-runtime');
    const marker = `app.asar${path.sep}`;
    return exe.includes(marker) ? exe.replace(marker, `app.asar.unpacked${path.sep}`) : undefined;
  } catch {
    return undefined;
  }
}

class AgentService {
  /**
   * @param {object} options
   * @param {import('./projects.js').ProjectsService} options.projects
   * @param {import('../lib/events.js').EventHub} options.events
   * @param {() => Promise<object>} [options.loadSdk]  the SDK module (tests
   *        pass a fake); the real one loads on first use, so a build without
   *        it still runs everything else.
   */
  constructor({ projects, events, selText = null, loadSdk = () => import('@microsoft/copilot-sdk'), log = console.log }) {
    this.projects = projects;
    // The SEL documentation index, offered to every session as tools.
    this.selText = selText;
    // RTAC testing (services/rtacTests.js) and the bench table; set by server.js.
    this.rtacTests = null;
    this.testNetwork = null;
    this.events = events;
    this.loadSdk = loadSdk;
    this.log = log;
    this.client = null;
    this.starting = null;
    this.sdk = null;
    // project -> chat
    this.chats = new Map();
    // project -> the open task of an agent outside Projector (beginTask)
    this.tasks = new Map();
    this.nextId = 1;
  }

  // --- the runtime -------------------------------------------------------------

  async #ready() {
    if (this.client) return this.client;
    this.starting ??= (async () => {
      const sdk = await this.loadSdk();
      // A child process, not in-process: a runtime crash must not take the
      // backend down with it.
      const client = new sdk.CopilotClient({
        mode: 'coding-agent',
        runtime: sdk.RuntimeConnection.forSpawnedStdio({ path: packagedRuntimePath() }),
        clientInfo: { applicationName: 'projector' },
      });
      await client.start();
      this.sdk = sdk;
      this.client = client;
      return client;
    })().catch((err) => {
      this.starting = null;
      throw err;
    });
    return this.starting;
  }

  /** Signed in or not, and as whom; never throws. */
  async status() {
    try {
      const client = await this.#ready();
      const auth = await client.getAuthStatus();
      return {
        available: true,
        authenticated: Boolean(auth.isAuthenticated),
        login: auth.login ?? null,
        message: auth.statusMessage ?? null,
      };
    } catch (err) {
      return { available: false, authenticated: false, login: null, message: err?.message ?? String(err) };
    }
  }

  async models() {
    const client = await this.#ready();
    const list = await client.listModels();
    return list.map((m) => ({ id: m.id, label: m.name ?? m.label ?? m.id }));
  }

  // --- chats -------------------------------------------------------------------

  #chat(project) {
    let chat = this.chats.get(project);
    if (!chat) {
      chat = {
        project, status: 'idle', model: null, items: [], session: null, title: null,
        pending: new Map(), // requestId -> { resolve, item, autoAllowed }
        flushes: new Map(), // item id -> timer (streaming replies)
        turn: null,
        // The end of a turn in progress (recording its versions): one at a
        // time, and a new message waits it out.
        ending: null,
        // Reset: whatever the old session still says is ignored.
        disposed: false,
        // "Allow everything": approval requests are answered yes without a
        // card. Set by the window with each message and by its toggle.
        allowAll: false,
      };
      this.chats.set(project, chat);
    }
    return chat;
  }

  /** The chat as the window draws it. */
  snapshot(project) {
    const chat = this.#chat(project);
    return { status: chat.status, model: chat.model, title: chat.title, items: chat.items };
  }

  /** Every project's status, for the activity-bar badge. */
  statuses() {
    return Object.fromEntries([...this.chats].map(([name, chat]) => [name, chat.status]));
  }

  #setStatus(chat, status) {
    if (!STATUSES.has(status) || chat.status === status) return;
    chat.status = status;
    this.events?.publish('agent', { project: chat.project, status });
  }

  #push(chat, item) {
    const full = { id: `i${this.nextId++}`, at: Date.now(), ...item };
    chat.items.push(full);
    this.events?.publish('agent', { project: chat.project, item: full });
    return full;
  }

  #update(chat, item, changes) {
    Object.assign(item, changes);
    this.events?.publish('agent', { project: chat.project, item });
  }

  async #session(chat, model) {
    if (chat.session && (!model || model === chat.model)) return chat.session;
    if (chat.session && model) {
      await chat.session.setModel(model);
      chat.model = model;
      return chat.session;
    }
    const client = await this.#ready();
    const { files } = await this.projects.bundle(chat.project);
    // Read when the session starts, so an index that appears later reaches
    // the next new chat.
    const sel = selTools(this.selText);
    // RTAC testing, when the server wired it in (server.js sets these).
    const rtac = rtacTools({ tests: this.rtacTests, rtac: this.rtacTests?.rtac, testNetwork: this.testNetwork, project: chat.project });
    const instructions = INSTRUCTIONS + (sel.length ? selInstructions(this.selText.status()) : '') + (rtac.length ? RTAC_INSTRUCTIONS : '');
    const session = await client.createSession({
      ...(model ? { model } : {}),
      workingDirectory: files.root,
      clientName: 'projector',
      systemMessage: { mode: 'append', content: instructions },
      tools: { definitions: [this.#moveTool(chat), ...sel, ...rtac] },
      events: { streaming: true },
      permissions: { onRequest: (request, invocation) => this.#onPermission(chat, request, invocation) },
    });
    chat.session = session;
    chat.model = model ?? null;
    chat.unsubscribe = session.on((event) => this.#onEvent(chat, event));
    return session;
  }

  /** Send one prompt. Returns at once; the reply arrives as events. */
  async send(project, { text, model = null, allowAll } = {}) {
    const prompt = String(text ?? '').trim();
    if (!prompt) throw httpError(400, 'nothing to send');
    const chat = this.#chat(project);
    if (chat.status === 'working' || chat.status === 'waiting' || chat.ending) {
      throw httpError(409, 'the agent is still working on the last message');
    }
    if (typeof allowAll === 'boolean') chat.allowAll = allowAll;

    this.#push(chat, { type: 'user', text: prompt });
    this.#setStatus(chat, 'working');
    try {
      chat.turn = { note: noteFor(prompt), ...(await this.#baseline(project)) };
      const session = await this.#session(chat, model);
      await session.send({ prompt });
    } catch (err) {
      chat.turn = null;
      this.#push(chat, { type: 'error', text: err?.message ?? String(err) });
      this.#setStatus(chat, 'error');
    }
  }

  async abort(project) {
    const chat = this.#chat(project);
    for (const [, waiting] of chat.pending) waiting.resolve({ kind: 'reject', feedback: 'Stopped by the user.' });
    chat.pending.clear();
    await chat.session?.abort().catch(() => {});
  }

  /** Answer an approval card from the window: 'once' | 'session' | 'deny'. */
  decide(project, requestId, decision) {
    const chat = this.#chat(project);
    if (!chat.pending.has(requestId)) throw httpError(404, 'that request is no longer waiting');
    this.#settle(chat, requestId, decision, true);
  }

  #settle(chat, requestId, decision, byPerson) {
    const waiting = chat.pending.get(requestId);
    chat.pending.delete(requestId);
    const result = decision === 'session' ? { kind: 'approve-for-session' }
      : decision === 'once' ? { kind: 'approve-once' }
        : { kind: 'reject' };
    this.#update(chat, waiting.item, { state: decision === 'deny' ? 'denied' : 'approved' });
    if (!chat.pending.size && chat.status === 'waiting') this.#setStatus(chat, 'working');
    // Only a person's click is labelled as one.
    const label = byPerson && this.sdk?.createAttributedResult;
    waiting.resolve(label
      ? label(result, { source: 'human_response', responseCapability: 'interactive', surface: 'sdk', outcome: 'prompted_user' })
      : result);
  }

  /** Turn "allow everything" on or off for a project's chat. Turning it on
   *  also answers yes to the cards already waiting — except those the runtime
   *  says a person must answer. */
  setAllowAll(project, on) {
    const chat = this.#chat(project);
    chat.allowAll = Boolean(on);
    if (!chat.allowAll) return;
    for (const [requestId, waiting] of [...chat.pending]) {
      if (waiting.autoAllowed) this.#settle(chat, requestId, 'once', false);
    }
  }

  /** Start over: a fresh session, an empty timeline. */
  async reset(project) {
    const chat = this.#chat(project);
    // From here the old session is not listened to: a late idle cannot
    // record versions into a cleared chat, or touch a project mid-rename.
    chat.disposed = true;
    chat.turn = null;
    chat.unsubscribe?.();
    for (const timer of chat.flushes.values()) clearTimeout(timer);
    // A turn already recording its versions finishes first (a rename must
    // not move the folder under it).
    await chat.ending;
    await this.abort(project);
    await chat.session?.disconnect().catch(() => {});
    this.chats.delete(project);
    this.events?.publish('agent', { project, reset: true });
  }

  /** A project renamed or deleted: its chat goes (sessions hold the old path). */
  async forget(project) {
    this.tasks.delete(project);
    if (this.chats.has(project)) await this.reset(project);
  }

  async close() {
    for (const project of [...this.chats.keys()]) await this.reset(project).catch(() => {});
    await this.client?.stop().catch(() => {});
    this.client = null;
  }

  // --- permissions -------------------------------------------------------------

  #inside(root, target) {
    if (!target) return false;
    const resolved = path.resolve(root, target);
    const rel = path.relative(root, resolved);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  }

  async #onPermission(chat, request, invocation) {
    if (chat.disposed) return { kind: 'user-not-available' };
    const { files } = await this.projects.bundle(chat.project);
    const autoAllowed = invocation?.hostAutoApprovalAllowed !== false;
    // Reading the project is what the agent is for; no card.
    if (request.kind === 'read' && autoAllowed && this.#inside(files.root, request.resolvedPath ?? request.path)) {
      return { kind: 'approve-once' };
    }
    // An edit to a file the turn started with needs its committed copy first,
    // or the old bytes could not be archived when the turn records the
    // version. (The baseline made them; this covers a file edited by hand
    // since.) A file the turn created is recorded whole at the end instead.
    if (request.kind === 'write' && this.#inside(files.root, request.fileName)) {
      const rel = path.relative(files.root, path.resolve(files.root, request.fileName)).split(path.sep).join('/');
      if (chat.turn?.existedBefore.has(rel)) await files.ensureCommittedCopy(rel).catch(() => {});
    }
    // "Allow everything": yes, no card. The tool row in the timeline still
    // shows what ran. A request the runtime marks as one a person must
    // answer still gets a card.
    if (chat.allowAll && autoAllowed) return { kind: 'approve-once' };
    const { title, detail, note } = describeRequest(request, files.root);
    const item = this.#push(chat, {
      type: 'permission',
      requestId: invocation?.requestId ?? `r${this.nextId}`,
      kind: request.kind,
      title,
      detail: detail ?? null,
      note: note ?? null,
      canSession: Boolean(request.canOfferSessionApproval),
      state: 'pending',
    });
    this.#setStatus(chat, 'waiting');
    return new Promise((resolve) => chat.pending.set(item.requestId, { resolve, item, autoAllowed }));
  }

  // --- the move tool -----------------------------------------------------------

  /**
   * move_entry: Projector's own move and rename, so the version record, the
   * archived versions and the committed copy follow the file — a shell mv
   * would leave the history behind under the old name. Asks like an edit.
   * The turn's notes of what existed and what was edited follow it too, so
   * the end of the turn sees a moved file as the same file.
   */
  #moveTool(chat) {
    return this.#moveToolFor(chat.project, () => chat.turn);
  }

  /** move_entry for a project; `turnOf()` gives the turn whose notes follow
   *  the move (a chat's, or an outside agent's — see beginTask). */
  #moveToolFor(project, turnOf) {
    return {
      name: 'move_entry',
      description:
        'Move and/or rename a file or folder in the project, keeping its version history. ' +
        'Give both paths relative to the working directory, e.g. from "relays/751.rdb" to "archive/751-old.rdb". ' +
        'The destination folder must exist; a file keeps its extension.',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'Current path' },
          to: { type: 'string', description: 'New path, including the name' },
        },
        required: ['from', 'to'],
      },
      handler: async ({ from, to }) => {
        const source = String(from ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
        const target = String(to ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
        const { files } = await this.projects.bundle(project);
        try {
          const toDir = path.posix.dirname(target) === '.' ? '' : path.posix.dirname(target);
          const fromDir = path.posix.dirname(source) === '.' ? '' : path.posix.dirname(source);
          let at = source;
          if (toDir !== fromDir) at = await files.moveEntry(source, toDir);
          if (path.posix.basename(at) !== path.posix.basename(target)) {
            await files.renameEntry(at, path.posix.basename(target));
          }
        } catch (err) {
          return `Could not move ${source}: ${err?.message ?? err}`;
        }
        const turn = turnOf();
        if (turn) {
          for (const set of [turn.existedBefore, turn.editedBefore]) {
            for (const p of [...set]) {
              if (p === source || p.startsWith(`${source}/`)) {
                set.delete(p);
                set.add(target + p.slice(source.length));
              }
            }
          }
        }
        return `Moved ${source} to ${target}; its version history moved with it.`;
      },
    };
  }

  // --- an agent outside Projector ---------------------------------------------
  //
  // The Copilot app (or any agent) opened on a project's files/ folder gets
  // the same tools through the folder's .github kit (services/agentKit.js): a
  // script that POSTs to /api/agent/tools. begin_task / finish_task bracket
  // its work the way a chat turn is bracketed, so its edits still land as
  // versions under "Copilot: <note>".

  /** The tools an outside agent can call in `project`, in the SDK's shape. */
  externalTools(project) {
    const turnOf = () => this.tasks.get(project) ?? null;
    const begin = {
      name: 'begin_task',
      description:
        'Start a task. Call it before you change, create or move any file in the project. ' +
        'note is one line saying what the task is; it labels the versions the task makes.',
      parameters: {
        type: 'object',
        properties: { note: { type: 'string', description: 'What the task is, e.g. "map the 751 trips into the DNP list"' } },
        required: ['note'],
      },
      handler: async ({ note }) => this.beginTask(project, note),
    };
    const finish = {
      name: 'finish_task',
      description:
        'Finish the task. Call it when you are done changing files: every file you edited or created since begin_task ' +
        'becomes a new version under the task\'s note.',
      parameters: { type: 'object', properties: {} },
      handler: async () => this.finishTask(project),
    };
    return [
      begin,
      finish,
      this.#moveToolFor(project, turnOf),
      ...selTools(this.selText),
      ...rtacTools({ tests: this.rtacTests, rtac: this.rtacTests?.rtac, testNetwork: this.testNetwork, project }),
    ];
  }

  /** Run one outside tool; its text for the model. 404 for an unknown
   *  project or tool. */
  async runTool(project, name, args) {
    await this.projects.bundle(project);
    const tool = this.externalTools(project).find((t) => t.name === name);
    if (!tool) throw httpError(404, `no such tool: ${name}`);
    return String(await tool.handler(args && typeof args === 'object' ? args : {}));
  }

  /** begin_task: the baseline a chat turn takes. A task still open is
   *  recorded first, so nothing it did goes unversioned. */
  async beginTask(project, note) {
    const earlier = this.tasks.has(project) ? await this.finishTask(project) : null;
    const task = { note: noteFor(note), ...(await this.#baseline(project)) };
    this.tasks.set(project, task);
    return [
      earlier && `(The task still open was finished first: ${earlier})`,
      `Task started: ${task.note}. Edit files in place; call finish_task when you are done.`,
    ].filter(Boolean).join('\n');
  }

  /** finish_task: each file the task edited or created becomes a version. */
  async finishTask(project) {
    const task = this.tasks.get(project);
    if (!task) {
      return 'No task was open, so nothing was recorded. Files you changed show as edited in Projector; ' +
        'call begin_task before your next change.';
    }
    this.tasks.delete(project);
    const recorded = await this.recordTurn(project, task);
    if (!recorded.length) return `Task finished (${task.note}); no files changed.`;
    return [`Task finished. ${recorded.length} file(s) recorded as versions under "${task.note}":`,
      ...recorded.map((p) => `- ${p}`)].join('\n');
  }

  // --- events ------------------------------------------------------------------

  #onEvent(chat, event) {
    if (chat.disposed) return;
    const d = event.data ?? {};
    switch (event.type) {
      case 'assistant.message_delta': {
        const item = this.#assistantItem(chat, d.messageId);
        item.text += d.deltaContent ?? '';
        this.#flushSoon(chat, item);
        break;
      }
      case 'assistant.message': {
        const existing = chat.items.find((i) => i.type === 'assistant' && i.messageId === d.messageId);
        // A step that only called tools has an empty message: nothing to show.
        if (!existing && !d.content?.trim()) break;
        const item = existing ?? this.#assistantItem(chat, d.messageId);
        clearTimeout(chat.flushes.get(item.id));
        chat.flushes.delete(item.id);
        this.#update(chat, item, { text: d.content || item.text, done: true });
        break;
      }
      case 'tool.execution_start':
        this.#push(chat, {
          type: 'tool',
          toolCallId: d.toolCallId,
          name: d.toolName,
          summary: toolSummary(d.toolName, d.arguments),
          state: 'running',
        });
        break;
      case 'tool.execution_complete': {
        const item = chat.items.find((i) => i.type === 'tool' && i.toolCallId === d.toolCallId);
        if (item) {
          this.#update(chat, item, {
            state: d.success ? 'done' : 'failed',
            error: d.success ? null : d.error?.message ?? null,
          });
        }
        break;
      }
      case 'session.title_changed':
        chat.title = d.title ?? chat.title;
        break;
      case 'session.error':
        this.#push(chat, { type: 'error', text: d.message ?? 'The agent stopped with an error.' });
        this.#endTurn(chat, 'error');
        break;
      case 'session.idle':
        this.#endTurn(chat, chat.status === 'error' ? 'error' : 'idle');
        break;
      default:
    }
  }

  #assistantItem(chat, messageId) {
    let item = chat.items.find((i) => i.type === 'assistant' && i.messageId === messageId);
    if (!item) item = this.#push(chat, { type: 'assistant', messageId, text: '', done: false });
    return item;
  }

  #flushSoon(chat, item) {
    if (chat.flushes.has(item.id)) return;
    chat.flushes.set(item.id, setTimeout(() => {
      chat.flushes.delete(item.id);
      this.events?.publish('agent', { project: chat.project, item });
    }, DELTA_FLUSH_MS));
  }

  // --- the turn's versions ---------------------------------------------------------

  /** Before a turn: committed copies for every file, and what was already
   *  edited or present. */
  async #baseline(project) {
    const bundle = await this.projects.bundle(project);
    const { files } = bundle;
    const before = await filesOf(bundle);
    for (const node of before) {
      if (!node.edited) await files.ensureCommittedCopy(node.path).catch(() => {});
    }
    return {
      editedBefore: new Set(before.filter((n) => n.edited).map((n) => n.path)),
      existedBefore: new Set(before.map((n) => n.path)),
    };
  }

  /** The turn is over (idle or error). One end at a time: an error is
   *  followed by an idle for the same turn, and that second end must not
   *  settle the status while the first is still recording versions. */
  #endTurn(chat, status) {
    if (chat.disposed || chat.ending) return;
    const turn = chat.turn;
    chat.turn = null;
    for (const [, waiting] of chat.pending) waiting.resolve({ kind: 'user-not-available' });
    chat.pending.clear();
    chat.ending = (async () => {
      if (turn) {
        try {
          const recorded = await this.recordTurn(chat.project, turn);
          if (recorded.length && !chat.disposed) this.#push(chat, { type: 'versions', paths: recorded, note: turn.note });
        } catch (err) {
          if (!chat.disposed) this.#push(chat, { type: 'error', text: `Could not record the agent's edits as versions: ${err?.message ?? err}` });
        }
      }
      if (!chat.disposed) this.#setStatus(chat, status);
    })().finally(() => {
      chat.ending = null;
    });
  }

  /** After a turn: each file it edited or created becomes a version under
   *  the turn's note. Returns the recorded paths. (Public for the tests.) */
  async recordTurn(project, { note, editedBefore, existedBefore }) {
    const bundle = await this.projects.bundle(project);
    const { files } = bundle;
    const after = await filesOf(bundle);
    const recorded = [];
    for (const node of after) {
      try {
        // New this turn: one first version, however many times it was written.
        if (!existedBefore.has(node.path)) {
          if (!node.note) {
            await files.adoptNew(node.path, note);
            recorded.push(node.path);
          }
        } else if (node.edited && !editedBefore.has(node.path)) {
          await files.recordEdit(node.path, note);
          recorded.push(node.path);
        }
      } catch (err) {
        this.log(`agent: could not record ${node.path}: ${err?.message ?? err}`);
      }
    }
    return recorded;
  }
}

export { AgentService, noteFor };
