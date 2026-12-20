// The SEL documentation library as the Copilot agent sees it: the index's
// page reads and document lookup, the three tools over them, and the agent
// offering those tools (and saying so in its instructions) only when an
// index is open.

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { AgentService } from '../services/agent.js';
import { selTools } from '../services/agentSel.js';
import { ProjectsService } from '../services/projects.js';
import { SelFullText } from '../services/selFullText.js';

const DOCS = [
  {
    path: 'Instruction Manuals/487E_IM_20240405.pdf',
    folder: 'Instruction Manuals',
    title: 'SEL-487E Transformer Protection Relay Instruction Manual',
    pages: {
      1: 'SEL-487E Transformer Protection Relay Instruction Manual',
      412: 'The 87R restrained differential element compares operate and restraint quantities.',
      413: 'Set O87P to the minimum pickup of the restrained differential element.',
    },
  },
  {
    path: 'Application Guides/AG2014-12_20150101.pdf',
    folder: 'Application Guides',
    title: 'Applying Transformer Differential Protection',
    pages: { 1: 'Applying Transformer Differential Protection', 2: 'Harmonic blocking keeps the differential element secure during inrush.' },
  },
];

/** An index in the shape tools/build-sel-index.mjs writes, rows and all. */
function writeIndex(file, { withRows = true } = {}) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE docs (path TEXT PRIMARY KEY, name TEXT, folder TEXT, size INTEGER, mtime INTEGER,
                       pages INTEGER, indexed_at TEXT, title TEXT, intro TEXT);
    CREATE VIRTUAL TABLE pages USING fts5(body, path UNINDEXED, page UNINDEXED);
    CREATE TABLE page_meta (path TEXT NOT NULL, page INTEGER NOT NULL, prose REAL NOT NULL,
                            ${withRows ? 'row INTEGER,' : ''} PRIMARY KEY (path, page)) WITHOUT ROWID;
  `);
  for (const doc of DOCS) {
    const entries = Object.entries(doc.pages);
    db.prepare('INSERT INTO docs VALUES (?,?,?,?,?,?,?,?,?)')
      .run(doc.path, path.basename(doc.path), doc.folder, 1, 1, entries.length, 'now', doc.title, '');
    for (const [page, body] of entries) {
      const { lastInsertRowid } = db.prepare('INSERT INTO pages (body, path, page) VALUES (?,?,?)').run(body, doc.path, Number(page));
      if (withRows) db.prepare('INSERT INTO page_meta VALUES (?,?,?,?)').run(doc.path, Number(page), 1, lastInsertRowid);
      else db.prepare('INSERT INTO page_meta VALUES (?,?,?)').run(doc.path, Number(page), 1);
    }
  }
  db.close();
}

async function withIndex(fn, options) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'projector-sel-agent-'));
  const file = path.join(dir, 'index.sqlite');
  writeIndex(file, options);
  const selText = new SelFullText();
  selText.open(file);
  try {
    await fn(selText);
  } finally {
    selText.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('sel index: reads a page range by path, with or without page rows', async () => {
  for (const withRows of [true, false]) {
    await withIndex((selText) => {
      const doc = selText.readPages('Instruction Manuals/487E_IM_20240405.pdf', 412, 3);
      assert.equal(doc.title, 'SEL-487E Transformer Protection Relay Instruction Manual');
      assert.deepEqual(doc.pages.map((p) => p.page), [412, 413]); // 414 does not exist
      assert.match(doc.pages[1].text, /O87P/);
      assert.equal(selText.readPages('Instruction Manuals/nope.pdf', 1, 1), null);
    }, { withRows });
  }
});

test('sel index: finds documents by model number or title words', async () => {
  await withIndex((selText) => {
    assert.equal(selText.findDocuments('SEL-487E')[0].path, 'Instruction Manuals/487E_IM_20240405.pdf');
    assert.equal(selText.findDocuments('applying transformer')[0].path, 'Application Guides/AG2014-12_20150101.pdf');
    assert.deepEqual(selText.findDocuments('zzz'), []);
  });
});

test('sel tools: search, find and read return text the model can cite', async () => {
  await withIndex(async (selText) => {
    const tools = Object.fromEntries(selTools(selText).map((t) => [t.name, t]));
    assert.deepEqual(Object.keys(tools).sort(), ['sel_docs_find', 'sel_docs_read', 'sel_docs_search']);
    for (const tool of Object.values(tools)) {
      assert.equal(tool.skipPermission, true, 'read-only: no approval card');
      assert.equal(tool.defer, 'never', 'always loaded, never behind tool search');
    }

    const found = await tools.sel_docs_search.handler({ query: 'restrained differential' });
    assert.match(found, /SEL-487E Transformer Protection Relay Instruction Manual — Instruction Manuals\/487E_IM_20240405\.pdf, page 412/);
    // Scoped to manuals, the text is searched (Atlas scopes manuals by name).
    assert.match(await tools.sel_docs_search.handler({ query: 'O87P', type: 'Instruction Manuals' }), /page 413/);
    assert.match(await tools.sel_docs_search.handler({ query: 'qqqq' }), /No pages match/);

    assert.match(await tools.sel_docs_find.handler({ name: '487E' }), /487E_IM_20240405\.pdf \(Instruction Manuals, 3 pages\)/);

    const read = await tools.sel_docs_read.handler({ path: 'Instruction Manuals/487E_IM_20240405.pdf', page: 412, count: 2 });
    assert.match(read, /<<< page 412 >>>\nThe 87R restrained/);
    assert.match(read, /<<< page 413 >>>/);
    assert.match(await tools.sel_docs_read.handler({ path: 'nope.pdf', page: 1 }), /No document at/);
  });
});

test('sel tools: none without an index', () => {
  assert.deepEqual(selTools(null), []);
  assert.deepEqual(selTools(new SelFullText()), []);
});

test('agent: sessions get the SEL tools and instructions only when the index is open', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'projector-agent-sel-'));
  const projects = new ProjectsService({ dataDir, catalog: null, events: { publish() {} } });
  const sessions = [];
  const sdk = {
    CopilotClient: class {
      async start() {}
      async stop() {}
      async createSession(options) {
        const session = {
          options,
          on() {},
          async send() { return 'm1'; },
          async abort() {},
          async disconnect() {},
        };
        sessions.push(session);
        return session;
      }
    },
    RuntimeConnection: { forSpawnedStdio: () => ({}) },
  };
  try {
    await projects.init();
    await projects.create('Alpha');
    await withIndex(async (selText) => {
      const agent = new AgentService({ projects, events: { publish() {} }, selText, loadSdk: async () => sdk, log: () => {} });
      await agent.send('Alpha', { text: 'what is O87P?' });
      const options = sessions[0].options;
      assert.deepEqual(options.tools.definitions.map((t) => t.name).sort(), ['move_entry', 'sel_docs_find', 'sel_docs_read', 'sel_docs_search']);
      assert.match(options.systemMessage.content, /SEL documentation library: you have the complete public SEL/);
      assert.match(options.systemMessage.content, /2 documents, 5 pages/);
      await agent.close();
    });
    const bare = new AgentService({ projects, events: { publish() {} }, loadSdk: async () => sdk, log: () => {} });
    await bare.send('Alpha', { text: 'hello' });
    assert.deepEqual(sessions[1].options.tools.definitions.map((t) => t.name), ['move_entry']);
    assert.doesNotMatch(sessions[1].options.systemMessage.content, /SEL documentation library/);
    await bare.close();
  } finally {
    projects.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
