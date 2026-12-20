// The agent kit: a project's .github folder for a Copilot agent running
// outside Projector. End to end — a real loopback server, the kit written
// into the project, and its launcher run as a child process the way the
// Copilot app would run it — and the begin/finish bracket recording that
// agent's edits as versions.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { Router, createServer } from '../lib/router.js';
import { agentRoutes } from '../routes/agent.js';
import { AgentService } from '../services/agent.js';
import { AgentKit, reference } from '../services/agentKit.js';
import { ProjectsService } from '../services/projects.js';

const run = promisify(execFile);

/** A stand-in for the SEL full-text index (services/selFullText.js). */
const selText = {
  status: () => ({ available: true, documents: 2, pages: 5, folders: [{ folder: 'Instruction Manuals' }] }),
  search: (query) => ({
    groups: [{
      folder: 'Instruction Manuals',
      label: 'Instruction Manuals',
      hits: [{ path: 'Instruction Manuals/487E.pdf', title: 'SEL-487E Instruction Manual', page: 412, snippet: `…${query}…` }],
    }],
  }),
  findDocuments: () => [],
  readPages: () => null,
};

async function setup({ sel = selText } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'projector-kit-'));
  const projects = new ProjectsService({ dataDir, catalog: { databases: () => [] } });
  await projects.init();
  await projects.create('Alpha');
  const agent = new AgentService({ projects, selText: sel, loadSdk: async () => { throw new Error('no SDK in this test'); } });
  const app = Router();
  app.use('/api/agent', agentRoutes(agent));
  const server = await new Promise((resolve) => {
    const s = createServer(app).listen(0, '127.0.0.1', () => resolve(s));
  });
  await writeFile(path.join(dataDir, 'api.json'), JSON.stringify({ port: server.address().port }));
  const kit = new AgentKit({ agent, projects, platform: 'linux', log: () => {} });
  await kit.write('Alpha');
  const { files } = await projects.bundle('Alpha');
  const github = path.join(files.root, '.github');
  return {
    dataDir, projects, agent, kit, files, github, server,
    /** Run the launcher like an outside agent's shell would. */
    tool: async (...args) => (await run(path.join(github, 'projector', 'tool'), args, { cwd: files.root })).stdout,
    done: async () => {
      server.close();
      projects.close?.();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test('agent kit: writes instructions, skills and a runnable launcher; hidden from the explorer', async () => {
  const t = await setup();
  try {
    const instructions = await readFile(path.join(t.github, 'copilot-instructions.md'), 'utf8');
    assert.match(instructions, /begin_task/);
    assert.match(instructions, /### move_entry/);
    assert.match(instructions, /projector-sel-docs/);
    assert.ok(instructions.includes(path.join(t.github, 'projector', 'tool')), 'shows the absolute launcher path');
    const sel = await readFile(path.join(t.github, 'skills', 'projector-sel-docs', 'SKILL.md'), 'utf8');
    assert.match(sel, /^---\nname: projector-sel-docs\ndescription: .+\n---\n/);
    assert.match(sel, /### sel_docs_search/);
    assert.match(sel, /`--type` \(string, optional\), one of: "Instruction Manuals"/);
    // No RTAC testing wired in → no RTAC skill.
    await assert.rejects(stat(path.join(t.github, 'skills', 'projector-rtac-testing')));
    assert.ok(((await stat(path.join(t.github, 'projector', 'tool'))).mode & 0o111) !== 0, 'the launcher is executable');
    // Dot-entries are not in the tree: the kit is invisible in Projector.
    assert.deepEqual((await t.files.tree()).map((n) => n.name), []);
  } finally {
    await t.done();
  }
});

test('agent kit: rewriting keeps what the user added outside the managed block, and drops a skill that no longer applies', async () => {
  const t = await setup();
  try {
    const file = path.join(t.github, 'copilot-instructions.md');
    await writeFile(file, `${await readFile(file, 'utf8')}\n## Our own notes\nAlways use 52b for breakers.\n`);
    t.agent.selText = null; // the index went away
    await t.kit.write('Alpha');
    const after = await readFile(file, 'utf8');
    assert.match(after, /Always use 52b for breakers\./);
    assert.equal(after.match(/projector:begin/g).length, 1, 'one managed block, replaced in place');
    assert.doesNotMatch(after, /projector-sel-docs/);
    await assert.rejects(stat(path.join(t.github, 'skills', 'projector-sel-docs')));
  } finally {
    await t.done();
  }
});

test('agent kit: the launcher runs the backend\'s tools, and begin/finish record the outside agent\'s edits as versions', async () => {
  const t = await setup();
  try {
    await t.files.upload('', [{ originalname: 'notes.txt', buffer: Buffer.from('one\n') }], 'first');
    await t.files.upload('', [{ originalname: 'hand.txt', buffer: Buffer.from('a\n') }], 'first');
    await writeFile(path.join(t.files.root, 'hand.txt'), 'a, by hand\n'); // edited before the task

    assert.match(await t.tool('sel_docs_search', '--query', '87R restrained'), /SEL-487E Instruction Manual — Instruction Manuals\/487E\.pdf, page 412/);
    // Arguments as JSON on stdin, quotes and all.
    const child = execFile(path.join(t.github, 'projector', 'tool'), ['sel_docs_search', '-']);
    child.stdin.end('{"query": "\\"87R\\" restrained"}');
    const out = await new Promise((resolve) => { let s = ''; child.stdout.on('data', (d) => { s += d; }); child.on('close', () => resolve(s)); });
    assert.match(out, /"87R" restrained/);

    assert.match(await t.tool('begin_task', '--note', 'add a second line'), /Task started: Copilot: add a second line/);
    await writeFile(path.join(t.files.root, 'notes.txt'), 'one\ntwo\n');
    await writeFile(path.join(t.files.root, 'new.txt'), 'fresh\n');
    const finished = await t.tool('finish_task');
    assert.match(finished, /2 file\(s\) recorded/);

    const byName = Object.fromEntries((await t.files.tree()).map((n) => [n.name, n]));
    assert.equal(byName['notes.txt'].note, 'Copilot: add a second line');
    assert.equal(byName['notes.txt'].edited, false);
    assert.equal(await readFile(path.join(t.files.root, byName['notes.txt'].versions[0].path), 'utf8'), 'one\n');
    assert.equal(byName['new.txt'].note, 'Copilot: add a second line');
    assert.equal(byName['hand.txt'].edited, true, 'a hand edit before the task is left alone');

    // finish with nothing open says so; an unknown tool fails with the reason.
    assert.match(await t.tool('finish_task'), /No task was open/);
    await assert.rejects(t.tool('no_such_tool'), (err) => /no such tool: no_such_tool/.test(err.stderr));
  } finally {
    await t.done();
  }
});

test('agent kit: move_entry through the launcher keeps history, and the task versions the file at its new path', async () => {
  const t = await setup();
  try {
    await t.files.upload('', [{ originalname: 'notes.txt', buffer: Buffer.from('one\n') }], 'first');
    await t.files.createFolder('', 'archive');
    await t.tool('begin_task', '--note', 'archive the notes');
    assert.match(await t.tool('move_entry', '--from', 'notes.txt', '--to', 'archive/old-notes.txt'), /history moved with it/);
    await writeFile(path.join(t.files.root, 'archive', 'old-notes.txt'), 'one\ntwo\n');
    assert.match(await t.tool('finish_task'), /archive\/old-notes\.txt/);
    const notes = Object.fromEntries((await t.files.tree()).map((n) => [n.name, n])).archive.children[0];
    assert.equal(notes.note, 'Copilot: archive the notes');
    assert.deepEqual(notes.versions.map((v) => v.note), ['first']);
  } finally {
    await t.done();
  }
});

test('agent kit: the launcher explains when Projector is not running', async () => {
  const t = await setup();
  try {
    await rm(path.join(t.dataDir, 'api.json'));
    await assert.rejects(t.tool('finish_task'), (err) => /Projector is not running/.test(err.stderr));
  } finally {
    await t.done();
  }
});

test('agent kit: the reference lists every argument, lists of objects via stdin', () => {
  const text = reference({
    name: 'x', description: 'Does x.',
    parameters: {
      type: 'object',
      properties: {
        tags: { type: 'array', items: { type: 'string' } },
        inputs: { type: 'array', items: { type: 'object', properties: { name: { type: 'string', description: 'N' } }, required: ['name'] } },
      },
      required: ['tags'],
    },
  });
  assert.match(text, /`--tags` \(list of strings: repeat the flag, required\)/);
  assert.match(text, /`--inputs` \(list of objects: pass it as JSON on stdin, optional\)/);
  assert.match(text, /- `name` — N/);
});
