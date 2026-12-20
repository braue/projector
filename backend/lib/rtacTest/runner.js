// Runs a parsed test plan (plan.js) against one RTAC, through `io`:
//   io.read(tag)          → the tag's value (an IEC 61850 structure is fine)
//   io.write(tag, value)  → resolves once written
// so the same runner drives a bench RTAC (services/rtacTests.js) and a test
// double. Deterministic: it does exactly what the plan says, in order.
//
// Each test is independent: before a test first writes a tag it reads what
// the tag held, and after the test — passed, failed, errored or aborted — it
// writes every such tag back, newest first. A failed step ends its test (the
// later steps are recorded as skipped); the next test still runs. An expect
// reads the tag every `pollMs` until it matches or `within` runs out — over
// the RTAC's JSON API, so timing is to about the poll interval, not the
// logic's scan.

import { describeCheck, matches, scalarOf } from './plan.js';

const POLL_MS = 200;

function abortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Aborted'));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    }, { once: true });
  });
}

const errText = (err) => err?.message ?? String(err);
const shown = (v) => (v === undefined ? '(unread)' : JSON.stringify(v));

async function runStep(s, io, ctx) {
  const started = ctx.clock();
  const out = { kind: s.kind, note: s.note, startedAt: new Date(started).toISOString() };
  const done = (fields) => ({ ...out, ...fields, ms: Math.round(ctx.clock() - started) });

  if (s.kind === 'wait') {
    await ctx.sleep(s.seconds * 1000);
    return done({ status: 'pass', detail: `waited ${s.seconds} s` });
  }

  if (s.kind === 'set') {
    const written = [];
    for (const { tag, value } of s.values) {
      if (!ctx.originals.has(tag)) {
        // What the tag held before the test, to put back afterwards.
        const before = await io.read(tag).then(scalarOf, () => undefined);
        ctx.originals.set(tag, before);
      }
      try {
        await io.write(tag, value);
      } catch (err) {
        return done({ status: 'error', detail: `could not write ${tag}: ${errText(err)}`, values: s.values });
      }
      written.push(`${tag} = ${JSON.stringify(value)}`);
    }
    return done({ status: 'pass', detail: written.join(', '), values: s.values });
  }

  // expect
  const wanted = describeCheck(s.check);
  const deadline = started + s.within * 1000;
  let last;
  let readError = null;
  let matchedAt = null;
  for (;;) {
    try {
      last = scalarOf(await io.read(s.tag));
      readError = null;
    } catch (err) {
      readError = errText(err);
    }
    const now = ctx.clock();
    const ok = readError === null && matches(last, s.check);
    if (ok && matchedAt === null) matchedAt = now;
    if (!ok && matchedAt !== null) {
      // It matched, then stopped matching before holdFor was up.
      return done({
        status: 'fail', tag: s.tag, expected: wanted, observed: last,
        detail: `${s.tag} ${wanted} held ${((now - matchedAt) / 1000).toFixed(1)} s, then read ${shown(last)} (needed ${s.holdFor} s)`,
      });
    }
    if (matchedAt !== null && now - matchedAt >= s.holdFor * 1000) {
      const after = ((matchedAt - started) / 1000).toFixed(1);
      return done({
        status: 'pass', tag: s.tag, expected: wanted, observed: last, after: Number(after),
        detail: `${s.tag} = ${shown(last)} after ${after} s${s.holdFor ? `, held ${s.holdFor} s` : ''}`,
      });
    }
    if (matchedAt === null && now >= deadline) {
      return done({
        status: readError ? 'error' : 'fail', tag: s.tag, expected: wanted, observed: last,
        detail: readError
          ? `could not read ${s.tag}: ${readError}`
          : `${s.tag} read ${shown(last)}, expected ${wanted} within ${s.within} s`,
      });
    }
    await ctx.sleep(ctx.pollMs);
  }
}

/**
 * Run `plan` (parsePlan's result) on `device`. `log` narrates; `signal`
 * aborts (the current test still restores its tags). Returns the result the
 * report is drawn from.
 */
async function runPlan(plan, io, { device, signal = null, log = () => {}, pollMs = POLL_MS, clock = () => Date.now() } = {}) {
  const sleep = (ms) => abortable(ms, signal);
  const startedAt = new Date(clock()).toISOString();
  const tests = [];
  let aborted = false;

  for (const test of plan.tests) {
    if (signal?.aborted) aborted = true;
    if (aborted) {
      tests.push({ ...pick(test), status: 'skipped', steps: test.steps.map(skipped), restore: [] });
      continue;
    }
    log(`${test.id} ${test.name}`);
    const ctx = { originals: new Map(), sleep, clock, pollMs };
    const steps = [];
    let status = 'pass';
    for (const [i, s] of test.steps.entries()) {
      if (status !== 'pass') {
        steps.push(skipped(s));
        continue;
      }
      let result;
      try {
        result = await runStep(s, io, ctx);
      } catch (err) {
        if (signal?.aborted) aborted = true;
        result = { kind: s.kind, note: s.note, status: 'error', detail: aborted ? 'aborted' : errText(err) };
      }
      steps.push(result);
      if (result.status !== 'pass') {
        status = result.status;
        log(`  step ${i + 1}: ${result.status.toUpperCase()} — ${result.detail}`);
      }
    }
    // Put back everything the test set, newest first — even after an abort.
    const restore = [];
    for (const [tag, value] of [...ctx.originals].reverse()) {
      if (value === undefined || (value !== null && typeof value === 'object')) {
        restore.push({ tag, ok: false, detail: 'original value unknown; left as the test set it' });
        continue;
      }
      try {
        await io.write(tag, value);
        restore.push({ tag, ok: true, value });
      } catch (err) {
        restore.push({ tag, ok: false, value, detail: errText(err) });
      }
    }
    if (restore.some((r) => !r.ok)) log(`  could not restore: ${restore.filter((r) => !r.ok).map((r) => r.tag).join(', ')}`);
    log(`  ${status.toUpperCase()}`);
    tests.push({ ...pick(test), status, steps, restore });
  }

  const count = (s) => tests.filter((t) => t.status === s).length;
  return {
    title: plan.title,
    description: plan.description,
    device,
    startedAt,
    endedAt: new Date(clock()).toISOString(),
    aborted,
    summary: { total: tests.length, pass: count('pass'), fail: count('fail'), error: count('error'), skipped: count('skipped') },
    tests,
  };
}

const pick = (t) => ({ id: t.id, name: t.name, requirement: t.requirement });
const skipped = (s) => ({ kind: s.kind, note: s.note, status: 'skipped', detail: '' });

export { runPlan };
