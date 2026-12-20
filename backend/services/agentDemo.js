// DRAFT: a scripted stand-in for @microsoft/copilot-sdk, for building the
// agent pane on a machine with no Copilot sign-in. PROJECTOR_AGENT_DEMO=1
// selects it (server.js). Each prompt plays the same turn: a streamed reply,
// a read, an approval card for an edit to notes.txt (appending a line if
// allowed), and a closing message. A prompt about testing, with the RTAC
// tools present, plays the RTAC testing workflow instead (playRtac) — the
// real tools, against the simulated bench (PROJECTOR_TEST_NETWORK_DEMO=1).

import { appendFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CopilotClient {
  async start() {}
  async stop() {}
  async getAuthStatus() { return { isAuthenticated: true, login: 'demo-user', authType: 'user' }; }
  async listModels() {
    return [{ id: 'gpt-5', name: 'GPT-5' }, { id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5' }];
  }

  async createSession(options) {
    const handlers = [];
    const emit = (type, data) => handlers.forEach((fn) => fn({ type, data }));
    let aborted = false;
    let n = 0;
    const root = options.workingDirectory;
    const stream = async (messageId, text) => {
      for (const word of text.split(/(?<= )/)) {
        if (aborted) return;
        emit('assistant.message_delta', { messageId, deltaContent: word });
        await sleep(25);
      }
      emit('assistant.message', { messageId, content: text });
    };
    // Run one of the session's real tools as the SDK would: a card first
    // unless it skips permission; null when denied.
    const tools = new Map((options.tools?.definitions ?? []).map((t) => [t.name, t]));
    const call = async (turn, k, name, args) => {
      const id = `t${turn}${k}`;
      emit('tool.execution_start', { toolCallId: id, toolName: name, arguments: args });
      const def = tools.get(name);
      if (!def.skipPermission) {
        const decision = await options.permissions.onRequest(
          { kind: 'custom-tool', toolName: name, args, toolDescription: def.description },
          { requestId: `req${id}`, hostAutoApprovalAllowed: true },
        );
        if (!(decision.result ?? decision).kind?.startsWith('approve')) {
          emit('tool.execution_complete', { toolCallId: id, success: false });
          return null;
        }
      }
      const out = await def.handler(args);
      emit('tool.execution_complete', { toolCallId: id, success: true });
      return out;
    };
    const playRtac = async (turn) => {
      const rtac = 'Settings/NSD_2C_Switchgear.rtac';
      const plan = 'Testing/2B feeder.rtactest.json';
      await stream(`m${turn}a`, `I'll test the 2B feeder logic in \`${rtac}\` against the FDS. First the bench and the project.`);
      emit('tool.execution_start', { toolCallId: `t${turn}v`, toolName: 'view', arguments: { path: 'Settings/FDS.txt' } });
      await sleep(300);
      emit('tool.execution_complete', { toolCallId: `t${turn}v`, success: true });
      await call(turn, 'a', 'rtac_bench', {});
      await stream(`m${turn}b`, 'The breaker status and phase A current come from the SEL-751 over IEC 61850, so the test copy needs two inputs mapped onto them.');
      const made = await call(turn, 'b', 'rtac_test_inputs', {
        rtac,
        inputs: [
          { name: 'BKR_2B_52A', type: 'SPS', target: 'HMI_Binaries.SEL_751_2C_2B_52A' },
          { name: 'IA_2B', type: 'MV', target: 'HMI_Analogs.SEL_751_2C_2B_IA' },
        ],
      });
      if (!made || aborted) return stream(`m${turn}z`, 'Understood — I stopped there.');
      const text = `${JSON.stringify({
        title: '2B feeder — status, metering and overcurrent alarm',
        device: '3555-1',
        rtac: 'Testing/NSD_2C_Switchgear (test).rtac',
        description: 'From FDS §4.2–4.6. Inputs are the TEST_IN tags of the (test) copy.',
        tests: [
          { id: 'T1', name: 'Breaker status reaches the HMI', requirement: 'FDS §4.2', steps: [
            { set: { 'TEST_IN.BKR_2B_52A.stVal': true }, note: 'Breaker closed' },
            { expect: { tag: 'HMI_Binaries.SEL_751_2C_2B_52A.stVal', equals: true, within: 2 } },
            { set: { 'TEST_IN.BKR_2B_52A.stVal': false }, note: 'Breaker open' },
            { expect: { tag: 'HMI_Binaries.SEL_751_2C_2B_52A.stVal', equals: false, within: 2 } },
          ] },
          { id: 'T2', name: 'Phase A current reaches the HMI', requirement: 'FDS §4.3', steps: [
            { set: { 'TEST_IN.IA_2B.instMag.f': 1200 } },
            { expect: { tag: 'HMI_Analogs.SEL_751_2C_2B_IA.instMag.f', min: 1190, max: 1210, holdFor: 1 } },
          ] },
          { id: 'T3', name: 'Overcurrent alarm above 2000 A', requirement: 'FDS §4.6', steps: [
            { set: { 'TEST_IN.IA_2B.instMag.f': 2500 } },
            { expect: { tag: 'Logic.OC_ALARM_2B', equals: true, within: 2 } },
          ] },
        ],
      }, null, 2)}\n`;
      emit('tool.execution_start', { toolCallId: `t${turn}e`, toolName: 'create', arguments: { path: plan } });
      const decision = await options.permissions.onRequest({
        kind: 'write', fileName: path.join(root, plan), intention: 'Write the test plan',
        diff: `--- /dev/null\n+++ b/${plan}\n${text.split('\n').map((l) => `+${l}`).join('\n')}`,
        canOfferSessionApproval: true,
      }, { requestId: `req${turn}e`, hostAutoApprovalAllowed: true });
      const ok = (decision.result ?? decision).kind?.startsWith('approve');
      if (ok) {
        await mkdir(path.join(root, 'Testing'), { recursive: true });
        await writeFile(path.join(root, plan), text);
      }
      emit('tool.execution_complete', { toolCallId: `t${turn}e`, success: ok });
      if (!ok || aborted) return stream(`m${turn}z`, 'Understood — I stopped there.');
      const ran = await call(turn, 'f', 'rtac_run_test', { plan, device: '3555-1' });
      if (!ran || aborted) return stream(`m${turn}z`, 'Understood — I stopped there.');
      const [summary, ...failures] = ran.split('\n');
      await stream(`m${turn}g`, `${summary.replace(/ Report: .*/, '')}\n\n${failures.join('\n')}\n\n` +
        '**T3 looks like a logic problem, not a test problem.** FDS §4.6 asks for the overcurrent alarm above 2000 A, ' +
        'but the alarm stayed off at 2500 A, so the logic\'s pickup is set higher. I can find the comparison in the POUs and propose a fix.\n\n' +
        'Report: `Testing/2B feeder report.html`');
    };
    const play = async (prompt) => {
      aborted = false;
      const turn = ++n;
      if (/\btest/i.test(prompt) && tools.has('rtac_run_test')) {
        await playRtac(turn);
        emit('session.title_changed', { title: prompt.split('\n')[0].slice(0, 60) });
        return;
      }
      await stream(`m${turn}a`, `Looking at the project for: **${prompt.split('\n')[0]}**. I'll check what's here first.`);
      const names = (await readdir(root)).filter((f) => !f.startsWith('.'));
      emit('tool.execution_start', { toolCallId: `t${turn}a`, toolName: 'glob', arguments: { pattern: '**/*' } });
      await sleep(400);
      emit('tool.execution_complete', { toolCallId: `t${turn}a`, success: true });
      emit('tool.execution_start', { toolCallId: `t${turn}b`, toolName: 'view', arguments: { path: 'notes.txt' } });
      await sleep(300);
      emit('tool.execution_complete', { toolCallId: `t${turn}b`, success: true });
      emit('tool.execution_start', { toolCallId: `t${turn}c`, toolName: 'edit', arguments: { path: 'notes.txt' } });
      const decision = await options.permissions.onRequest({
        kind: 'write',
        fileName: path.join(root, 'notes.txt'),
        diff: '--- a/notes.txt\n+++ b/notes.txt\n@@ -4,0 +5 @@\n+[ ] Review relay settings with Copilot',
        intention: 'Add a punch-list item',
        canOfferSessionApproval: true,
      }, { requestId: `req${turn}`, hostAutoApprovalAllowed: true });
      const allowed = (decision.result ?? decision).kind?.startsWith('approve');
      if (allowed) await appendFile(path.join(root, 'notes.txt'), '\n[ ] Review relay settings with Copilot');
      emit('tool.execution_complete', { toolCallId: `t${turn}c`, success: allowed });
      if (aborted) return;
      await stream(`m${turn}b`, allowed
        ? `Done. The project has ${names.length} top-level entries:\n\n${names.map((f) => `- \`${f}\``).join('\n')}\n\nI added a punch-list item to \`notes.txt\`.`
        : 'Understood — I left `notes.txt` unchanged.');
      emit('session.title_changed', { title: prompt.split('\n')[0].slice(0, 60) });
    };
    return {
      on: (fn) => { handlers.push(fn); return () => {}; },
      async send({ prompt }) {
        setImmediate(async () => {
          try { await play(prompt); } catch (err) { emit('session.error', { message: err.message }); }
          emit('session.idle', {});
        });
        return `m${n + 1}`;
      },
      async abort() { aborted = true; },
      async disconnect() {},
      async setModel() {},
    };
  }
}

const RuntimeConnection = { forSpawnedStdio: () => ({ kind: 'spawned-stdio' }) };

export const demoAgentSdk = { CopilotClient, RuntimeConnection };
