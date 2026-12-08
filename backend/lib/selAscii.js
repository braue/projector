// One SEL relay's ASCII command line over Telnet, for the Test pane: log in
// at access level 1 (ACC) and run commands — ID, STA, MET, TAR, HIS, SER,
// CEV, SHO — returning each one's output without its echo or prompt.
//
// One session per relay, opened on first use and closed after a quiet
// minute (ten while above level 1 or mid-question); commands queue on it
// (relays allow few Telnet sessions). The panel's reads only ever log in to
// level 1. The Command tab (`type`) is a terminal: 2AC / BAC / PAC raise the
// level, and the relay's questions (a password, a SET line, "(Y/N)?") are
// handed back to be answered by the next line typed. A read arriving while a
// question is open drops the connection instead of answering it, so nothing
// half-entered is saved.
//
// Prompts: "=" at level 0, "=>" at 1, "=>>" at 2, "==>" for CAL. The ACC
// password prompt is "Password: ?". SEL's factory level-1 password is OTTER.

import net from 'node:net';

import { cleanInbound } from '../services/tools/selTerminal.js';

const DEFAULT_PASSWORD = 'OTTER';
const CONNECT_TIMEOUT_MS = 8000;
const COMMAND_TIMEOUT_MS = 20_000;
const IDLE_CLOSE_MS = 60_000;
const RAISED_IDLE_CLOSE_MS = 10 * 60_000;
const PROMPT = /(?:^|[\r\n])(==>|=>>|=>|=)[ \t]*$/;
const PASSWORD_PROMPT = /password:\s*\??\s*$/i;
// A question waiting for an answer: "Password: ?", "Save settings (Y,N)?",
// a SET line's "? ". Taken as one only once the relay has gone quiet.
const ASKING = /\?[ \t]*$/;
const QUIET_MS = 400;
const LEVELS = { '=': 0, '=>': 1, '=>>': 2, '==>': 2 };

class SelAsciiError extends Error {}

/** An error that leaves the session as it was (not closed). */
const keepSession = (err) => Object.assign(err, { keepSession: true });

/** The output of one command as the relay sent it: the echoed command line
 *  and the closing prompt removed, line ends normalized, blank edges trimmed. */
function commandOutput(raw, command) {
  let text = raw.replace(/\r\n?/g, '\n');
  text = text.replace(PROMPT, '');
  const lines = text.split('\n');
  // The relay echoes what was typed (possibly after a stray prompt), but
  // not a password (`command` null).
  const echo = command === null ? -1 : lines.findIndex((line) => line.replace(/^=*>*/, '').trim().toUpperCase() === command.trim().toUpperCase());
  if (echo >= 0 && echo < 3) lines.splice(0, echo + 1);
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  return lines.join('\n');
}

/** ID's "KEY=value" fields ({FID, BFID, CID, DEVID, DEVCODE, PARTNO,
 *  SERIALNO, CONFIG, ...}). Each line is "KEY=value","checksum". */
function parseId(text) {
  const out = {};
  for (const m of String(text).matchAll(/"([A-Z][A-Z0-9_]*)=([^"]*)"/g)) out[m[1]] = m[2].trim();
  return out;
}

/** A SHO report's settings, in order: [{section, key, value}]. Lines read
 *  "KEY := value", several to a line ("CTR := 120   CTRN := 120"); a line
 *  with no ":=" names the section the settings under it belong to, except
 *  the relay's two header lines (device ID / date, station / serial). */
function parseSettings(text) {
  const out = [];
  let section = '';
  for (const line of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    if (!line.includes(':=')) {
      const label = line.trim();
      if (label && label.length <= 48 && !/Date:|Time:|Serial Number/i.test(label)) section = label.replace(/:$/, '');
      continue;
    }
    // Names may start with a digit (50P1P, 51PP, 79OI1).
    for (const m of line.matchAll(/([A-Z0-9][A-Z0-9_]*)\s*:=\s*(.*?)(?=\s{2,}[A-Z0-9][A-Z0-9_]*\s*:=|\s*$)/g)) {
      out.push({ section, key: m[1], value: m[2].trim().replace(/^"(.*)"$/, '$1') });
    }
  }
  return out;
}

/** The model a FID names: "SEL-351S-6-R514-..." → "SEL-351S". */
function modelOf(fid) {
  const m = /^(SEL-[0-9A-Z]+)/i.exec(String(fid ?? ''));
  return m ? m[1].toUpperCase() : null;
}

class SelAscii {
  #socket = null;
  #buffer = '';
  #waiter = null;
  #queue = Promise.resolve();
  #idle = null;
  #level = null;
  #prompt = null;
  #asking = null;

  constructor(host, { port = 23, password = DEFAULT_PASSWORD, timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
    this.host = host;
    this.port = port;
    this.password = password || DEFAULT_PASSWORD;
    this.timeoutMs = timeoutMs;
  }

  /** The open question's kind ('password' | 'text'), or null. */
  get asking() {
    return this.#asking;
  }

  /** Run `command` at level 1 or above; resolves to its output. Queued. */
  command(command, { timeoutMs = this.timeoutMs } = {}) {
    return this.#enqueue(async () => {
      await this.#ready();
      const raw = await this.#send(`${command}\r`, PROMPT, timeoutMs);
      this.#prompted(raw);
      if (this.#level < 1) {
        throw new SelAsciiError(`${this.host}: ${command} left the relay at the "${this.#prompt}" prompt; session closed`);
      }
      return commandOutput(raw, command);
    });
  }

  /** The Command tab: send one line — a command, or with `answer` the
   *  answer to the open question — and resolve to {text, prompt, asking}.
   *  `prompt` is the relay's prompt after it ("=>", "=>>", ...); `asking` is
   *  set instead when the relay asked something back. A command typed while
   *  a question is open hangs up first, so it never goes in as the answer. */
  type(line, { answer = false, timeoutMs = this.timeoutMs } = {}) {
    return this.#enqueue(async () => {
      if (answer && !this.#asking) {
        throw keepSession(new SelAsciiError(`${this.host}: the relay is no longer asking (the session was closed); type the command again`));
      }
      const answering = answer ? this.#asking : null;
      if (!answering) await this.#ready();
      this.#asking = null;
      const raw = await this.#send(`${line}\r`, PROMPT, timeoutMs, ASKING);
      if (PROMPT.test(raw)) this.#prompted(raw);
      else this.#asking = PASSWORD_PROMPT.test(raw) ? 'password' : 'text';
      const text = commandOutput(raw, answering === 'password' ? null : line);
      return { text, prompt: this.#prompt, asking: this.#asking };
    });
  }

  close() {
    clearTimeout(this.#idle);
    this.#socket?.destroy();
    this.#socket = null;
    this.#level = null;
    this.#prompt = null;
    this.#asking = null;
    this.#buffer = '';
    if (this.#waiter) {
      const { reject } = this.#waiter;
      this.#waiter = null;
      reject(new SelAsciiError(`${this.host}: connection closed`));
    }
  }

  #enqueue(work) {
    const run = this.#queue.then(async () => {
      clearTimeout(this.#idle);
      try {
        return await work();
      } catch (err) {
        if (!err.keepSession) this.close();
        throw err;
      } finally {
        const raised = this.#asking || this.#level >= 2;
        this.#idle = setTimeout(() => this.close(), raised ? RAISED_IDLE_CLOSE_MS : IDLE_CLOSE_MS);
        this.#idle.unref?.();
      }
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  /** Note the prompt `raw` ends on. */
  #prompted(raw) {
    this.#prompt = PROMPT.exec(raw)?.[1] ?? null;
    this.#level = LEVELS[this.#prompt] ?? 0;
  }

  async #ready() {
    // A question the Command tab left open: hang up rather than answer it.
    if (this.#socket && this.#asking) this.close();
    if (this.#socket && this.#level >= 1) return;
    if (!this.#socket) {
      await this.#connect();
      this.#prompted(await this.#send('\r', PROMPT, CONNECT_TIMEOUT_MS));
      if (this.#level >= 1) return;
    }
    const asked = await this.#send('ACC\r', new RegExp(`${PASSWORD_PROMPT.source}|${PROMPT.source}`, 'i'), CONNECT_TIMEOUT_MS);
    let after = asked;
    if (PASSWORD_PROMPT.test(asked)) after = await this.#send(`${this.password}\r`, PROMPT, CONNECT_TIMEOUT_MS);
    this.#prompted(after);
    if (this.#level < 1) {
      throw new SelAsciiError(`${this.host}: the relay refused the level 1 password`
        + (this.password === DEFAULT_PASSWORD ? ' (factory default OTTER)' : ''));
    }
  }

  #connect() {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: this.host, port: this.port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new SelAsciiError(`${this.host}:${this.port}: timed out`));
      }, CONNECT_TIMEOUT_MS);
      socket.once('connect', () => {
        clearTimeout(timer);
        this.#socket = socket;
        this.#buffer = '';
        resolve();
      });
      socket.once('error', (err) => {
        clearTimeout(timer);
        if (this.#socket === socket) this.close();
        reject(new SelAsciiError(`${this.host}:${this.port}: ${err.code ?? err.message}`));
      });
      socket.on('data', (chunk) => {
        this.#buffer += cleanInbound(chunk, { telnet: this.port === 23 });
        this.#check();
      });
      socket.on('close', () => {
        if (this.#socket === socket) this.close();
      });
    });
  }

  /** Write `text`, then resolve with everything received until `until`
   *  matches the end of it — or, given `ask`, until `ask` matches and the
   *  relay has gone quiet. */
  #send(text, until, timeoutMs, ask = null) {
    return new Promise((resolve, reject) => {
      if (!this.#socket) {
        reject(new SelAsciiError(`${this.host}: not connected`));
        return;
      }
      this.#buffer = '';
      const timer = setTimeout(() => {
        clearTimeout(this.#waiter?.quiet);
        this.#waiter = null;
        reject(new SelAsciiError(`${this.host}: no answer to ${JSON.stringify(text.trim() || 'Enter')}`));
      }, timeoutMs);
      this.#waiter = {
        until,
        ask,
        quiet: null,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          clearTimeout(this.#waiter?.quiet);
          reject(err);
        },
      };
      this.#socket.write(Buffer.from(text, 'latin1'));
    });
  }

  #check() {
    const waiter = this.#waiter;
    if (!waiter) return;
    clearTimeout(waiter.quiet);
    const finish = () => {
      if (this.#waiter !== waiter) return;
      this.#waiter = null;
      const text = this.#buffer;
      this.#buffer = '';
      waiter.resolve(text);
    };
    if (waiter.until.test(this.#buffer)) finish();
    else if (waiter.ask?.test(this.#buffer)) waiter.quiet = setTimeout(finish, QUIET_MS);
  }
}

export { DEFAULT_PASSWORD, SelAscii, SelAsciiError, commandOutput, modelOf, parseId, parseSettings };
