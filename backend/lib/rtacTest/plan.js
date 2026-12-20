// RTAC test plans — what a test does, as a file in the project
// (`<name>.rtactest.json`), written by Copilot or by hand and run by
// services/rtacTests.js against a bench RTAC.
//
//   {
//     "title": "Feeder 1 breaker logic",
//     "device": "3555-1",                     bench RTAC (the run may name another)
//     "rtac": "Testing/Feeder (test).rtac",   RTAC export to run it on: loaded
//                                             first unless already running
//     "description": "…",                     optional
//     "within": 2,                            default seconds an expect may take
//     "tests": [{
//       "id": "T1", "name": "Trip on relay trip", "requirement": "FDS §4.5",
//       "steps": [
//         { "set": { "TEST_IN.FDR1_TRIP.stVal": true } },
//         { "wait": 0.5 },
//         { "expect": { "tag": "FDR1_BKR_OPEN", "equals": true, "within": 2 } },
//         { "expect": { "tag": "FDR1_IA", "min": 95, "max": 105, "holdFor": 3 } }
//       ]
//     }]
//   }
//
// A step is exactly one of set / wait / expect, with an optional "note".
// expect takes equals, notEquals, min and/or max (tolerance widens equals for
// numbers); it passes the moment the tag matches within `within` seconds, and
// with holdFor it must then keep matching that long. Every tag a test sets is
// put back to the value it had before the test, whatever happens.

const MAX_TESTS = 500;
const MAX_STEPS = 500;
const MAX_SECONDS = 3600;

function isScalar(v) {
  return typeof v === 'boolean' || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
}

function seconds(value, where, { min = 0 } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > MAX_SECONDS) {
    throw new Error(`${where}: must be a number of seconds from ${min} to ${MAX_SECONDS}`);
  }
  return value;
}

function step(raw, where, within) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${where}: must be an object`);
  const kinds = ['set', 'wait', 'expect'].filter((k) => k in raw);
  if (kinds.length !== 1) throw new Error(`${where}: needs exactly one of "set", "wait" or "expect"`);
  const note = raw.note == null ? null : String(raw.note);
  if (kinds[0] === 'wait') return { kind: 'wait', seconds: seconds(raw.wait, `${where}.wait`), note };
  if (kinds[0] === 'set') {
    const set = raw.set;
    if (!set || typeof set !== 'object' || Array.isArray(set) || !Object.keys(set).length) {
      throw new Error(`${where}.set: must map tag names to values, e.g. { "TEST_IN.X.stVal": true }`);
    }
    const values = Object.entries(set).map(([tag, value]) => {
      if (!tag.trim()) throw new Error(`${where}.set: a tag name is empty`);
      if (!isScalar(value)) throw new Error(`${where}.set.${tag}: value must be true/false, a number or text`);
      return { tag: tag.trim(), value };
    });
    return { kind: 'set', values, note };
  }
  const e = raw.expect;
  if (!e || typeof e !== 'object' || Array.isArray(e)) throw new Error(`${where}.expect: must be an object`);
  const tag = String(e.tag ?? '').trim();
  if (!tag) throw new Error(`${where}.expect.tag: is required`);
  const check = {};
  for (const key of ['equals', 'notEquals']) {
    if (key in e) {
      if (!isScalar(e[key])) throw new Error(`${where}.expect.${key}: must be true/false, a number or text`);
      check[key] = e[key];
    }
  }
  for (const key of ['min', 'max', 'tolerance']) {
    if (key in e) {
      if (typeof e[key] !== 'number' || !Number.isFinite(e[key])) throw new Error(`${where}.expect.${key}: must be a number`);
      check[key] = e[key];
    }
  }
  if (!('equals' in check) && !('notEquals' in check) && !('min' in check) && !('max' in check)) {
    throw new Error(`${where}.expect: give equals, notEquals, min or max`);
  }
  return {
    kind: 'expect',
    tag,
    check,
    within: 'within' in e ? seconds(e.within, `${where}.expect.within`) : within,
    holdFor: 'holdFor' in e ? seconds(e.holdFor, `${where}.expect.holdFor`) : 0,
    note,
  };
}

/** Parse plan text; throws with the first problem, worded for whoever wrote it. */
function parsePlan(text) {
  let raw;
  try {
    raw = JSON.parse(String(text).replace(/^﻿/, ''));
  } catch (err) {
    throw new Error(`not valid JSON: ${err.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('a plan is a JSON object');
  const title = String(raw.title ?? '').trim();
  if (!title) throw new Error('"title" is required');
  const within = 'within' in raw ? seconds(raw.within, 'within') : 2;
  if (!Array.isArray(raw.tests) || !raw.tests.length) throw new Error('"tests" must list at least one test');
  if (raw.tests.length > MAX_TESTS) throw new Error(`at most ${MAX_TESTS} tests`);
  const ids = new Set();
  const tests = raw.tests.map((t, i) => {
    const where = `tests[${i}]`;
    if (!t || typeof t !== 'object') throw new Error(`${where}: must be an object`);
    const id = String(t.id ?? `T${i + 1}`).trim();
    if (ids.has(id)) throw new Error(`${where}: id ${id} is used twice`);
    ids.add(id);
    const name = String(t.name ?? '').trim();
    if (!name) throw new Error(`${where}.name: is required`);
    if (!Array.isArray(t.steps) || !t.steps.length) throw new Error(`${where}.steps: must list at least one step`);
    if (t.steps.length > MAX_STEPS) throw new Error(`${where}.steps: at most ${MAX_STEPS}`);
    return {
      id,
      name,
      requirement: t.requirement == null ? null : String(t.requirement),
      steps: t.steps.map((s, j) => step(s, `${where}.steps[${j}]`, within)),
    };
  });
  return {
    title,
    device: raw.device == null ? null : String(raw.device).trim() || null,
    rtac: raw.rtac == null ? null : String(raw.rtac).replace(/\\/g, '/').replace(/^\.?\/+/, '').trim() || null,
    description: raw.description == null ? null : String(raw.description),
    tests,
  };
}

/** Whether `value` passes `check` (from an expect step). */
function matches(value, check) {
  if ('equals' in check) {
    const want = check.equals;
    if (typeof want === 'number' && typeof value === 'number') {
      if (Math.abs(value - want) > (check.tolerance ?? 0)) return false;
    } else if (value !== want) return false;
  }
  if ('notEquals' in check && value === check.notEquals) return false;
  if ('min' in check && !(typeof value === 'number' && value >= check.min)) return false;
  if ('max' in check && !(typeof value === 'number' && value <= check.max)) return false;
  return true;
}

/** "= true", "between 95 and 105", … — what an expect wanted, in words. */
function describeCheck(check) {
  const parts = [];
  if ('equals' in check) {
    parts.push(`= ${JSON.stringify(check.equals)}${check.tolerance ? ` ± ${check.tolerance}` : ''}`);
  }
  if ('notEquals' in check) parts.push(`≠ ${JSON.stringify(check.notEquals)}`);
  if ('min' in check && 'max' in check) parts.push(`between ${check.min} and ${check.max}`);
  else if ('min' in check) parts.push(`≥ ${check.min}`);
  else if ('max' in check) parts.push(`≤ ${check.max}`);
  return parts.join(', ');
}

/**
 * A tag's value as a test compares it: an IEC 61850 structure is read as its
 * status or magnitude (SPS/INS → stVal, MV → instMag.f, STR → strVal), so a
 * plan can expect `FDR1_BKR = true` on an SPS tag.
 */
function scalarOf(value) {
  if (value === null || typeof value !== 'object') return value;
  if ('stVal' in value) return scalarOf(value.stVal);
  if (value.instMag && typeof value.instMag === 'object' && 'f' in value.instMag) return value.instMag.f;
  if (value.mag && typeof value.mag === 'object' && 'f' in value.mag) return value.mag.f;
  if ('strVal' in value) return value.strVal;
  return value;
}

export { describeCheck, matches, parsePlan, scalarOf };
