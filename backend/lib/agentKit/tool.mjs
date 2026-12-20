// Projector's tools for a Copilot agent running OUTSIDE Projector (the Copilot
// app or CLI opened on a project's files/ folder). Projector copies this file
// into every project as files/.github/projector/tool.mjs and starts it with
// its own executable acting as Node (the tool.cmd / tool launcher beside it).
//
//   tool <name> [--arg value ...] [-]
//
// Each --arg becomes one argument; a value that reads as JSON (a number,
// true/false, [..], {..}) is taken as that, anything else as text; a repeated
// --arg becomes a list. A final "-" reads a JSON object of arguments from
// stdin (flags win over it) — the safe way to pass quotes or nested lists.
//
// The project is the folder this file sits in; the running Projector is found
// through <dataDir>/api.json, which the backend writes each time it starts.
// Everything runs in Projector's backend (POST /api/agent/tools/...), so the
// tools are the very ones Projector's own agent has.

import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url)); // <project>/files/.github/projector
const PROJECT_DIR = path.resolve(HERE, '..', '..', '..');
const PROJECT = path.basename(PROJECT_DIR);
const DATA_DIR = path.dirname(path.dirname(PROJECT_DIR)); // <dataDir>/projects/<project>

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function value(text) {
  if (/^(-?\d+(\.\d+)?|true|false|null)$/.test(text) || /^[[{]/.test(text)) {
    try {
      return JSON.parse(text);
    } catch {
      // not JSON after all: text
    }
  }
  return text;
}

function parseArgs(argv) {
  const args = {};
  let stdin = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-') {
      stdin = true;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
      const raw = eq > 0 ? arg.slice(eq + 1) : argv[i + 1] === undefined || argv[i + 1].startsWith('--') ? 'true' : argv[++i];
      const v = value(raw);
      if (!(key in args)) args[key] = v;
      else args[key] = [].concat(args[key], v);
    } else {
      fail(`Unexpected argument ${JSON.stringify(arg)}: give arguments as --name value.`);
    }
  }
  return { args, stdin };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8').replace(/^﻿/, '').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // reported below
  }
  return fail('stdin must hold one JSON object of arguments, e.g. {"query": "87R"}.');
}

function post(port, tool, args) {
  const body = Buffer.from(JSON.stringify(args));
  return new Promise((resolve, reject) => {
    // node:http, not fetch: a test run can take many minutes, past fetch's
    // header timeout. No timeout here on purpose.
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: `/api/agent/tools/${encodeURIComponent(PROJECT)}/${encodeURIComponent(tool)}`,
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          // not JSON: reported by status
        }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function main() {
  const [tool, ...rest] = process.argv.slice(2);
  if (!tool || tool === '--help' || tool === 'help') {
    fail('Usage: tool <name> [--arg value ...] [-]. The tools are listed in .github/copilot-instructions.md and the projector-* skills.');
  }
  const { args: flags, stdin } = parseArgs(rest);
  const args = stdin ? { ...(await readStdin()), ...flags } : flags;

  let port;
  try {
    port = JSON.parse(readFileSync(path.join(DATA_DIR, 'api.json'), 'utf8')).port;
  } catch {
    fail('Projector is not running (or has never run here). Ask the user to open Projector, then try again.');
  }

  let reply;
  try {
    reply = await post(port, tool, args);
  } catch {
    fail('Projector is not running. Ask the user to open Projector, then try again.');
  }
  if (reply.status === 200 && typeof reply.json?.text === 'string') {
    process.stdout.write(`${reply.json.text}\n`);
    return;
  }
  fail(reply.json?.error ?? `Projector answered ${reply.status}.`);
}

main().catch((err) => fail(err?.message ?? String(err)));
