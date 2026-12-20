// RTAC testing, handed to the Copilot agent (services/rtacTests.js does the
// work). Read-only tools run without a card; the ones that change the project
// or a bench RTAC ask first, like any edit (unless "Allowing everything").
//
//   rtac_bench        the bench RTACs and what each is running
//   rtac_tags         an RTAC's tag names (and types), filtered
//   rtac_read         current values of some tags
//   rtac_test_inputs  build Testing/"<name> (test).rtac" with inputs (asks)
//   rtac_run_test     run a .rtactest.json plan, loading its test copy
//                     first when needed; report in Testing/        (asks)

const MAX_TAGS_LISTED = 400;
const MAX_READ = 60;
/** How long rtac_run_test waits (a load can take minutes) before handing back a job id. */
const WAIT_MS = 20 * 60_000;

const INSTRUCTIONS = `
RTAC testing: the bench RTACs on the Test network can be tested from here. They are isolated test units; testing them is expected.
- Everything for testing goes in the project's Testing folder: the test copy and the report are put there for you, and you write plans there too, as Testing/<something>.rtactest.json:
  { "title": "…", "device": "3555-1", "rtac": "Testing/<name> (test).rtac", "description": "…", "within": 2,
    "tests": [{ "id": "T1", "name": "…", "requirement": "FDS §4.5",
      "steps": [ { "set": { "TEST_IN.FDR1_TRIP.stVal": true } }, { "wait": 0.5 },
                 { "expect": { "tag": "FDR1_BKR_OPEN", "equals": true, "within": 2 } },
                 { "expect": { "tag": "FDR1_IA", "min": 95, "max": 105, "holdFor": 3 } } ] }] }
  A step is exactly one of set / wait / expect (+ optional "note"). expect takes equals, notEquals, min, max (tolerance widens equals) and optional within / holdFor seconds. Structures read as their value (SPS → stVal, MV → instMag.f). Each test restores every tag it set afterwards, so tests are independent. "rtac" names the RTAC export the plan tests: a run loads it onto the RTAC first (AcRTAC import, upload, activate — minutes), and skips that when the RTAC already runs that exact version.
- Workflow: read the requirements (FDS, drawings) and the RTAC export (.rtac folder: POUs, tag lists, Tag Processor) → decide which inputs the logic reads → rtac_test_inputs to make Testing/"<name> (test).rtac" with a TEST_IN virtual tag list mapped onto them (it returns the exact tags to set) → write the plan, with "rtac" naming that test copy → rtac_run_test (it loads the copy when needed) → read the failures and the report, fix the plan or explain the logic's behaviour. If a tag cannot be written or read, check its name with rtac_tags.
- Never edit RTAC XML by hand for test inputs; rtac_test_inputs makes them from the project's own rows. Tags the logic reads from a GVL (not from a device) can simply be set directly, with no test inputs.
- Timing is over the RTAC's JSON API (about 0.2 s); give "within" some room.`;

const lines = (arr) => arr.join('\n');

function rtacTools({ tests, rtac, testNetwork, project }) {
  if (!tests || !rtac || !testNetwork) return [];

  const bench = {
    name: 'rtac_bench',
    description: 'List the bench RTACs on the Test network: identifier (use it as "device"), address, and the project each was running at the last scan.',
    parameters: { type: 'object', properties: {} },
    skipPermission: true,
    defer: 'never',
    handler: async () => {
      const devices = (await testNetwork.devices()).filter((d) => d.kind === 'rtac');
      if (!devices.length) return 'There are no RTACs in the bench device table (Test network tab).';
      const scanned = new Map((testNetwork.state().scan?.devices ?? []).map((d) => [d.id, d]));
      return lines(devices.map((d) => {
        const s = scanned.get(d.id);
        const running = s?.project ? `${s.project.name} (${s.project.state})` : s?.error ? `unreachable: ${s.error}` : 'not scanned yet';
        return `- ${d.id} at ${d.networkIp || '(no address)'} — ${running}`;
      }));
    },
  };

  const tags = {
    name: 'rtac_tags',
    description: 'List tag (symbol) names on a bench RTAC, with their types. filter is a word to find in the name, or a pattern with * (e.g. TEST_IN.*).',
    parameters: {
      type: 'object',
      properties: { device: { type: 'string', description: 'Bench RTAC, e.g. 3555-1' }, filter: { type: 'string' } },
      required: ['device'],
    },
    skipPermission: true,
    defer: 'never',
    handler: async ({ device, filter }) => {
      try {
        const { symbols, total } = await rtac.symbols(device, filter ?? '');
        if (!total) return `No tags on ${device} match ${JSON.stringify(filter ?? '*')}.`;
        const shown = symbols.slice(0, MAX_TAGS_LISTED).map((s) => `${s.name}${s.type ? ` : ${s.type}` : ''}`);
        return lines([`${total} tag(s) on ${device}${total > shown.length ? `, first ${shown.length} — narrow the filter` : ''}:`, ...shown]);
      } catch (err) {
        return `Could not list tags on ${device}: ${err.message}`;
      }
    },
  };

  const read = {
    name: 'rtac_read',
    description: `Read the current values of up to ${MAX_READ} tags on a bench RTAC.`,
    parameters: {
      type: 'object',
      properties: { device: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } },
      required: ['device', 'tags'],
    },
    skipPermission: true,
    defer: 'never',
    handler: async ({ device, tags: names }) => {
      const list = (Array.isArray(names) ? names : []).slice(0, MAX_READ);
      if (!list.length) return 'Name at least one tag.';
      try {
        const io = await rtac.tagIo(device);
        const values = await Promise.allSettled(list.map((n) => io.read(n)));
        return lines(list.map((n, i) => `${n} = ${values[i].status === 'fulfilled' ? JSON.stringify(values[i].value) : `(error: ${values[i].reason?.message})`}`));
      } catch (err) {
        return `Could not read ${device}: ${err.message}`;
      }
    },
  };

  const inputs = {
    name: 'rtac_test_inputs',
    description:
      'Make the test copy of an RTAC export: Testing/"<name> (test).rtac" (the Testing folder is made if needed), with a TEST_IN virtual tag list holding one tag per input and ' +
      'Tag Processor rows mapping TEST_IN.<name> onto the tag the logic reads (solved last, so it wins). Rebuilt from the original each time ' +
      '(a new version of the copy). Returns the exact tags a plan sets for each input.',
    parameters: {
      type: 'object',
      properties: {
        rtac: { type: 'string', description: 'The original RTAC export folder, relative to the project, e.g. Settings/Feeder_R155.rtac' },
        inputs: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Test input name: letters, digits, _' },
              type: { type: 'string', description: 'Virtual tag type: SPS (on/off), MV (analog), or another type the project already uses' },
              target: { type: 'string', description: 'The tag the logic reads, which the input overrides (a Tag Processor destination)' },
              targetType: { type: 'string', description: "The target's type when it differs from type" },
            },
            required: ['name', 'type', 'target'],
          },
        },
      },
      required: ['rtac', 'inputs'],
    },
    handler: async ({ rtac: rtacPath, inputs: list }) => {
      try {
        const made = await tests.testInputs(project, { rtac: rtacPath, inputs: list });
        return lines([
          `Made ${made.path} (${made.note}).`,
          'A plan sets these tags:',
          ...made.inputs.map((i) => `- ${i.name} (${i.type} → ${i.target}): ${i.tags.join(', ')}`),
          `Name it in the plan as "rtac": "${made.path}"; rtac_run_test loads it onto the RTAC first.`,
        ]);
      } catch (err) {
        return `Could not make the test copy: ${err.message}`;
      }
    },
  };

  const run = {
    name: 'rtac_run_test',
    description: 'Run a test plan (.rtactest.json) on a bench RTAC, first loading the RTAC export the plan names in "rtac" unless the RTAC already runs that version (a load takes minutes). Saves Testing/"<plan> report.html" (each run a new version) and returns the summary and every failure.',
    parameters: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: 'The plan file, relative to the project' },
        device: { type: 'string', description: 'Bench RTAC; defaults to the plan\'s "device"' },
      },
      required: ['plan'],
    },
    handler: async ({ plan, device }) => {
      try {
        const { job, report } = await tests.run(project, { plan, device });
        const result = await within(tests.wait(job), WAIT_MS);
        if (result === TIMEOUT) return `Still running (job ${job}); the report will be ${report}.`;
        const s = result.summary;
        return lines([
          `${s.pass} of ${s.total} passed, ${s.fail} failed, ${s.error} errors, ${s.skipped} skipped${result.aborted ? ' (stopped)' : ''}. Report: ${result.report}`,
          ...result.failed.map((f) => `- ${f.id} ${f.name}: ${f.status} — ${f.detail}`),
        ]);
      } catch (err) {
        return `The test did not run: ${err.message}`;
      }
    },
  };

  return [bench, tags, read, inputs, run];
}

const TIMEOUT = Symbol('timeout');
function within(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms, TIMEOUT); })])
    .finally(() => clearTimeout(timer));
}

/** The card title for an RTAC tool's permission request, or null. */
function describeRtacRequest(request) {
  const a = request.args ?? {};
  switch (request.toolName) {
    case 'rtac_test_inputs':
      return `Make test inputs in a copy of ${a.rtac ?? 'an RTAC export'}`;
    case 'rtac_run_test':
      return `Run ${a.plan ?? 'a test plan'}${a.device ? ` on RTAC ${a.device}` : ''}`;
    default:
      return null;
  }
}

export { rtacTools, describeRtacRequest, INSTRUCTIONS as RTAC_INSTRUCTIONS };
