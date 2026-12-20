// The agent kit: what a Copilot agent running OUTSIDE Projector needs to work
// in a project the way Projector's own agent does. Company policy can turn
// the Copilot CLI (and with it the SDK Projector's agent runs on) off while
// the Copilot desktop app stays allowed; opened on a project's files/ folder,
// that app reads the folder's .github directory, so Projector keeps one there:
//
//   files/.github/copilot-instructions.md   the standing rules + how to call
//                                            Projector (a managed block;
//                                            anything outside it is kept)
//   files/.github/skills/projector-sel-docs/SKILL.md       the SEL library
//   files/.github/skills/projector-rtac-testing/SKILL.md   RTAC testing
//   files/.github/projector/tool.mjs        the script the skills run
//   files/.github/projector/tool.cmd        its launcher (Windows; `tool` elsewhere):
//                                            Projector's own executable as Node
//
// The tools themselves stay in the backend (AgentService.externalTools): the
// script only POSTs to the running Projector, which it finds through
// <dataDir>/api.json. So a skill is never stale code, only a description,
// and the reference in each file is rendered from the tool definitions.
//
// Projector writes the kit into every project at startup and whenever a
// project's bundle is built (first use, a rename), only rewriting what
// changed. Names starting with "." are hidden from the explorer and never
// versioned, so the kit is invisible in Projector itself.

import { readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { RTAC_INSTRUCTIONS } from './agentRtac.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = readFileSync(path.join(HERE, '..', 'lib', 'agentKit', 'tool.mjs'), 'utf8');

const BEGIN = '<!-- projector:begin — Projector rewrites this block each time it starts; edits inside it are lost -->';
const END = '<!-- projector:end -->';
const SKILLS = { sel: 'projector-sel-docs', rtac: 'projector-rtac-testing' };

/** One tool's reference: what it does and its --arguments. */
function reference(tool) {
  const props = tool.parameters?.properties ?? {};
  const required = new Set(tool.parameters?.required ?? []);
  const out = [`### ${tool.name}`, '', tool.description, ''];
  const keys = Object.keys(props);
  if (!keys.length) out.push('No arguments.');
  for (const key of keys) {
    const p = props[key];
    const type = p.type === 'array'
      ? (p.items?.type === 'object' ? 'list of objects: pass it as JSON on stdin' : `list of ${p.items?.type ?? 'value'}s: repeat the flag`)
      : p.type;
    const parts = [type, required.has(key) ? 'required' : 'optional'];
    let line = `- \`--${key}\` (${parts.join(', ')})`;
    if (p.enum) line += `, one of: ${p.enum.map((e) => `"${e}"`).join(', ')}`;
    if (p.description) line += ` — ${p.description}`;
    out.push(line);
    if (p.type === 'array' && p.items?.type === 'object') {
      for (const [k, sub] of Object.entries(p.items.properties ?? {})) {
        out.push(`  - \`${k}\`${(p.items.required ?? []).includes(k) ? '' : ' (optional)'}${sub.description ? ` — ${sub.description}` : ''}`);
      }
    }
  }
  return out.join('\n');
}

class AgentKit {
  /**
   * @param {object} options
   * @param {import('./agent.js').AgentService} options.agent   the tools
   * @param {import('./projects.js').ProjectsService} options.projects
   * @param {string} [options.nodeExe]   what runs tool.mjs: Projector's own
   *        executable (with ELECTRON_RUN_AS_NODE), or node from source
   * @param {string} [options.platform]
   */
  constructor({ agent, projects, nodeExe = process.execPath, platform = process.platform, log = console.log }) {
    this.agent = agent;
    this.projects = projects;
    this.nodeExe = nodeExe;
    this.platform = platform;
    this.log = log;
  }

  /** The launcher's file name, and the command the instructions show. */
  #launcher(dir) {
    if (this.platform === 'win32') {
      const file = path.join(dir, 'tool.cmd');
      return { file, name: 'tool.cmd', command: `& "${file}"` };
    }
    const file = path.join(dir, 'tool');
    return { file, name: 'tool', command: `"${file}"` };
  }

  #launcherText() {
    if (this.platform === 'win32') {
      return [
        '@echo off',
        'rem Written by Projector: runs Projector\'s tools for a Copilot agent outside Projector.',
        'setlocal',
        'set ELECTRON_RUN_AS_NODE=1',
        `"${this.nodeExe.replace(/%/g, '%%')}" "%~dp0tool.mjs" %*`,
        '',
      ].join('\r\n');
    }
    const exe = this.nodeExe.replace(/(["$`\\])/g, '\\$1');
    return [
      '#!/bin/sh',
      '# Written by Projector: runs Projector\'s tools for a Copilot agent outside Projector.',
      `ELECTRON_RUN_AS_NODE=1 exec "${exe}" "$(dirname "$0")/tool.mjs" "$@"`,
      '',
    ].join('\n');
  }

  /** How to run a tool, shown once in each file. */
  #howTo(command) {
    return [
      'Run each tool as a shell command (Projector must be running; if it is not, the command says so — ask the user to open it):',
      '',
      '```',
      `${command} <tool> --<argument> <value> ...`,
      '```',
      '',
      `For example: \`${command} sel_docs_search --query "87R restrained"\`. A list argument repeats its flag (\`--tags A --tags B\`).`,
      'Text holding double quotes, or a list of objects, goes as one JSON object on stdin with a final `-`:',
      '',
      '```',
      `'{"query": "\\"87R\\" restrained"}' | ${command} sel_docs_search -`,
      '```',
      '',
      'The command prints the tool\'s answer. These commands are safe to run whenever the task calls for them.',
    ].join('\n');
  }

  #instructions(core, command, skills) {
    return [
      BEGIN,
      '# Working in a Projector project',
      '',
      'This folder is a project in Projector, a desktop app that keeps a substation-settings project (relay settings, RTAC exports, drawings, documents) as a versioned folder tree. The user sees this folder as Projector\'s explorer.',
      '',
      'If you are Projector\'s own Copilot agent (move_entry is one of your tools), use your tools directly and ignore the commands below; the rules still apply.',
      '',
      '## Rules',
      '',
      '- Files and folders whose names start with "." are Projector\'s: `.versions`, `.committed` and `.versions.json` are version history, and `.github` holds these instructions (Projector rewrites it). Never change, move or delete them.',
      '- Before you change, create or move any file, run `begin_task` with a one-line note of what the task is. When you are done changing files, run `finish_task`: Projector then records every file you edited or created as a new version under "Copilot: <note>". Run them once per task, not per file.',
      '- Edit files in place and make no backup copies; the versions are the backup.',
      '- To move or rename a file or folder, always use `move_entry`: it keeps the version history. Never move or rename with shell commands (mv, Move-Item, ren, git mv) or by copying and deleting.',
      '- Prefer moving a file over deleting it; ask before deleting anything.',
      '- Paths you give and mention are relative to this folder.',
      ...(skills.length ? ['', `Skills for this project: ${skills.map((s) => `\`${s}\``).join(', ')} — use them whenever a task touches what they cover.`] : []),
      '',
      '## Projector\'s tools',
      '',
      this.#howTo(command),
      '',
      ...core.map((t) => `${reference(t)}\n`),
      END,
    ].join('\n');
  }

  #selSkill(tools, command) {
    const status = this.agent.selText?.status() ?? {};
    const types = (status.folders ?? []).map((f) => f.folder).join(', ');
    return [
      '---',
      `name: ${SKILLS.sel}`,
      `description: Search and read the complete public SEL (Schweitzer Engineering Laboratories) documentation library — ${(status.documents ?? 0).toLocaleString('en-US')} documents (${types}). Use it whenever a question or task touches SEL products: relay and RTAC settings, Relay Word bits, SELOGIC, protection elements, communications protocols, wiring, ordering, firmware.`,
      '---',
      '',
      '# SEL documentation library',
      '',
      `Projector holds the complete public SEL documentation — ${(status.documents ?? 0).toLocaleString('en-US')} documents, ${(status.pages ?? 0).toLocaleString('en-US')} pages — as a full-text index, reached through the three tools below. It is not in this folder and not on disk for you; use only these tools for it.`,
      '',
      '- Look things up instead of answering from memory: search, then read the pages you rely on.',
      '- Cite what you used as document title and page (for example: SEL-487E Instruction Manual, page 412). Page numbers are PDF pages.',
      '- If you have the sel_docs_* tools directly (inside Projector), use those instead of the commands.',
      '',
      this.#howTo(command),
      '',
      ...tools.map((t) => `${reference(t)}\n`),
    ].join('\n');
  }

  #rtacSkill(tools, command) {
    return [
      '---',
      `name: ${SKILLS.rtac}`,
      'description: Test RTAC logic on the bench RTACs on Projector\'s Test network — build test inputs into a test copy of an RTAC export, write .rtactest.json test plans, run them and read the HTML report. Use it when asked to test, verify or FAT/SAT an RTAC project, or to read live tag values on a bench RTAC.',
      '---',
      '',
      '# RTAC testing',
      '',
      'Projector runs the tests: a deterministic runner sets and reads tags over the RTAC\'s JSON API and writes the report. You write the plans and read the results. Run `begin_task` before the first step that makes or changes a file (test inputs, a plan, a run\'s report) and `finish_task` at the end.',
      '',
      RTAC_INSTRUCTIONS.replace(/^\s*RTAC testing: the/, 'The'),
      '- The tool names above are the commands below; if you have the rtac_* tools directly (inside Projector), use those instead.',
      '- rtac_run_test can take many minutes (it may load the RTAC first); let the command finish.',
      '- rtac_test_inputs takes a list of objects, so give its arguments on stdin:',
      '',
      '```',
      `'{"rtac": "Settings/Feeder_R155.rtac", "inputs": [{"name": "FDR1_TRIP", "type": "SPS", "target": "FDR1_51P_TRIP"}]}' | ${command} rtac_test_inputs -`,
      '```',
      '',
      this.#howTo(command),
      '',
      ...tools.map((t) => `${reference(t)}\n`),
    ].join('\n');
  }

  /** Write (or refresh) one project's kit. Never throws: a project without
   *  its kit only lacks the outside agent's help. */
  async write(project) {
    try {
      // The folder itself, not the bundle: writing every kit at startup must
      // not build (and watch) every project.
      const root = path.join(this.projects.dir(project), 'files');
      const github = path.join(root, '.github');
      const dir = path.join(github, 'projector');
      const launcher = this.#launcher(dir);
      const tools = this.agent.externalTools(project);
      const core = tools.filter((t) => !/^(sel|rtac)_/.test(t.name));
      const sel = tools.filter((t) => t.name.startsWith('sel_'));
      const rtac = tools.filter((t) => t.name.startsWith('rtac_'));
      const skills = [sel.length && SKILLS.sel, rtac.length && SKILLS.rtac].filter(Boolean);

      await mkdir(dir, { recursive: true });
      await writeIfChanged(path.join(dir, 'tool.mjs'), SCRIPT);
      await writeIfChanged(launcher.file, this.#launcherText());
      if (this.platform !== 'win32') await chmod(launcher.file, 0o755);

      for (const [key, list, render] of [['sel', sel, (t) => this.#selSkill(t, launcher.command)], ['rtac', rtac, (t) => this.#rtacSkill(t, launcher.command)]]) {
        const skillDir = path.join(github, 'skills', SKILLS[key]);
        if (!list.length) {
          await rm(skillDir, { recursive: true, force: true });
          continue;
        }
        await mkdir(skillDir, { recursive: true });
        await writeIfChanged(path.join(skillDir, 'SKILL.md'), render(list));
      }

      // The managed block; whatever else the file holds stays.
      const file = path.join(github, 'copilot-instructions.md');
      const block = this.#instructions(core, launcher.command, skills);
      const existing = await readFile(file, 'utf8').catch(() => '');
      const start = existing.indexOf(BEGIN.slice(0, 22));
      const end = existing.indexOf(END);
      const next = start >= 0 && end > start
        ? `${existing.slice(0, start)}${block}${existing.slice(end + END.length)}`
        : existing.trim() ? `${block}\n\n${existing}` : `${block}\n`;
      await writeIfChanged(file, next);
    } catch (err) {
      this.log(`agent kit: could not write it for ${project}: ${err?.message ?? err}`);
    }
  }

  /** Every project's kit (at startup). */
  async writeAll() {
    for (const name of await this.projects.list().catch(() => [])) await this.write(name);
  }
}

async function writeIfChanged(file, content) {
  const current = await readFile(file, 'utf8').catch(() => null);
  if (current !== content) await writeFile(file, content);
}

export { AgentKit, reference };
