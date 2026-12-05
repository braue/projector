// One SEL relay's ASCII command line over Telnet, for the Test pane: log in
// at access level 1 (ACC) and run read-only commands — ID, STA, MET, TAR,
// HIS, SER, CEV — returning each one's output without its echo or prompt.
//
// One session per relay, opened on first use and closed after a quiet
// minute; commands queue on it (relays allow few Telnet sessions). The
// session never goes above level 1, so nothing sent from here can change
// settings or operate anything that needs level 2 / B.
//
// Prompts: "=" at level 0, "=>" at 1, "=>>" at 2, "==>" for CAL. The ACC
// password prompt is "Password: ?". SEL's factory level-1 password is OTTER.

import net from 'node:net';

import { cleanInbound } from '../services/tools/selTerminal.js';

const DEFAULT_PASSWORD = 'OTTER';
const CONNECT_TIMEOUT_MS = 8000;
const COMMAND_TIMEOUT_MS = 20_000;
const IDLE_CLOSE_MS = 60_000;
const PROMPT = /(?:^|[\r\n])(==>|=>>|=>|=)[ \t]*$/;
const PASSWORD_PROMPT = /password:\s*\??\s*$/i;

class SelAsciiError extends Error {}

/** The output of one command as the relay sent it: the echoed command line
 *  and the closing prompt removed, line ends normalized, blank edges trimmed. */
function commandOutput(raw, command) {
  let text = raw.replace(/\r\n?/g, '\n');
  text = text.replace(PROMPT, '');
  const lines = text.split('\n');
  // The relay echoes what was typed (possibly after a stray prompt).
  const echo = lines.findIndex((line) => line.replace(/^=*>*/, '').trim().toUpperCase() === command.trim().toUpperCase());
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

  constructor(host, { port = 23, password = DEFAULT_PASSWORD, timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
    this.host = host;
    this.port = port;
    this.password = password || DEFAULT_PASSWORD;
    this.timeoutMs = timeoutMs;
  }

  /** Run `command` at level 1; resolves to its output. Queued. */
  command(command, { timeoutMs = this.timeoutMs } = {}) {
    const run = this.#queue.then(async () => {
      clearTimeout(this.#idle);
      try {
        await this.#ready();
        const raw = await this.#send(`${command}\r`, PROMPT, timeoutMs);
        // Anything but the level 1 prompt after it means the command changed
        // the level: drop the session rather than run on above level 1.
        const level = PROMPT.exec(raw)?.[1];
        if (level !== '=>') {
          throw new SelAsciiError(`${this.host}: ${command} left the relay at the "${level}" prompt; session closed`);
        }
        return commandOutput(raw, command);
      } catch (err) {
        this.close();
        throw err;
      } finally {
        this.#idle = setTimeout(() => this.close(), IDLE_CLOSE_MS);
        this.#idle.unref?.();
      }
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  close() {
    clearTimeout(this.#idle);
    this.#socket?.destroy();
    this.#socket = null;
    this.#level = null;
    this.#buffer = '';
    if (this.#waiter) {
      const { reject } = this.#waiter;
      this.#waiter = null;
      reject(new SelAsciiError(`${this.host}: connection closed`));
    }
  }

  async #ready() {
    if (this.#socket && this.#level >= 1) return;
    await this.#connect();
    const prompt = await this.#send('\r', PROMPT, CONNECT_TIMEOUT_MS);
    if (/=>/.test(PROMPT.exec(prompt)?.[1] ?? '')) {
      this.#level = 1;
      return;
    }
    const asked = await this.#send('ACC\r', new RegExp(`${PASSWORD_PROMPT.source}|${PROMPT.source}`, 'i'), CONNECT_TIMEOUT_MS);
    let after = asked;
    if (PASSWORD_PROMPT.test(asked)) after = await this.#send(`${this.password}\r`, PROMPT, CONNECT_TIMEOUT_MS);
    const level = PROMPT.exec(after)?.[1] ?? '';
    if (!level.includes('>')) {
      throw new SelAsciiError(`${this.host}: the relay refused the level 1 password`
        + (this.password === DEFAULT_PASSWORD ? ' (factory default OTTER)' : ''));
    }
    this.#level = 1;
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
   *  matches the end of it. */
  #send(text, until, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.#socket) {
        reject(new SelAsciiError(`${this.host}: not connected`));
        return;
      }
      this.#buffer = '';
      const timer = setTimeout(() => {
        this.#waiter = null;
        reject(new SelAsciiError(`${this.host}: no answer to ${JSON.stringify(text.trim() || 'Enter')}`));
      }, timeoutMs);
      this.#waiter = {
        until,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this.#socket.write(Buffer.from(text, 'latin1'));
    });
  }

  #check() {
    const waiter = this.#waiter;
    if (!waiter || !waiter.until.test(this.#buffer)) return;
    this.#waiter = null;
    const text = this.#buffer;
    this.#buffer = '';
    waiter.resolve(text);
  }
}

export { DEFAULT_PASSWORD, SelAscii, SelAsciiError, commandOutput, modelOf, parseId, parseSettings };
