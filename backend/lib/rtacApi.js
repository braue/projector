// An RTAC's JSON API (/api/v1/...), on node:https alone. The Test pane's RTAC
// window reads and drives a bench RTAC through it: identity and status,
// connections, logic engine tags (listed, read live, written), project files
// (upload, activate, reload, delete, the running one downloaded), network
// interfaces and firmware upgrades.
//
// Written from the API's own reference pages (the RTAC_API PDFs, printed from
// an SEL-3555 on 2026-12-04). Not yet run against hardware, so two things are
// guessed and both fall back:
//
//   Auth   GET /api/v1/auth/token is documented as giving a bearer token, but
//          not how that request itself authenticates. Basic auth is tried
//          first; when the RTAC refuses it, the web interface's own login
//          (auth.sel, as py/sel_web.py does it) is used and its cookie carries
//          the API calls, which is how the Project Management page talks to it.
//   SSE    A symbol group read with Accept: text/event-stream streams values.
//          Each event's data is parsed as JSON; an array of {Name, Value} or an
//          object of name → value are both taken.
//
// Devices ship self-signed certificates: TLS is not verified (bench network).

import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';

const TIMEOUT_MS = 20_000;
const UPLOAD_TIMEOUT_MS = 30 * 60_000;
const TOKEN_MARGIN_MS = 30_000;

/** A login value in the form body: only what would split or garble the
 *  body (& = + %) is escaped, so a password the RTAC took before still
 *  goes as it did. */
const formValue = (v) => String(v).replace(/[%&+=]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

class RtacApiError extends Error {
  constructor(message, status = null) {
    super(message);
    this.status = status;
  }
}

/** An error reply as one line: the API's {title, detail} problem body, or
 *  the start of whatever else came back. */
function problem(status, text) {
  try {
    const body = JSON.parse(text);
    const parts = [body?.title, body?.detail].filter((p) => typeof p === 'string' && p.trim());
    if (parts.length) return `HTTP ${status}: ${parts.join(' — ')}`;
  } catch {
    // not JSON
  }
  const plain = String(text ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return `HTTP ${status}${plain ? `: ${plain.slice(0, 200)}` : ''}`;
}

/** Feed text/event-stream chunks; calls onEvent({event, data}) per event. */
function sseParser(onEvent) {
  let buffer = '';
  let data = [];
  let event = 'message';
  return (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.search(/\r?\n/)) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + (buffer[at] === '\r' ? 2 : 1));
      if (line === '') {
        if (data.length) onEvent({ event, data: data.join('\n') });
        data = [];
        event = 'message';
      } else if (line.startsWith(':')) {
        // comment / heartbeat
      } else {
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'data') data.push(value);
        else if (field === 'event') event = value;
      }
    }
  };
}

/** Symbol values out of one group read (or one event): [{name, value}]. */
function symbolValues(body) {
  if (Array.isArray(body)) {
    return body.filter((s) => s && typeof s.Name === 'string').map((s) => ({ name: s.Name, value: s.Value ?? null }));
  }
  if (body && typeof body === 'object') {
    if (Array.isArray(body.Symbols)) return symbolValues(body.Symbols);
    return Object.entries(body).map(([name, value]) => ({ name, value }));
  }
  return [];
}

/** Head and tail of a multipart/form-data body around one streamed file. */
function multipartFrame(fields, fileField, fileName) {
  const boundary = `----ProjectorFormBoundary${randomUUID().replaceAll('-', '')}`;
  let head = '';
  for (const [name, value] of fields) {
    head += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  }
  head += `--${boundary}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${fileName}"\r\n`
    + 'Content-Type: application/octet-stream\r\n\r\n';
  return {
    head: Buffer.from(head),
    tail: Buffer.from(`\r\n--${boundary}--\r\n`),
    type: `multipart/form-data; boundary=${boundary}`,
  };
}

const enc = (segment) => encodeURIComponent(segment);
/** A project file path in a URL: its slashes stay (directories). */
const encPath = (file) => String(file).replace(/^\/+/, '').split('/').map(enc).join('/');

class RtacApi {
  #auth = null; // { header } | { cookie }, with expiresAt for a token
  #authing = null;
  #agent;

  constructor(host, { username = 'SEL', password = 'SEL', port = 443 } = {}) {
    this.host = host;
    this.port = port;
    this.username = username;
    this.password = password;
    this.#agent = new https.Agent({ rejectUnauthorized: false, keepAlive: true, maxSockets: 6 });
  }

  // --- transport ---------------------------------------------------------------

  /** One raw request. Resolves to the response (unread) — callers consume
   *  it. `body` is a string/Buffer, or a function (req) => Promise that
   *  writes and ends the request itself (streamed uploads). */
  #raw(method, path, { headers = {}, body, timeoutMs = TIMEOUT_MS, signal } = {}) {
    return new Promise((resolve, reject) => {
      const req = https.request({
        host: this.host,
        port: this.port,
        method,
        path,
        agent: this.#agent,
        headers: { Origin: `https://${this.host}`, ...headers },
        signal,
      }, resolve);
      req.setTimeout(timeoutMs, () => req.destroy(new RtacApiError(`${this.host}${path.split('?')[0]}: timed out`)));
      req.on('error', (err) => reject(err instanceof RtacApiError || err.name === 'AbortError'
        ? err : new RtacApiError(`${this.host}${path.split('?')[0]}: ${err.code ?? err.message}`)));
      if (typeof body === 'function') body(req).catch((err) => req.destroy(err));
      else req.end(body);
    });
  }

  static async #text(res) {
    res.setEncoding('utf8');
    let text = '';
    for await (const chunk of res) text += chunk;
    return text;
  }

  async #authorize() {
    if (this.#auth && (!this.#auth.expiresAt || this.#auth.expiresAt > Date.now())) return this.#auth;
    this.#authing ??= this.#login().finally(() => {
      this.#authing = null;
    });
    this.#auth = await this.#authing;
    return this.#auth;
  }

  async #login() {
    const basic = `Basic ${Buffer.from(`${this.username}:${this.password}`).toString('base64')}`;
    let tokenError;
    try {
      const res = await this.#raw('GET', '/api/v1/auth/token', { headers: { Authorization: basic, Accept: 'application/json' } });
      const text = await RtacApi.#text(res);
      if (res.statusCode === 200) {
        const body = JSON.parse(text);
        if (body?.AccessToken) {
          const seconds = Number(body.ExpiresIn);
          return {
            header: `${body.TokenType || 'Bearer'} ${body.AccessToken}`,
            expiresAt: seconds > 0 ? Date.now() + seconds * 1000 - TOKEN_MARGIN_MS : null,
          };
        }
      }
      tokenError = problem(res.statusCode, text);
    } catch (err) {
      if (err instanceof RtacApiError && /timed out|ECONN|EHOST|ENET/.test(err.message)) throw err;
      tokenError = err.message;
    }
    try {
      return await this.#webLogin();
    } catch (err) {
      // 401 only when the RTAC answered the login and said no; a web server
      // that isn't up yet (no form, a refused or broken connection) has no
      // status, so a reboot does not take it for being back.
      const refused = /^rejected/.test(err.message);
      throw new RtacApiError(`${this.host}: API login failed (token: ${tokenError}; web login: ${err.message})`, refused ? 401 : undefined);
    }
  }

  /** The web interface's login (see py/sel_web.py): its cookies carry the
   *  API calls the way the browser's Project Management page makes them. */
  async #webLogin() {
    const cookies = new Map();
    const keep = (res) => {
      for (const line of res.headers['set-cookie'] ?? []) {
        const [pair] = line.split(';');
        const eq = pair.indexOf('=');
        if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    };
    const cookie = () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const page = await this.#raw('GET', '/');
    keep(page);
    const html = await RtacApi.#text(page);
    const token = /id="temp_auth_token"[^>]*\bvalue="([^"]*)"/i.exec(html)?.[1];
    if (token === undefined) throw new RtacApiError('no login form');
    const res = await this.#raw('POST', `/auth.sel?asfdasfowefsj=${Date.now()}`, {
      headers: { 'Content-Type': 'text/plain;charset=UTF-8', Cookie: cookie(), Referer: `https://${this.host}/` },
      body: `session_username=${formValue(this.username)}&password=${formValue(this.password)}&auto_login=false&temp_auth_token=${token}`,
    });
    keep(res);
    const reply = (await RtacApi.#text(res)).trim();
    if (!/^[0-9a-f-]{36}$/i.test(reply)) throw new RtacApiError(`rejected (${reply.slice(0, 60)})`);
    if (!cookies.size) throw new RtacApiError('the login set no cookie');
    return { cookie: cookie(), expiresAt: Date.now() + 10 * 60_000 };
  }

  /** An authorized API request; one re-login on a 401. Resolves to the
   *  response for 2xx, throws RtacApiError otherwise. */
  async #call(method, path, options = {}, retried = false) {
    const auth = await this.#authorize();
    const headers = { ...options.headers };
    if (auth.header) headers.Authorization = auth.header;
    if (auth.cookie) headers.Cookie = auth.cookie;
    const res = await this.#raw(method, `/api/v1/${path}`, { ...options, headers });
    if (res.statusCode >= 200 && res.statusCode < 300) return res;
    const text = await RtacApi.#text(res);
    if (res.statusCode === 401 && !retried && !options.noRetry) {
      this.#auth = null;
      return this.#call(method, path, options, true);
    }
    throw new RtacApiError(`${path.split('?')[0]}: ${problem(res.statusCode, text)}`, res.statusCode);
  }

  async json(method, path, body, options = {}) {
    const res = await this.#call(method, path, {
      ...options,
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...options.headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await RtacApi.#text(res);
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  /** Send one file as multipart/form-data, streamed from disk. */
  async #sendFile(path, filePath, fields, fileField, fileName, onProgress, signal) {
    const { size } = await stat(filePath);
    const frame = multipartFrame(fields, fileField, fileName);
    let sent = 0;
    const res = await this.#call('POST', path, {
      timeoutMs: UPLOAD_TIMEOUT_MS,
      signal,
      noRetry: true,
      headers: {
        Accept: 'application/json',
        'Content-Type': frame.type,
        'Content-Length': frame.head.length + size + frame.tail.length,
      },
      body: async (req) => {
        req.write(frame.head);
        const file = createReadStream(filePath);
        file.on('data', (chunk) => {
          sent += chunk.length;
          onProgress?.(sent / size);
        });
        await pipeline(file, req, { end: false });
        req.end(frame.tail);
      },
    });
    const text = await RtacApi.#text(res);
    try {
      return JSON.parse(text);
    } catch {
      return text || null;
    }
  }

  close() {
    this.#agent.destroy();
  }

  // --- reads ---------------------------------------------------------------------

  id() { return this.json('GET', 'id'); }
  status() { return this.json('GET', 'status'); }
  fingerprint() { return this.json('GET', 'fingerprint'); }
  systemSettings() { return this.json('GET', 'projects/active/system-settings'); }
  connections() { return this.json('GET', 'projects/active/connections'); }
  network() { return this.json('GET', 'network'); }
  ports() { return this.json('GET', 'ports'); }

  // --- logic engine --------------------------------------------------------------

  /** [{Name, Type, Task}], filtered by name (`*` wildcards). */
  symbols(filter) {
    const query = new URLSearchParams({ sort: 'asc' });
    if (filter) query.set('filter', filter);
    return this.json('GET', `logic-engine/symbols?${query}`);
  }

  readSymbol(name) {
    return this.json('GET', `logic-engine/symbols/${enc(name)}`);
  }

  writeSymbol(name, value) {
    return this.json('PUT', `logic-engine/symbols/${enc(name)}`, value);
  }

  /** Make a symbol group of `names`; resolves to its id. */
  async createGroup(names) {
    const id = `projector_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const reply = await this.json('POST', 'logic-engine/symbol-groups', { Symbols: { Include: names }, Id: id });
    return reply?.Id ?? id;
  }

  deleteGroup(id) {
    return this.json('DELETE', `logic-engine/symbol-groups/${enc(id)}`);
  }

  async readGroup(id) {
    return symbolValues(await this.json('GET', `logic-engine/symbol-groups/${enc(id)}`));
  }

  /** Follow a group's values as they change: `onValues([{name, value}])`
   *  for the first event (all of them) and then each change. Resolves when
   *  the RTAC ends the stream; rejects on abort or failure. */
  async streamGroup(id, onValues, signal) {
    const res = await this.#call('GET', `logic-engine/symbol-groups/${enc(id)}`, {
      headers: { Accept: 'text/event-stream' },
      timeoutMs: 24 * 3600_000,
      signal,
    });
    if (!/event-stream/i.test(res.headers['content-type'] ?? '')) {
      // An RTAC that ignores the Accept: one read, then the caller polls.
      const text = await RtacApi.#text(res);
      onValues(symbolValues(JSON.parse(text)));
      return { streamed: false };
    }
    const feed = sseParser(({ data }) => {
      try {
        onValues(symbolValues(JSON.parse(data)));
      } catch {
        // an event that isn't JSON carries nothing to show
      }
    });
    res.setEncoding('utf8');
    for await (const chunk of res) feed(chunk);
    return { streamed: true };
  }

  // --- projects ------------------------------------------------------------------

  /** ['<file>.exp', ...] stored on the RTAC. */
  async projects() {
    const list = await this.json('GET', 'projects');
    return (Array.isArray(list) ? list : []).map((p) => String(p?.FilePath ?? p).replace(/^\/+/, ''));
  }

  /** Store `filePath` on the RTAC as `name` (an .exp file name). */
  async uploadProject(filePath, name, onProgress, signal) {
    const reply = await this.#sendFile('projects', filePath, [['FilePath', `/${name}`]], 'Project', name, onProgress, signal);
    return String(reply?.FilePath ?? name).replace(/^\/+/, '');
  }

  deleteProject(file) {
    return this.json('DELETE', `projects/${encPath(file)}`);
  }

  /** Activate (a stored project) or Reload (the active one); resolves to
   *  the command id. The project is named by its stored path's stem. */
  async command(project, command) {
    const reply = await this.json('POST', `projects/${encPath(project)}/commands`, { Command: command });
    if (!reply?.Id) throw new RtacApiError(`${command} ${project}: no command id back`);
    return reply.Id;
  }

  async commandLogs(project, id) {
    const reply = await this.json('GET', `projects/${encPath(project)}/commands/${enc(id)}`);
    return Array.isArray(reply?.Logs) ? reply.Logs : [];
  }

  /** The running project, as an AcRTAC .exp, written to `toFile`. */
  async downloadActive(toFile, signal) {
    const res = await this.#call('GET', 'projects/active', {
      headers: { Accept: 'application/octet-stream, */*' },
      timeoutMs: UPLOAD_TIMEOUT_MS,
      signal,
    });
    await pipeline(res, createWriteStream(toFile), { signal });
  }

  // --- firmware ------------------------------------------------------------------

  stageFirmware(filePath, name, onProgress, signal) {
    return this.#sendFile('firmware/upgrades', filePath, [], 'FirmwareUpgrade', name, onProgress, signal);
  }

  /** Start the staged upgrade. Never forced: the RTAC's compatibility and
   *  signature checks stand. */
  upgradeFirmware() {
    return this.json('POST', 'firmware/upgrades/staged/commands', { Command: 'Upgrade' });
  }
}

export { RtacApi, RtacApiError, multipartFrame, problem, sseParser, symbolValues };
