// The Copilot agent service against a fake SDK: a streamed reply, an
// approval card answered from the window, and — the part that matters most —
// a turn's edits and new files landing as versions under "Copilot: …" while
// a hand edit made before the turn is left alone.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgentService, noteFor } from '../services/agent.js';
import { ProjectsService } from '../services/projects.js';

/** A stand-in for @microsoft/copilot-sdk. `script(session, prompt)` plays a
 *  turn: it may emit events, ask permission, and touch files. */
function fakeSdk(script) {
  const created = [];
  class CopilotClient {
    constructor(options) { this.options = options; }
    async start() {}
    async stop() {}
    async getAuthStatus() { return { isAuthenticated: true, login: 'octo' }; }
    async listModels() { return [{ id: 'gpt-5', name: 'GPT-5' }]; }
    async createSession(options) {
      const handlers = [];
      const session = {
        options,
        on: (fn) => {
          handlers.push(fn);
          return () => handlers.splice(handlers.indexOf(fn), 1);
        },
        emit: (type, data) => [...handlers].forEach((fn) => fn({ type, data })),
        ask: (request, extra = {}) => options.permissions.onRequest(request, { requestId: `req-${request.kind}`, ...extra }),
        tool: (name) => options.tools.definitions.find((t) => t.name === name),
        async send({ prompt }) {
          // Like the runtime: send resolves once queued, the turn plays after.
          setImmediate(async () => {
            await script(session, prompt);
            session.emit('session.idle', {});
          });
          return 'm1';
        },
        async abort() {},
        async disconnect() {},
        async setModel() {},
      };
      created.push(session);
      return session;
    }
  }
  return {
    created,
    module: {
      CopilotClient,
      RuntimeConnection: { forSpawnedStdio: () => ({ kind: 'spawned-stdio' }) },
      // Marks a result as a person's, so a test can tell who answered.
      createAttributedResult: (result, context) => ({ ...result, by: context.source }),
    },
  };
}

/** Wait until `check()` is truthy (event-driven code settles on its own). */
async function until(check, ms = 2000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('agent: note text', () => {
  assert.equal(noteFor('  fix the DNP map\nand more'), 'Copilot: fix the DNP map');
  assert.ok(noteFor('x'.repeat(300)).length <= 90);
});

test('agent: streams a reply, asks before editing, records edits and new files as versions', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'projector-agent-'));
  const published = [];
  const events = { publish: (type, data) => published.push([type, data]) };
  const projects = new ProjectsService({ dataDir, catalog: null, events });
  try {
    await projects.init();
    await projects.create('Alpha');
    const { files } = await projects.bundle('Alpha');
    const up = (name, text) => files.upload('', [{ originalname: name, buffer: Buffer.from(text) }], 'first');
    await up('notes.txt', 'one\n');
    await up('hand.txt', 'mine\n');
    // A hand edit made BEFORE the turn: must not be swept into the agent's version.
    await files.open('hand.txt').catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    await writeFile(path.join(files.root, 'hand.txt'), 'mine, edited by hand\n');

    let decision;
    const sdk = fakeSdk(async (session) => {
      session.emit('assistant.message_delta', { messageId: 'a1', deltaContent: 'Updating ' });
      session.emit('assistant.message_delta', { messageId: 'a1', deltaContent: 'the notes.' });
      session.emit('tool.execution_start', { toolCallId: 't1', toolName: 'edit', arguments: { path: 'notes.txt' } });
      decision = await session.ask({ kind: 'write', fileName: 'notes.txt', diff: '+two', intention: 'Add a line', canOfferSessionApproval: true });
      if (decision.kind === 'approve-once') {
        await writeFile(path.join(files.root, 'notes.txt'), 'one\ntwo\n');
        await writeFile(path.join(files.root, 'new.txt'), 'created\n');
      }
      session.emit('tool.execution_complete', { toolCallId: 't1', success: true });
      session.emit('assistant.message', { messageId: 'a1', content: 'Updating the notes.' });
    });
    const agent = new AgentService({ projects, events, loadSdk: async () => sdk.module, log: () => {} });

    assert.deepEqual(await agent.status(), { available: true, authenticated: true, login: 'octo', message: null });
    assert.equal(sdk.created.length, 0, 'no session before the first message');

    await agent.send('Alpha', { text: 'add a second line\nplease' });
    assert.equal(sdk.created[0].options.workingDirectory, files.root);

    // The approval card arrives and the chat waits on it.
    await until(() => agent.snapshot('Alpha').status === 'waiting');
    const card = agent.snapshot('Alpha').items.find((i) => i.type === 'permission');
    assert.equal(card.title, 'Edit notes.txt');
    assert.equal(card.state, 'pending');
    agent.decide('Alpha', card.requestId, 'once');

    await until(() => agent.snapshot('Alpha').status === 'idle');
    const chat = agent.snapshot('Alpha');
    assert.deepEqual(chat.items.map((i) => i.type), ['user', 'assistant', 'tool', 'permission', 'versions']);
    assert.equal(chat.items[1].text, 'Updating the notes.');
    assert.equal(chat.items[2].state, 'done');
    assert.equal(chat.items[3].state, 'approved');
    assert.deepEqual(chat.items[4].paths.sort(), ['new.txt', 'notes.txt']);
    assert.equal(decision.kind, 'approve-once');
    assert.equal(decision.by, 'human_response', 'a click is labelled as a person\'s');
    assert.ok(published.some(([type, d]) => type === 'agent' && d.status === 'waiting'));

    // The edit is a new version with the agent's note, the old bytes archived;
    // the new file carries the note; the hand edit is still an uncommitted edit.
    const tree = await files.tree();
    const byName = Object.fromEntries(tree.map((n) => [n.name, n]));
    assert.equal(byName['notes.txt'].note, 'Copilot: add a second line');
    assert.equal(byName['notes.txt'].edited, false);
    assert.equal(byName['notes.txt'].versions.length, 1);
    assert.equal(await readFile(path.join(files.root, byName['notes.txt'].versions[0].path), 'utf8'), 'one\n');
    assert.equal(byName['new.txt'].note, 'Copilot: add a second line');
    assert.equal(byName['hand.txt'].edited, true);
    assert.equal(byName['hand.txt'].note, 'first');

    // A second message while idle is fine; a new chat clears the timeline.
    await agent.reset('Alpha');
    assert.deepEqual(agent.snapshot('Alpha').items, []);
    await agent.close();
  } finally {
    projects.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('agent: reads inside the project need no card; a denied command is recorded', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'projector-agent-'));
  const projects = new ProjectsService({ dataDir, catalog: null, events: { publish() {} } });
  try {
    await projects.init();
    await projects.create('Alpha');
    const results = [];
    const sdk = fakeSdk(async (session) => {
      results.push(await session.ask({ kind: 'read', path: 'notes.txt', intention: 'look' }));
      results.push(await session.ask({ kind: 'shell', fullCommandText: 'rm -rf .', intention: 'clean up', canOfferSessionApproval: false }));
    });
    const agent = new AgentService({ projects, events: { publish() {} }, loadSdk: async () => sdk.module, log: () => {} });
    await agent.send('Alpha', { text: 'tidy up' });
    await until(() => agent.snapshot('Alpha').status === 'waiting');
    const card = agent.snapshot('Alpha').items.find((i) => i.type === 'permission');
    assert.equal(card.title, 'Run a command');
    assert.equal(card.detail, 'rm -rf .');
    await assert.rejects(async () => agent.decide('Alpha', 'nope', 'once'), { status: 404 });
    agent.decide('Alpha', card.requestId, 'deny');
    await until(() => agent.snapshot('Alpha').status === 'idle');
    assert.equal(results[0].kind, 'approve-once');
    assert.equal(results[1].kind, 'reject');
    assert.equal(agent.snapshot('Alpha').items.filter((i) => i.type === 'permission').length, 1);
    await agent.close();
  } finally {
    projects.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('agent: "allow everything" approves without a card, and still records versions', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'projector-agent-'));
  const projects = new ProjectsService({ dataDir, catalog: null, events: { publish() {} } });
  try {
    await projects.init();
    await projects.create('Alpha');
    const { files } = await projects.bundle('Alpha');
    await files.upload('', [{ originalname: 'notes.txt', buffer: Buffer.from('one\n') }], 'first');
    const results = [];
    let gate;
    const sdk = fakeSdk(async (session, prompt) => {
      if (prompt === 'wait') {
        // A card already waiting is answered when the toggle goes on.
        await new Promise((r) => { gate = r; });
        results.push(await session.ask({ kind: 'shell', fullCommandText: 'ls', intention: 'look' }));
        return;
      }
      results.push(await session.ask({ kind: 'shell', fullCommandText: 'make', intention: 'build' }));
      results.push(await session.ask({ kind: 'write', fileName: 'notes.txt', diff: '+two', intention: 'add' }));
      await writeFile(path.join(files.root, 'notes.txt'), 'one\ntwo\n');
    });
    const agent = new AgentService({ projects, events: { publish() {} }, loadSdk: async () => sdk.module, log: () => {} });

    await agent.send('Alpha', { text: 'build it', allowAll: true });
    await until(() => agent.snapshot('Alpha').status === 'idle');
    assert.deepEqual(results.map((r) => r.kind), ['approve-once', 'approve-once']);
    assert.equal(agent.snapshot('Alpha').items.filter((i) => i.type === 'permission').length, 0);
    const notes = (await files.tree()).find((n) => n.name === 'notes.txt');
    assert.equal(notes.note, 'Copilot: build it');
    assert.equal(notes.versions.length, 1);

    // Off again: a card. Turning it on answers the waiting card.
    results.length = 0;
    await agent.send('Alpha', { text: 'wait', allowAll: false });
    await until(() => gate);
    gate();
    await until(() => agent.snapshot('Alpha').status === 'waiting');
    agent.setAllowAll('Alpha', true);
    await until(() => agent.snapshot('Alpha').status === 'idle');
    assert.equal(results[0].kind, 'approve-once');
    assert.equal(agent.snapshot('Alpha').items.find((i) => i.type === 'permission').state, 'approved');
    await agent.close();
  } finally {
    projects.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

/** A project with one versioned notes.txt, and an agent over `script`. */
async function setup(script) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'projector-agent-'));
  const published = [];
  const events = { publish: (type, data) => published.push([type, data]) };
  const projects = new ProjectsService({ dataDir, catalog: null, events });
  await projects.init();
  await projects.create('Alpha');
  const { files } = await projects.bundle('Alpha');
  await files.upload('', [{ originalname: 'notes.txt', buffer: Buffer.from('one\n') }], 'first');
  const sdk = fakeSdk((session, prompt) => script(session, prompt, files));
  const agent = new AgentService({ projects, events, loadSdk: async () => sdk.module, log: () => {} });
  const byName = async () => Object.fromEntries((await files.tree()).map((n) => [n.name, n]));
  return {
    files, agent, sdk, published, byName,
    statuses: () => published.filter(([t, d]) => t === 'agent' && d.status).map(([, d]) => d.status),
    async done() {
      await agent.close();
      projects.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test('agent: "allow everything" leaves a card a person must answer, and auto answers are not labelled as a person\'s', async () => {
  const answers = {};
  const t = await setup(async (session) => {
    await Promise.all([
      session.ask({ kind: 'shell', fullCommandText: 'ls' }).then((r) => { answers.plain = r; }),
      session.ask({ kind: 'write', fileName: 'notes.txt', diff: '+x' }, { requestId: 'managed', hostAutoApprovalAllowed: false })
        .then((r) => { answers.managed = r; }),
    ]);
  });
  try {
    await t.agent.send('Alpha', { text: 'go' });
    await until(() => t.agent.snapshot('Alpha').items.filter((i) => i.type === 'permission').length === 2);
    t.agent.setAllowAll('Alpha', true);
    await until(() => answers.plain);
    assert.equal(answers.plain.kind, 'approve-once');
    assert.equal(answers.plain.by, undefined, 'an automatic yes is not a person\'s');
    assert.equal(answers.managed, undefined, 'the managed card still waits');
    t.agent.decide('Alpha', 'managed', 'once');
    await until(() => answers.managed);
    assert.equal(answers.managed.by, 'human_response');
  } finally {
    await t.done();
  }
});

test('agent: a file created and then edited in one turn gets one version', async () => {
  const t = await setup(async (session, _prompt, files) => {
    await session.ask({ kind: 'write', fileName: 'punch.txt', diff: '+a' }, { requestId: 'w1' });
    await writeFile(path.join(files.root, 'punch.txt'), 'draft\n');
    await session.ask({ kind: 'write', fileName: 'punch.txt', diff: '+b' }, { requestId: 'w2' });
    await writeFile(path.join(files.root, 'punch.txt'), 'draft\nfinal\n');
  });
  try {
    await t.agent.send('Alpha', { text: 'make a punch list', allowAll: true });
    await until(() => t.agent.snapshot('Alpha').status === 'idle');
    const punch = (await t.byName())['punch.txt'];
    assert.equal(punch.note, 'Copilot: make a punch list');
    assert.equal(punch.versions.length, 0, 'no stray draft version');
    assert.equal(punch.edited, false);
  } finally {
    await t.done();
  }
});

test('agent: an RTAC export folder is one entry — no history files written inside it', async () => {
  const t = await setup(async (session, _prompt, files) => {
    await session.ask({ kind: 'write', fileName: 'Sub.rtac/a.xml', diff: '+x' });
    await writeFile(path.join(files.root, 'Sub.rtac', 'a.xml'), '<b/>');
  });
  try {
    await mkdir(path.join(t.files.root, 'Sub.rtac', 'Devices'), { recursive: true });
    await writeFile(path.join(t.files.root, 'Sub.rtac', 'a.xml'), '<a/>');
    await writeFile(path.join(t.files.root, 'Sub.rtac', 'Devices', 'd.xml'), '<d/>');
    await t.agent.send('Alpha', { text: 'tweak the export', allowAll: true });
    await until(() => t.agent.snapshot('Alpha').status === 'idle');
    const all = await readdir(path.join(t.files.root, 'Sub.rtac'), { recursive: true });
    assert.deepEqual(all.filter((p) => p.split(path.sep).some((s) => s.startsWith('.'))), []);
    assert.equal(t.agent.snapshot('Alpha').items.some((i) => i.type === 'versions'), false);
  } finally {
    await t.done();
  }
});

test('agent: move_entry keeps a file\'s history, and the turn versions it at its new path', async () => {
  let moved;
  const t = await setup(async (session, _prompt, files) => {
    moved = await session.tool('move_entry').handler({ from: 'notes.txt', to: 'archive/old-notes.txt' });
    await writeFile(path.join(files.root, 'archive', 'old-notes.txt'), 'one\ntwo\n');
  });
  try {
    await t.files.upload('', [{ originalname: 'notes.txt', buffer: Buffer.from('one, v2\n') }], 'second');
    await t.files.createFolder('', 'archive');
    await t.agent.send('Alpha', { text: 'archive the notes', allowAll: true });
    await until(() => t.agent.snapshot('Alpha').status === 'idle');
    assert.match(moved, /Moved notes\.txt to archive\/old-notes\.txt/);
    const archive = (await t.byName()).archive;
    const notes = archive.children.find((n) => n.name === 'old-notes.txt');
    assert.equal(notes.note, 'Copilot: archive the notes');
    assert.deepEqual(notes.versions.map((v) => v.note), ['second', 'first'], 'the old versions came along');
    assert.deepEqual(t.agent.snapshot('Alpha').items.find((i) => i.type === 'versions').paths, ['archive/old-notes.txt']);
    // A file keeps its type: a rename to another extension is refused.
    assert.match(await t.sdk.created[0].options.tools.definitions[0].handler({ from: 'archive/old-notes.txt', to: 'x.rdb' }),
      /Could not move/);
  } finally {
    await t.done();
  }
});

test('agent: a new chat mid-turn — the old turn\'s late end records nothing', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const t = await setup(async (_session, _prompt, files) => {
    await gate;
    await writeFile(path.join(files.root, 'notes.txt'), 'changed late\n');
  });
  try {
    await t.agent.send('Alpha', { text: 'slow edit' });
    await until(() => t.agent.snapshot('Alpha').status === 'working');
    await t.agent.reset('Alpha');
    release();
    await new Promise((r) => setTimeout(r, 50)); // the old session's write and idle
    assert.deepEqual(t.agent.snapshot('Alpha').items, []);
    const notes = (await t.byName())['notes.txt'];
    assert.equal(notes.note, 'first', 'not recorded as the agent\'s');
    assert.equal(notes.edited, true);
  } finally {
    await t.done();
  }
});

test('agent: an error followed by idle ends the turn once, as an error', async () => {
  const t = await setup(async (session) => {
    session.emit('session.error', { message: 'model overloaded' });
  });
  try {
    await t.agent.send('Alpha', { text: 'go' });
    await until(() => t.agent.snapshot('Alpha').status === 'error');
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(t.statuses(), ['working', 'error'], 'never idle in between, so no second send slips in');
  } finally {
    await t.done();
  }
});
