// RTAC testing: the test-input XML (harness), the plan format, the runner
// against a simulated RTAC, the report, and the service end to end.

import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { applyTestInputs, cleanInputs } from '../lib/rtacTest/harness.js';
import { matches, parsePlan, scalarOf } from '../lib/rtacTest/plan.js';
import { reportHtml } from '../lib/rtacTest/report.js';
import { runPlan } from '../lib/rtacTest/runner.js';
import { parseRtacProject } from '../lib/parsers/rtac/index.js';
import { FilesService } from '../services/files.js';
import { JobRegistry } from '../services/jobs.js';
import { RtacTestService, hardwareOf } from '../services/rtacTests.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const TP_FIXTURE = path.join(here, 'fixtures', 'dacinit', 'Tag Processor.xml');

/** A small RTAC export: the fixture Tag Processor and a Navigator Layout. */
async function exportDir(root, name = 'Feeder.rtac') {
  const dir = path.join(root, name);
  await mkdir(path.join(dir, 'SEL_RTAC'), { recursive: true });
  await copyFile(TP_FIXTURE, path.join(dir, 'SEL_RTAC', 'Tag Processor.xml'));
  await writeFile(path.join(dir, 'Navigator Layout.xml'), `<RTACModule>
  <NavigatorLayout Name="Feeder">
    <Items>
      <Item Name="SEL_RTAC">
        <Items>
          <Item Name="Tag Processor" />
        </Items>
      </Item>
    </Items>
  </NavigatorLayout>
</RTACModule>
`);
  return dir;
}

async function xmlFiles(dir) {
  const out = [];
  const walk = async (at) => {
    for (const e of await readdir(at, { withFileTypes: true })) {
      const f = path.join(at, e.name);
      if (e.isDirectory()) await walk(f);
      else if (f.endsWith('.xml')) out.push({ file: path.relative(dir, f), xml: await readFile(f, 'utf8') });
    }
  };
  await walk(dir);
  return out;
}

const INPUTS = [
  { name: 'FDR1_52A', type: 'SPS', target: 'FDR1.BKR_52A' },
  { name: 'FDR1_IA', type: 'MV', target: 'FDR1.IA' },
];

test('test inputs: a virtual tag list, Tag Processor rows and a navigator entry, rebuilt without duplicates', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rtactest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = await exportDir(root);

  await applyTestInputs(dir, { inputs: INPUTS });
  const made = await applyTestInputs(dir, { inputs: INPUTS });

  const tp = await readFile(path.join(dir, 'SEL_RTAC', 'Tag Processor.xml'), 'utf8');
  assert.equal(tp.match(/<Value>TEST_IN\./g).length, 2, 'one row per input, even after a rebuild');
  const orders = [...tp.matchAll(/<Column>SolveOrder<\/Column>\s*<Value>(\d+)/g)].map((m) => Number(m[1]));
  assert.deepEqual(orders.slice(-2), [Math.max(...orders.slice(0, -2)) + 1, Math.max(...orders.slice(0, -2)) + 2], 'solved after every other row');
  assert.match(tp, /<Value>FDR1\.IA<\/Value>[\s\S]*?<Column>DTDataType<\/Column>\s*<Value>MV</);

  const vtl = await readFile(path.join(dir, 'SEL_RTAC', 'Virtual Tag Lists', 'TEST_IN.xml'), 'utf8');
  assert.match(vtl, /<Schema>38<\/Schema>/, "the project's own ExportSource");
  assert.match(vtl, /<TagListType>Virtual<\/TagListType>/);
  assert.match(vtl, /<Quantity>2<\/Quantity>/);
  assert.match(vtl, /<Value>TEST_IN\.FDR1_52A<\/Value>/);
  assert.match(await readFile(path.join(dir, 'Navigator Layout.xml'), 'utf8'), /<Item Name="Virtual Tag Lists" IsFolder="true">\s*<Items>\s*<Item Name="TEST_IN" \/>/);

  assert.deepEqual(made.inputs.map((i) => i.tags), [['TEST_IN.FDR1_52A.stVal'], ['TEST_IN.FDR1_IA.instMag.f', 'TEST_IN.FDR1_IA.mag.f']]);
  const parsed = parseRtacProject(await xmlFiles(dir));
  assert.deepEqual(parsed.errors, []);
});

test('test inputs: a type with no row to copy and no built-in one is refused, and inputs are checked', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rtactest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = await exportDir(root);
  await assert.rejects(applyTestInputs(dir, { inputs: [{ name: 'X', type: 'STR', target: 'A.B' }] }), /no STR virtual tag to copy/);
  assert.throws(() => cleanInputs([{ name: '1bad', type: 'SPS', target: 'A' }]), /name must be/);
  assert.throws(() => cleanInputs([{ name: 'A', type: 'SPS', target: 'X' }, { name: 'a', type: 'SPS', target: 'Y' }]), /listed twice/);
});

test('plans: parsed with defaults, and the first problem named', () => {
  const plan = parsePlan(JSON.stringify({
    title: 'Feeder', device: '3555-1', within: 3,
    tests: [{ name: 'Trip', steps: [{ set: { 'A.stVal': true } }, { wait: 0.5 }, { expect: { tag: 'B', equals: true } }] }],
  }));
  assert.equal(plan.tests[0].id, 'T1');
  assert.equal(plan.tests[0].steps[2].within, 3);
  assert.throws(() => parsePlan('{'), /not valid JSON/);
  assert.throws(() => parsePlan('{"title":"x","tests":[{"name":"a","steps":[{"set":{},"wait":1}]}]}'), /exactly one of/);
  assert.throws(() => parsePlan('{"title":"x","tests":[{"name":"a","steps":[{"expect":{"tag":"B"}}]}]}'), /give equals, notEquals, min or max/);
  assert.equal(matches(100.2, { equals: 100, tolerance: 0.5 }), true);
  assert.equal(matches(7, { min: 5, max: 6 }), false);
  assert.equal(scalarOf({ stVal: true, q: {} }), true);
  assert.equal(scalarOf({ instMag: { f: 12.5 } }), 12.5);
});

/** A simulated RTAC: OUT follows IN after `lag` ms; IA_OUT = IA_IN × 2. */
function simulatedRtac({ lag = 150 } = {}) {
  const tags = new Map([['IN', false], ['OUT', false], ['IA_IN', 0], ['IA_OUT', 0], ['STUCK', false]]);
  const writes = [];
  const timers = [];
  return {
    tags,
    writes,
    read: async (name) => {
      if (!tags.has(name)) throw new Error(`HTTP 404: ${name}`);
      return name === 'IA_OUT' ? { instMag: { f: tags.get(name) }, q: {} } : tags.get(name);
    },
    write: async (name, value) => {
      if (!tags.has(name)) throw new Error(`HTTP 404: ${name}`);
      writes.push([name, value]);
      tags.set(name, value);
      if (name === 'IN') timers.push(setTimeout(() => tags.set('OUT', value), lag));
      if (name === 'IA_IN') tags.set('IA_OUT', value * 2);
    },
    stop: () => timers.forEach(clearTimeout),
  };
}

test('runner: passes, fails, holds, skips after a failure, and restores what each test set', async (t) => {
  const rtac = simulatedRtac();
  t.after(rtac.stop);
  const plan = parsePlan(JSON.stringify({
    title: 'Sim',
    tests: [
      { id: 'T1', name: 'follows', requirement: 'FDS 1', steps: [
        { set: { IN: true } }, { expect: { tag: 'OUT', equals: true, within: 1 } },
        { set: { IA_IN: 50 } }, { expect: { tag: 'IA_OUT', min: 99, max: 101, holdFor: 0.3 } },
      ] },
      { id: 'T2', name: 'never comes', steps: [
        { set: { IN: true } }, { expect: { tag: 'STUCK', equals: true, within: 0.3 } }, { wait: 5 },
      ] },
      { id: 'T3', name: 'no such tag', steps: [{ set: { NOPE: 1 } }] },
    ],
  }));
  const result = await runPlan(plan, rtac, { device: 'SIM', pollMs: 50 });
  const [t1, t2, t3] = result.tests;
  assert.equal(t1.status, 'pass');
  assert.ok(t1.steps[1].after >= 0.1 && t1.steps[1].after < 1, `OUT came after the lag (${t1.steps[1].after} s)`);
  assert.equal(t1.steps[3].observed, 100);
  assert.equal(t2.status, 'fail');
  assert.match(t2.steps[1].detail, /STUCK read false, expected = true within 0\.3 s/);
  assert.equal(t2.steps[2].status, 'skipped');
  assert.equal(t3.status, 'error');
  assert.deepEqual(result.summary, { total: 3, pass: 1, fail: 1, error: 1, skipped: 0 });
  // Every test put its inputs back to what they were before it.
  assert.equal(rtac.tags.get('IN'), false);
  assert.equal(rtac.tags.get('IA_IN'), 0);
  assert.deepEqual(t1.restore.map((r) => [r.tag, r.ok]), [['IA_IN', true], ['IN', true]]);

  const html = reportHtml(result, { planPath: 'Tests/sim.rtactest.json' });
  assert.match(html, /<!DOCTYPE html>/);
  assert.match(html, /2 of 3 tests did not pass/);
  assert.match(html, /FDS 1/);
  assert.doesNotMatch(html, /<script/);
});

test('runner: an abort stops mid-test, still restores, and skips the rest', async (t) => {
  const rtac = simulatedRtac();
  t.after(rtac.stop);
  const plan = parsePlan(JSON.stringify({
    title: 'Abort',
    tests: [
      { name: 'long', steps: [{ set: { IN: true } }, { wait: 10 }] },
      { name: 'later', steps: [{ wait: 0.1 }] },
    ],
  }));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const result = await runPlan(plan, rtac, { device: 'SIM', signal: controller.signal });
  assert.equal(result.aborted, true);
  assert.equal(result.tests[0].status, 'error');
  assert.equal(result.tests[1].status, 'skipped');
  assert.equal(rtac.tags.get('IN'), false, 'restored after the abort');
});

test('service: the test copy and the reports go in Testing/, a report a new version each run', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rtactest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new FilesService({ dataDir: path.join(root, 'files'), onChanged: () => {} });
  await files.init();
  await files.createFolder('', 'Settings');
  const src = await exportDir(path.join(root, 'src'));
  await files.placeEntry('Settings', 'Feeder.rtac', 'from AcRTAC', (target) => import('../lib/fs.js').then((m) => m.copyEntry(src, target)), { directory: true });

  const rtac = simulatedRtac();
  t.after(rtac.stop);
  const jobs = new JobRegistry();
  const service = new RtacTestService({
    projects: { bundle: async () => ({ files }) },
    rtac: { tagIo: async (id) => ({ device: id, read: rtac.read, write: rtac.write, fid: async () => 'SEL-3555-R151-V0-Z001' }) },
    jobs,
    acrtac: null,
  });

  const made = await service.testInputs('P', { rtac: 'Settings/Feeder.rtac', inputs: INPUTS });
  assert.equal(made.path, 'Testing/Feeder (test).rtac');
  // A second build is a new version of the copy, in the folder made the first time.
  await service.testInputs('P', { rtac: 'Settings/Feeder.rtac', inputs: INPUTS });
  await assert.rejects(service.testInputs('P', { rtac: made.path, inputs: INPUTS }), /already a test copy/);

  await writeFile(path.join(files.root, 'Settings', 'feeder.rtactest.json'), JSON.stringify({
    title: 'Feeder', device: '3555-1', tests: [{ name: 'follows', steps: [{ set: { IN: true } }, { expect: { tag: 'OUT', equals: true } }] }],
  }));
  for (let i = 0; i < 2; i += 1) {
    const { job, report } = await service.run('P', { plan: 'Settings/feeder.rtactest.json' });
    const result = await service.wait(job);
    assert.equal(report, 'Testing/feeder report.html');
    assert.deepEqual(result.summary, { total: 1, pass: 1, fail: 0, error: 0, skipped: 0 });
  }
  const tree = JSON.stringify(await files.tree());
  assert.match(tree, /feeder report\.html/);
  const sidecar = JSON.parse(await readFile(path.join(files.root, 'Testing', '.versions.json'), 'utf8'));
  assert.equal(sidecar['Feeder (test).rtac'].history.length, 1, 'the rebuild stacked on the first copy');
  assert.equal(sidecar['feeder report.html'].history.length, 1, 'the second run stacked on the first');
  assert.match(sidecar['feeder report.html'].note, /Test run on 3555-1: 1\/1 passed/);
  await assert.rejects(service.run('P', { plan: 'Settings/Feeder.rtac' }), /not a test plan/);
  assert.deepEqual(hardwareOf('SEL-3555-R151-V0-Z001'), { model: '3555', firmware: 'R151' });
});

test('service: a run loads the plan\'s test copy first — only when the RTAC is not already running that version', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rtactest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new FilesService({ dataDir: path.join(root, 'files'), onChanged: () => {} });
  await files.init();
  await files.createFolder('', 'Settings');
  const src = await exportDir(path.join(root, 'src'));
  const { copyEntry } = await import('../lib/fs.js');
  await files.placeEntry('Settings', 'Feeder.rtac', 'from AcRTAC', (target) => copyEntry(src, target), { directory: true });

  const rtac = simulatedRtac();
  t.after(rtac.stop);
  const jobs = new JobRegistry();
  let running = 'Factory';
  const imports = [];
  const loads = [];
  const service = () => new RtacTestService({
    projects: { bundle: async () => ({ files }) },
    rtac: {
      tagIo: async (id) => ({ device: id, read: rtac.read, write: rtac.write, fid: async () => 'SEL-3555-R151-V0-Z001', fingerprint: async () => `fp-${running}` }),
      uploadDatabase: async ({ project }) => ({ job: jobs.start('load', async () => { loads.push(project); running = project; }).id }),
    },
    acrtac: { import: async (_f, { items, deviceType, firmware }) => ({ job: jobs.start('import', async () => { imports.push([items[0].name, deviceType, firmware]); }).id }) },
    jobs,
    dataDir: root,
  });
  let tests = service();
  const made = await tests.testInputs('P', { rtac: 'Settings/Feeder.rtac', inputs: INPUTS });
  await writeFile(path.join(files.root, 'Testing', 'feeder.rtactest.json'), JSON.stringify({
    title: 'Feeder', device: '3555-1', rtac: made.path,
    tests: [{ name: 'follows', steps: [{ set: { IN: true } }, { expect: { tag: 'OUT', equals: true } }] }],
  }));
  const run = async () => tests.wait((await tests.run('P', { plan: 'Testing/feeder.rtactest.json' })).job);

  await run();
  assert.deepEqual(imports, [['Feeder_TEST_1', '3555', 'R151']], 'first run: imported (model and firmware from the FID) …');
  assert.deepEqual(loads, ['Feeder_TEST_1'], '… and loaded');

  tests = service(); // a restart keeps what was loaded where
  await run();
  assert.equal(loads.length, 1, 'same version still running: no reload');

  running = 'Something else'; // someone loaded another project since
  await run();
  assert.deepEqual(loads, ['Feeder_TEST_1', 'Feeder_TEST_1'], 'reloaded, under the same name (same version of the copy)');

  await tests.testInputs('P', { rtac: 'Settings/Feeder.rtac', inputs: INPUTS }); // rebuilt copy
  const result = await run();
  assert.deepEqual(loads.at(-1), 'Feeder_TEST_2', 'a new version of the copy is a new AcRTAC project');
  assert.equal(result.summary.pass, 1);

  await writeFile(path.join(files.root, 'Testing', 'bad.rtactest.json'), JSON.stringify({
    title: 'Bad', device: '3555-1', rtac: 'Testing/Nope.rtac', tests: [{ name: 'x', steps: [{ wait: 0 }] }],
  }));
  await assert.rejects(tests.run('P', { plan: 'Testing/bad.rtactest.json' }), /Nope\.rtac is not an RTAC export/);
});
