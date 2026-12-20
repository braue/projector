// Project files — THE folder tree a project is. Settings artifacts, PDFs,
// and plain-text notes all live here as entries the engineer organizes; the
// artifacts service (lib/artifacts.js) layers meaning on top.
//
// The user's folder tree IS a real directory tree under <project>/files/:
// folders are directories, files keep their names, and every operation is a
// plain filesystem operation. That is what makes "open with the default
// app" honest — the backend runs on the same machine as the browser
// (loopback-only), so opening hands the OS a real path.
//
// VERSIONS. Adding a name that already exists in a folder does not
// unique-ify it into "name-2.pdf" — it stacks: the live entry stays the
// newest version under its plain name (what someone browsing the folder in
// the OS expects), and the bytes it replaced move into the folder's hidden
// `.versions/` directory. This applies to directories too — an RTAC export
// (`<name>.rtac/`) versions exactly like a file. Two dot-prefixed artifacts
// per folder carry this, both invisible to the tree:
//
//   .versions/          the archived bytes of every superseded version
//   .versions.json      { [liveName]: { at, note, database?, history: [
//                           { storedName, name, at, note, database? },
//                           ...oldest-first ] } }
//
// `name` is the identity a version lived under when it was current (a
// later arrival may rename the entry); `database` is the AcRTAC project it
// mirrored, when known. Sidecars from before those fields backfill `name`
// on load from the stored name's stamp prefix.
//
// Every version carries a mandatory NOTE — the one-line account of what it
// changed — and a timestamp; both ride the sidecar, because file mtimes do
// not survive copies between machines. An entry with no sidecar record
// (added before versioning, or dropped into the folder by hand) is simply
// one whose story starts at its mtime.
//
// Paths in the API are forward-slash relative paths inside the store
// ('' = the root); every one is resolved through resolveWithin so nothing
// escapes the project. Archived versions are addressed by their real
// relative path ("dir/.versions/169...-name.pdf") for read/open/inspect,
// which is exactly why read/open do NOT filter dot-segments while tree()
// hides them.

import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { httpError, resolveWithin } from '../lib/http.js';
import { statOrNull, INVALID_NAME } from '../lib/fs.js';
import { openWithOs, revealWithOs } from '../lib/openWithOs.js';
import { joinTree, requireNote, shedArchiveStamp, uniqueName } from '../lib/names.js';
import { treeOrder } from '../lib/tree.js';

const SIDECAR = '.versions.json';
const ARCHIVE_DIR = '.versions';
// The committed copy — for FILES, `.committed/<name>` holds the bytes of the
// entry's CURRENT version as they arrived. The live file is the WORKING COPY
// (an Excel save edits it in place), so this hidden copy is what lets
// "record those edits as a new version" archive the bytes the edit replaced
// — even for edits made entirely outside the app — and "discard" restore
// them. Refreshed on every arrival; directories never need one (an RTAC
// export only ever changes by a whole new arrival, never an in-place edit).
const COMMITTED_DIR = '.committed';

function cleanName(raw) {
  const name = String(raw ?? '').replace(INVALID_NAME, '').trim();
  if (!name || name === '.' || name === '..') throw httpError(400, `invalid name: ${raw}`);
  // The dot prefix is the store's own namespace (.versions, .versions.json),
  // and a dot-named file would be invisible to the tree anyway.
  if (name.startsWith('.')) throw httpError(400, `names may not start with ".": ${raw}`);
  return name;
}

/** A file's extension, lowercased, or '' when the name carries none. Only a
 *  short all-alphanumeric tail holding at least one LETTER counts, so a name
 *  ending in a bare number ("Feeder Rev 2.1") has no extension to protect. */
function extensionOf(name) {
  return (/\.(?=[^.]*[A-Za-z])[A-Za-z0-9]{1,10}$/.exec(String(name ?? ''))?.[0] ?? '').toLowerCase();
}

/** Mutations may not reach into the store's own dot-namespace: renaming the
 *  sidecar, rewriting archived bytes, or moving something INTO `.versions/`
 *  would corrupt history. Reads deliberately still address archived paths. */
function assertMutable(relPath) {
  const segments = String(relPath ?? '').split('/');
  // '.'/'..' are resolveWithin's problem (escape), not this guard's — and a
  // path cannot reach a dot-entry without naming it in a literal segment.
  if (segments.some((segment) => segment.startsWith('.') && segment !== '.' && segment !== '..')) {
    throw httpError(400, `the version archive is read-only: ${relPath}`);
  }
}

/** When an entry came to be, for entries the sidecar has no time for:
 *  birth time where the filesystem keeps one, else mtime. */
function bornAt(info) {
  return Math.round(info.birthtimeMs || info.mtimeMs) || null;
}

/** The record an entry gets the first time anything is written about it. */
function freshRecord(info) {
  return { at: bornAt(info), note: null, history: [] };
}

/** What a FILE's record remembers of its committed bytes. */
function statOf(info) {
  return { mtimeMs: info.mtimeMs, size: info.size };
}

/** The live file no longer matches the committed version: it was edited in
 *  place (Excel, an external tool). */
function diverged(record, info) {
  return Boolean(record?.stat
    && (record.stat.mtimeMs !== info.mtimeMs || record.stat.size !== info.size));
}

/** Run `fn` over each path in order, carrying on past failures:
 *  { done: [fn results], failed: [{ path, error }] }. */
async function eachPath(paths, fn) {
  const done = [];
  const failed = [];
  for (const p of paths) {
    try {
      done.push(await fn(p));
    } catch (err) {
      failed.push({ path: p, error: err?.message ?? String(err) });
    }
  }
  return { done, failed };
}

class FilesService {
  // Mutations serialize through one chain: sidecar updates are whole-file
  // read-modify-writes, and two in flight would silently drop one side.
  #queue = Promise.resolve();

  constructor({ dataDir, onChanged }) {
    this.root = path.join(dataDir, 'files');
    // Fired with a tree path whose meaning changed (deleted, renamed away,
    // replaced by a new version) — the artifacts service drops its cache.
    this.onChanged = onChanged ?? null;
  }

  async init() {
    await mkdir(this.root, { recursive: true });
  }

  #serialized(fn) {
    const run = this.#queue.then(fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  #changed(relPath) {
    try {
      this.onChanged?.(relPath);
    } catch {
      // A cache drop must never fail the operation that caused it.
    }
  }

  #resolve(relPath) {
    return resolveWithin(this.root, relPath, `invalid file path: ${relPath}`);
  }

  /**
   * Stat identity of one entry, for cache keying: a new version under the
   * same path yields a new key. Directories key on the path + record time
   * (their mtime moves when anything inside is touched, which would
   * re-parse for no reason).
   */
  async identify(relPath) {
    const absolute = this.#resolve(relPath);
    const info = await statOrNull(absolute);
    if (!info) throw httpError(404, `no such entry: ${relPath}`);
    const record = (await this.#loadRecords(path.dirname(absolute)))[path.basename(absolute)];
    const key = info.isDirectory()
      ? `dir:${record?.at ?? bornAt(info)}`
      : `file:${info.mtimeMs}:${info.size}`;
    return { absolute, key, isDirectory: info.isDirectory() };
  }

  // --- the sidecar -----------------------------------------------------------

  /** One directory's version records. Only a missing sidecar means "no
   *  versions here". A corrupt one fails a WRITE (`forWrite`) — the next
   *  save would overwrite every note and history pointer in the folder —
   *  but READS degrade to "no records": one hand-mangled sidecar must not
   *  take the whole tree (and every artifact in the folder) down. */
  async #loadRecords(dir, { forWrite = false } = {}) {
    try {
      const parsed = JSON.parse(await readFile(path.join(dir, SIDECAR), 'utf8'));
      const records = parsed && typeof parsed === 'object' ? parsed : {};
      // Every in-memory history entry carries `name` — sidecars from before
      // names were recorded backfill here, once, from the stored name's
      // stamp prefix (the next save persists it).
      for (const record of Object.values(records)) {
        for (const entry of Array.isArray(record?.history) ? record.history : []) {
          if (entry && typeof entry.storedName === 'string') {
            entry.name ??= shedArchiveStamp(entry.storedName);
          }
        }
      }
      return records;
    } catch (err) {
      if (err?.code === 'ENOENT') return {};
      if (!forWrite) {
        console.warn(`skipping unreadable version records in ${dir}: ${err?.message ?? err}`);
        return {};
      }
      throw httpError(500, `could not read version records: ${err?.message ?? err}`);
    }
  }

  async #saveRecords(dir, records) {
    const file = path.join(dir, SIDECAR);
    if (!Object.keys(records).length) {
      await rm(file, { force: true });
      return;
    }
    await writeFile(file, JSON.stringify(records, null, 2));
  }

  // --- reads -----------------------------------------------------------------

  /**
   * The whole tree, folders first, name-sorted — the sidebar renders this
   * directly. `path` is the store-relative forward-slash path. Dot-entries
   * (the version archive and its sidecar) never list.
   *
   * `annotate(name, isDirectory)` names the artifact kind of an entry (or
   * null). A DIRECTORY with a kind (an RTAC export) lists as a single
   * artifact leaf — its insides are the artifact's own format, not the
   * user's tree.
   */
  async tree(annotate = () => null) {
    const walk = async (dir, rel) => {
      const [entries, records] = await Promise.all([
        readdir(dir, { withFileTypes: true }),
        this.#loadRecords(dir),
      ]);
      const nodes = await Promise.all(entries
        .filter((entry) => !entry.name.startsWith('.'))
        .map(async (entry) => {
          const relPath = joinTree(rel, entry.name);
          // Dirent answers for the LINK on a symlink; follow it, so a linked
          // export or folder reads as what it points at.
          const isDirectory = entry.isSymbolicLink()
            ? (await statOrNull(path.join(dir, entry.name)))?.isDirectory() ?? false
            : entry.isDirectory();
          const kind = annotate(entry.name, isDirectory);
          if (isDirectory && !kind) {
            return {
              type: 'folder',
              name: entry.name,
              path: relPath,
              children: await walk(path.join(dir, entry.name), relPath),
            };
          }
          // Null-safe: a dangling symlink, or an entry deleted between the
          // readdir and this stat, drops from the listing instead of failing
          // the entire tree.
          const info = await statOrNull(path.join(dir, entry.name));
          if (!info) return null;
          const record = records[entry.name];
          return {
            type: 'file',
            name: entry.name,
            path: relPath,
            kind,
            size: isDirectory ? null : info.size,
            modifiedAt: info.mtime.toISOString(),
            // The version time from the sidecar when there is one — mtime
            // does not survive copies between machines.
            uploadedAt: record?.at ?? bornAt(info),
            note: record?.note ?? null,
            // The AcRTAC database project this entry mirrors, when known
            // (recorded by database downloads and successful imports) — what
            // "Open in AcRTAC" and retries use instead of guessing from the
            // (renameable, sanitized) entry name.
            database: record?.database ?? null,
            // The live bytes no longer match the recorded version: the file
            // was edited in place (Excel, an external tool) — the working
            // copy has uncommitted changes.
            edited: !isDirectory && diverged(record, info),
            versions: await this.#versionNodes(dir, relPath, record, annotate),
          };
        }));
      return nodes.filter(Boolean).sort(treeOrder);
    };
    return walk(this.root, '');
  }

  /** The archived versions of one live entry, newest first, each addressable
   *  by its real relative path and carrying the identity it lived under —
   *  name, kind, database. An archived entry missing on disk (deleted by
   *  hand) is skipped rather than breaking the whole tree. */
  async #versionNodes(dir, relPath, record, annotate) {
    if (!record?.history?.length) return [];
    const parentRel = path.dirname(relPath) === '.' ? '' : path.dirname(relPath);
    const nodes = await Promise.all([...record.history].reverse().map(async (entry) => {
      const info = await statOrNull(path.join(dir, ARCHIVE_DIR, entry.storedName));
      if (!info) return null;
      return {
        path: joinTree(parentRel, `${ARCHIVE_DIR}/${entry.storedName}`),
        name: entry.name,
        // Kinded by the version's OWN name — the entry's present name may
        // describe different bytes (renamed since).
        kind: annotate(entry.name, info.isDirectory()),
        database: entry.database ?? null,
        size: info.isDirectory() ? null : info.size,
        at: entry.at ?? null,
        note: entry.note ?? null,
      };
    }));
    return nodes.filter(Boolean);
  }

  // --- mutations -------------------------------------------------------------

  // Store uploaded files into `dirPath` ('' = root), each stamped with the
  // shared version note. A name already present becomes a NEW VERSION of
  // that entry: the previous bytes are archived, never overwritten.
  // `versionOf` (one file only) names the existing entry the upload
  // supersedes even when the names differ — see #place.
  upload(dirPath, files, note, versionOf = null) {
    const trimmedNote = requireNote(note);
    if (versionOf && files.length !== 1) {
      throw httpError(400, 'a new version is exactly one file');
    }
    return this.#serialized(async () => {
      const added = [];
      for (const file of files) {
        // In-memory bytes, or a disk-staged upload (lib/router.js uploads, disk: true) whose
        // bytes never need to enter the heap.
        const write = (target) => (file.buffer !== undefined
          ? writeFile(target, file.buffer)
          : copyFile(file.path, target));
        added.push(await this.#place(dirPath, cleanName(file.originalname), trimmedNote, write, { versionOf }));
      }
      return { added };
    });
  }

  /**
   * Version-aware placement of one entry (file or directory): archive the
   * live entry if the name is taken, let `writer(absoluteTarget)` produce
   * the new one, record the note. The seam the RTAC export/upload flows
   * share with plain uploads.
   */
  placeEntry(dirPath, name, note, writer, options) {
    const trimmedNote = requireNote(note);
    return this.#serialized(() => this.#place(dirPath, cleanName(name), trimmedNote, writer, options));
  }

  // `versionOf` names an EXISTING entry this arrival supersedes when the
  // arrival carries a DIFFERENT name: the entry follows what its newest
  // version is called — the old name leaves the tree and the history rides
  // to the new name (like renameEntry, in the same stroke as the arrival).
  // `database` records which AcRTAC database project the entry mirrors
  // (carried forward across later arrivals that don't name one).
  async #place(dirPath, name, note, writer, { directory = false, versionOf = null, database = null } = {}) {
    assertMutable(dirPath);
    const dir = this.#resolve(dirPath);
    if (!(await statOrNull(dir))?.isDirectory()) {
      throw httpError(404, `no such folder: ${dirPath || '/'}`);
    }
    const records = await this.#loadRecords(dir, { forWrite: true });
    // The name the superseded version lives under (usually the arrival's own).
    const previousName = versionOf ? cleanName(versionOf) : name;
    const renaming = previousName !== name;
    const live = path.join(dir, name);
    const previous = await statOrNull(path.join(dir, previousName));
    if (renaming) {
      if (!previous) throw httpError(404, `no such entry: ${versionOf}`);
      // On a case-insensitive filesystem (Windows, the shipped target) a
      // case-only rename resolves `live` to the very file being superseded:
      // that IS the rename happening, not a collision. Same-inode is the
      // test; where inodes aren't reported, name-case equality stands in.
      const clash = await statOrNull(live);
      const sameFile = clash && (clash.ino && previous.ino
        ? clash.ino === previous.ino && clash.dev === previous.dev
        : previousName.toLowerCase() === name.toLowerCase());
      if (clash && !sameFile) throw httpError(409, `already exists: ${name}`);
    }
    // Versions stack same-shaped things only. A file arriving under the name
    // of an existing FOLDER (or a folder under a file's name) is a mistake —
    // archiving the folder would bury its whole subtree behind a version row
    // that cannot even open.
    if (previous && previous.isDirectory() !== directory) {
      throw httpError(409, previous.isDirectory()
        ? `a folder is named that: ${previousName}`
        : `a file is named that: ${previousName}`);
    }
    let archived = null;
    if (previous) {
      const record = records[previousName] ?? freshRecord(previous);
      delete records[previousName];
      records[name] = record;
      record.history ??= [];
      archived = await this.#archive(dir, previousName, record);
    }
    try {
      await writer(live);
    } catch (err) {
      // The write failed AFTER the live entry moved into the archive: put it
      // back under ITS name. A failed arrival must never cost the version
      // that was there.
      if (archived) {
        await rm(live, { recursive: true, force: true }).catch(() => {});
        // Whatever happens to the bytes, the record must end up keyed under
        // the OLD name — the one whose bytes exist (live again after a
        // successful restore, or still in the archive after a failed one).
        // Keyed under the never-written new name it would reference nothing
        // and the entry would vanish from the tree.
        try {
          await rename(path.join(dir, ARCHIVE_DIR, archived.storedName), path.join(dir, previousName));
          records[name].history.pop();
          if (renaming) {
            records[previousName] = records[name];
            delete records[name];
          }
        } catch {
          // Restore failed too — persist the record so the archived bytes at
          // least stay referenced for recovery instead of orphaned.
          if (renaming) {
            records[previousName] = records[name];
            delete records[name];
          }
          await this.#saveRecords(dir, records).catch(() => {});
        }
      }
      throw err;
    }
    const placed = await statOrNull(live);
    // The database link survives arrivals that don't carry one (a re-upload
    // of an export still mirrors the same AcRTAC project).
    const mirrors = database ?? records[name]?.database ?? null;
    records[name] = {
      at: Date.now(),
      note,
      history: records[name]?.history ?? [],
      ...(mirrors ? { database: mirrors } : {}),
      // For files, the stat of the bytes as committed — an in-place edit
      // (Excel saving over the working copy) is detected by divergence
      // from this.
      ...(placed?.isFile() ? { stat: statOf(placed) } : {}),
    };
    if (placed?.isFile()) {
      // Refresh the committed copy to back the NEW current version. Best
      // effort: a failed copy degrades edit protection, not the arrival.
      try {
        await mkdir(path.join(dir, COMMITTED_DIR), { recursive: true });
        await copyFile(live, path.join(dir, COMMITTED_DIR, name));
      } catch (err) {
        console.warn(`could not keep a committed copy of ${name}: ${err?.message ?? err}`);
      }
    } else {
      await rm(path.join(dir, COMMITTED_DIR, name), { force: true }).catch(() => {});
    }
    if (renaming) {
      // The old name's committed copy backed a version now in the archive,
      // and caches holding the old path must hear it is gone.
      await rm(path.join(dir, COMMITTED_DIR, previousName), { force: true }).catch(() => {});
      this.#changed(joinTree(dirPath, previousName));
    }
    await this.#saveRecords(dir, records);
    const treePath = joinTree(dirPath, name);
    this.#changed(treePath);
    return treePath;
  }

  /** Move the superseded version of `name` — the live copy, or `source`
   *  when its bytes live elsewhere (a pre-edit snapshot) — into the archive
   *  and append it to the record's history; returns the history entry. The
   *  stored name is prefixed with the version's own timestamp so archives
   *  sort chronologically on disk and never collide across versions of one
   *  name. */
  async #archive(dir, name, record, source = null) {
    const archiveDir = path.join(dir, ARCHIVE_DIR);
    await mkdir(archiveDir, { recursive: true });
    const taken = new Set(await readdir(archiveDir));
    const storedName = uniqueName(`${record.at ?? Date.now()}-${name}`, (candidate) => taken.has(candidate));
    await rename(source ?? path.join(dir, name), path.join(archiveDir, storedName));
    // `name` (and `database`, when known) keep the identity this version
    // lived under when it was current — a later arrival may rename the
    // entry, but the old version still answers to (and re-imports under)
    // its own name.
    const entry = {
      storedName,
      name,
      ...(record.database ? { database: record.database } : {}),
      at: record.at ?? null,
      note: record.note ?? null,
    };
    record.history.push(entry);
    return entry;
  }

  /** Record which AcRTAC database project an entry mirrors — called after a
   *  successful "Import to AcRTAC", whose chosen name becomes the entry's
   *  database identity from then on. */
  recordDatabase(relPath, database) {
    return this.#serialized(async () => {
      assertMutable(relPath);
      const absolute = this.#resolve(relPath);
      const info = await statOrNull(absolute);
      if (!info) throw httpError(404, `no such entry: ${relPath}`);
      const dir = path.dirname(absolute);
      const name = path.basename(absolute);
      const records = await this.#loadRecords(dir, { forWrite: true });
      const record = (records[name] ??= freshRecord(info));
      record.database = String(database);
      await this.#saveRecords(dir, records);
    });
  }

  createFolder(dirPath, name) {
    return this.#serialized(async () => {
      assertMutable(dirPath);
      const parent = this.#resolve(dirPath);
      const folder = path.join(parent, cleanName(name));
      this.#resolve(path.relative(this.root, folder));
      if (await statOrNull(folder)) throw httpError(409, `already exists: ${name}`);
      await mkdir(folder, { recursive: false });
    });
  }

  renameEntry(relPath, nextName) {
    return this.#serialized(async () => {
      assertMutable(relPath);
      const from = this.#resolve(relPath);
      if (from === this.root) throw httpError(400, 'cannot rename the root');
      const info = await statOrNull(from);
      if (!info) throw httpError(404, `no such entry: ${relPath}`);
      const cleaned = cleanName(nextName);
      // A rename edits the NAME, never the type. A file's extension is what
      // says what it IS — Inspect and Compare pick their parser from it, and
      // a new version is already refused when its extension differs — so
      // renaming .rdb to .xml would silently strand the entry and its whole
      // history. Folders and extensionless files have no type to keep.
      const previousExt = extensionOf(path.basename(from));
      if (!info.isDirectory() && previousExt && extensionOf(cleaned) !== previousExt) {
        throw httpError(400, `a rename keeps the ${previousExt} extension: ${nextName}`);
      }
      const to = path.join(path.dirname(from), cleaned);
      if (to === from) return;
      if (await statOrNull(to)) throw httpError(409, `already exists: ${nextName}`);
      await rename(from, to);
      // An entry's versions follow its name; the archived bytes stay put
      // (they are addressed through the record, not through the live name).
      const dir = path.dirname(from);
      const records = await this.#loadRecords(dir, { forWrite: true });
      const previousName = path.basename(from);
      if (records[previousName]) {
        records[cleaned] = records[previousName];
        delete records[previousName];
        await this.#saveRecords(dir, records);
      }
      // The committed copy follows the name too.
      await this.#moveCommitted(dir, previousName, dir, cleaned);
      this.#changed(relPath);
    });
  }

  // Move a file or folder into another folder ('' = root); resolves to its
  // new path.
  moveEntry(relPath, toDir) {
    return this.#serialized(() => this.#moveOne(relPath, toDir));
  }

  /**
   * Move several entries into one folder as a single operation. Two sharing
   * a name are refused before anything moves (they would land on each
   * other); otherwise each moves on its own, carrying on past any that fail.
   * Resolves to { moved: [{ from, to }], failed: [{ path, error }] } — the
   * new paths, so a caller never has to rebuild them.
   */
  moveEntries(relPaths, toDir) {
    return this.#serialized(async () => {
      const names = relPaths.map((p) => path.posix.basename(String(p)).toLowerCase());
      const clash = names.findIndex((name, i) => names.indexOf(name) !== i);
      if (clash !== -1) {
        throw httpError(409, `two entries named ${path.posix.basename(String(relPaths[clash]))} can't move into one folder`);
      }
      const { done, failed } = await eachPath(relPaths, async (p) => ({ from: p, to: await this.#moveOne(p, toDir) }));
      return { moved: done, failed };
    });
  }

  async #moveOne(relPath, toDir) {
    assertMutable(relPath);
    assertMutable(toDir);
    const from = this.#resolve(relPath);
    if (from === this.root) throw httpError(400, 'cannot move the root');
    const info = await statOrNull(from);
    if (!info) throw httpError(404, `no such entry: ${relPath}`);
    const target = this.#resolve(toDir);
    if (!(await statOrNull(target))?.isDirectory()) {
      throw httpError(404, `no such folder: ${toDir || '/'}`);
    }
    // A folder cannot move into itself or a descendant.
    if (target === from || target.startsWith(from + path.sep)) {
      throw httpError(400, 'cannot move a folder into itself');
    }
    const name = path.basename(from);
    const to = path.join(target, name);
    const moved = joinTree(toDir, name);
    if (to === from) return moved;
    if (await statOrNull(to)) {
      throw httpError(409, `already exists there: ${name}`);
    }
    await rename(from, to);
    // A plain folder carries its own sidecar and archive inside it; any
    // OTHER entry's record and archived versions live in the directory it
    // left, so they move with it. (Artifact directories look like leaves
    // to the UI but are still directories — their versions ride the
    // record like a file's.)
    await this.#moveRecord(path.dirname(from), target, name);
    await this.#moveCommitted(path.dirname(from), name, target, name);
    this.#changed(relPath);
    return moved;
  }

  /** Carry one entry's committed copy between directories/names (no-op when
   *  there is none). */
  async #moveCommitted(fromDir, fromName, toDir, toName) {
    const from = path.join(fromDir, COMMITTED_DIR, fromName);
    if (!(await statOrNull(from))) return;
    await mkdir(path.join(toDir, COMMITTED_DIR), { recursive: true });
    await rename(from, path.join(toDir, COMMITTED_DIR, toName));
  }

  /** Carry one entry's version record — and its archived bytes — from one
   *  directory's bookkeeping to another's. */
  async #moveRecord(fromDir, toDir, name) {
    if (fromDir === toDir) return;
    const fromRecords = await this.#loadRecords(fromDir, { forWrite: true });
    const record = fromRecords[name];
    if (!record) return;
    const toRecords = await this.#loadRecords(toDir, { forWrite: true });
    if (record.history?.length) {
      const archiveDir = path.join(toDir, ARCHIVE_DIR);
      await mkdir(archiveDir, { recursive: true });
      const taken = new Set(await readdir(archiveDir));
      for (const entry of record.history) {
        const storedName = uniqueName(entry.storedName, (candidate) => taken.has(candidate));
        await rename(
          path.join(fromDir, ARCHIVE_DIR, entry.storedName),
          path.join(archiveDir, storedName),
        );
        taken.add(storedName);
        entry.storedName = storedName;
      }
    }
    toRecords[name] = record;
    delete fromRecords[name];
    await this.#saveRecords(fromDir, fromRecords);
    await this.#saveRecords(toDir, toRecords);
  }

  removeEntry(relPath) {
    return this.#serialized(() => this.#removeOne(relPath));
  }

  /** Delete several entries as one operation, carrying on past any that
   *  fail: { removed: [path], failed: [{ path, error }] }. */
  removeEntries(relPaths) {
    return this.#serialized(async () => {
      const { done, failed } = await eachPath(relPaths, async (p) => {
        await this.#removeOne(p);
        return p;
      });
      return { removed: done, failed };
    });
  }

  async #removeOne(relPath) {
    assertMutable(relPath);
    const absolute = this.#resolve(relPath);
    if (absolute === this.root) throw httpError(400, 'cannot delete the root');
    const info = await statOrNull(absolute);
    if (!info) throw httpError(404, `no such entry: ${relPath}`);
    await rm(absolute, { recursive: true, force: true });
    // Deleting an entry deletes its history with it — the versions were
    // versions OF the thing just removed.
    const dir = path.dirname(absolute);
    const records = await this.#loadRecords(dir, { forWrite: true });
    const record = records[path.basename(absolute)];
    if (record) {
      for (const entry of record.history ?? []) {
        await rm(path.join(dir, ARCHIVE_DIR, entry.storedName), { recursive: true, force: true });
      }
      delete records[path.basename(absolute)];
      await this.#saveRecords(dir, records);
    }
    await rm(path.join(dir, COMMITTED_DIR, path.basename(absolute)), { force: true }).catch(() => {});
    this.#changed(relPath);
  }

  // --- content ---------------------------------------------------------------

  // One file's content — how the Tools pane sources an input from the
  // project instead of a fresh upload.
  async read(relPath) {
    return readFile(await this.rawPath(relPath));
  }

  /** A text file's content, for the built-in editor. */
  async readText(relPath) {
    return (await this.read(relPath)).toString('utf8');
  }

  /**
   * The absolute path of one file, for streaming its raw bytes to the
   * preview pane (the PDF viewer). Resolves within the project like every
   * other path and 404s a missing file or a directory; the caller streams
   * it (an archived version lives under `.versions/`, so the sender must
   * allow dotfiles).
   */
  async rawPath(relPath) {
    const absolute = this.#resolve(relPath);
    if (!(await statOrNull(absolute))?.isFile()) {
      throw httpError(404, `no such file: ${relPath}`);
    }
    return absolute;
  }

  /**
   * Save a text file (the notes editor's write path). Editing text in place
   * is NOT a new version — versions mark deliberate arrivals, and an editor
   * autosaving on every pause would bury them. Creating a brand-new file
   * here is fine (that is how a note is born).
   */
  writeText(relPath, text) {
    if (typeof text !== 'string') throw httpError(400, 'text must be a string');
    return this.#serialized(async () => {
      // Archived bytes are immutable — the editor's read-only rendering of a
      // version is a promise this write path has to keep.
      assertMutable(relPath);
      const absolute = this.#resolve(relPath);
      const base = path.basename(absolute);
      // ENFORCE the name rule, not just sanitize: a stripped-and-different
      // name means the caller asked for characters no entry may carry (':'
      // would collide with the "path::profile" ref separator).
      if (cleanName(base) !== base) throw httpError(400, `invalid name: ${base}`);
      const existing = await statOrNull(absolute);
      if (existing?.isDirectory()) throw httpError(409, `a folder is named that: ${relPath}`);
      if (!(await statOrNull(path.dirname(absolute)))?.isDirectory()) {
        throw httpError(404, 'no such folder');
      }
      await writeFile(absolute, text);
      // The built-in editor IS the app: its save updates the recorded stat
      // AND the committed copy — in-place text edits deliberately mutate the
      // current version rather than making a new one, so the committed state
      // moves with them and a note never flags as "edited outside".
      // (Read-mode load: a corrupt sidecar has no record to refresh, and
      // must not be clobbered by saving over it.)
      const dir = path.dirname(absolute);
      const records = await this.#loadRecords(dir);
      const record = records[base];
      if (record) {
        record.stat = statOf(await stat(absolute));
        const committed = path.join(dir, COMMITTED_DIR, base);
        if (await statOrNull(committed)) {
          await copyFile(absolute, committed).catch(() => {});
        }
        await this.#saveRecords(dir, records);
      }
      this.#changed(relPath);
    });
  }

  // Hand the file to the OS default app. Loopback deployment makes this the
  // user's own machine; the path is store-confined by #resolve. Archived
  // versions open too — their paths point into `.versions/`.
  //
  // The live file is the WORKING COPY: the default app edits it in place
  // (that is what makes open honest). Its committed bytes already sit in
  // `.committed/` from the arrival; opening backfills one for entries that
  // predate committed copies (dropped in by hand, or before the feature).
  async open(relPath) {
    const absolute = this.#resolve(relPath);
    const info = await statOrNull(absolute);
    if (!info?.isFile()) throw httpError(404, `no such file: ${relPath}`);
    await this.ensureCommittedCopy(relPath);
    openWithOs(absolute);
  }

  /**
   * Backfill the committed copy for a live file that predates them: its
   * current bytes become the recorded state, so in-place edits can be
   * detected, recorded, and discarded. Skipped when a copy already exists,
   * when the file has already diverged (the copy would capture edits, not
   * the committed state), and for archived paths (history is immutable,
   * never a working copy). Best-effort on a degraded (corrupt-sidecar)
   * folder: never blocks open.
   */
  ensureCommittedCopy(relPath) {
    const segments = String(relPath ?? '').split('/');
    if (segments.some((segment) => segment.startsWith('.'))) return Promise.resolve();
    return this.#serialized(async () => {
      const absolute = this.#resolve(relPath);
      const info = await statOrNull(absolute);
      if (!info?.isFile()) return;
      const dir = path.dirname(absolute);
      const name = path.basename(absolute);
      let records;
      try {
        records = await this.#loadRecords(dir, { forWrite: true });
      } catch {
        return; // Degraded folder — open still works, just unprotected.
      }
      const record = (records[name] ??= freshRecord(info));
      if (diverged(record, info)) return;
      const committed = path.join(dir, COMMITTED_DIR, name);
      if (!(await statOrNull(committed))) {
        await mkdir(path.join(dir, COMMITTED_DIR), { recursive: true });
        await copyFile(absolute, committed);
      }
      if (!record.stat) {
        record.stat = statOf(info);
        await this.#saveRecords(dir, records);
      }
    });
  }

  /**
   * Give a file that arrived on disk without the app (the Copilot agent
   * created it) its first version: the note, the time, and a committed copy,
   * as an upload would have. A no-op for a file that already has a note.
   */
  adoptNew(relPath, note) {
    const trimmedNote = requireNote(note);
    return this.#serialized(async () => {
      assertMutable(relPath);
      const absolute = this.#resolve(relPath);
      const info = await statOrNull(absolute);
      if (!info?.isFile()) throw httpError(404, `no such file: ${relPath}`);
      const dir = path.dirname(absolute);
      const name = path.basename(absolute);
      const records = await this.#loadRecords(dir, { forWrite: true });
      if (records[name]?.note) return;
      records[name] = {
        ...(records[name] ?? {}),
        at: Date.now(),
        note: trimmedNote,
        history: records[name]?.history ?? [],
        stat: statOf(info),
      };
      try {
        await mkdir(path.join(dir, COMMITTED_DIR), { recursive: true });
        await copyFile(absolute, path.join(dir, COMMITTED_DIR, name));
      } catch (err) {
        console.warn(`could not keep a committed copy of ${name}: ${err?.message ?? err}`);
      }
      await this.#saveRecords(dir, records);
      this.#changed(relPath);
    });
  }

  /**
   * Commit a working copy's in-place edits as a NEW VERSION: the committed
   * copy (when one exists — only entries that predate committed copies lack
   * one) archives as the superseded version, the live bytes become the
   * current version under the mandatory note, and a fresh committed copy
   * backs them.
   */
  recordEdit(relPath, note) {
    const trimmedNote = requireNote(note);
    return this.#serialized(async () => {
      assertMutable(relPath);
      const absolute = this.#resolve(relPath);
      const info = await statOrNull(absolute);
      if (!info?.isFile()) throw httpError(404, `no such file: ${relPath}`);
      const dir = path.dirname(absolute);
      const name = path.basename(absolute);
      const records = await this.#loadRecords(dir, { forWrite: true });
      const record = records[name];
      if (!diverged(record, info)) throw httpError(409, `no on-disk edits to record: ${relPath}`);
      record.history ??= [];
      const committed = path.join(dir, COMMITTED_DIR, name);
      if (await statOrNull(committed)) {
        await this.#archive(dir, name, record, committed);
      }
      records[name] = {
        at: Date.now(),
        note: trimmedNote,
        history: record.history,
        stat: statOf(info),
      };
      try {
        await mkdir(path.join(dir, COMMITTED_DIR), { recursive: true });
        await copyFile(absolute, committed);
      } catch (err) {
        console.warn(`could not keep a committed copy of ${name}: ${err?.message ?? err}`);
      }
      await this.#saveRecords(dir, records);
      this.#changed(relPath);
    });
  }

  /** Throw away a working copy's in-place edits: restore the committed copy
   *  over the live file — the checkout to recordEdit's commit. The copy
   *  stays put, still backing the current version. */
  discardEdit(relPath) {
    return this.#serialized(async () => {
      assertMutable(relPath);
      const absolute = this.#resolve(relPath);
      const dir = path.dirname(absolute);
      const name = path.basename(absolute);
      const committed = path.join(dir, COMMITTED_DIR, name);
      if (!(await statOrNull(committed))) {
        throw httpError(404, `no committed copy to restore: ${relPath}`);
      }
      await copyFile(committed, absolute);
      // The restore is a fresh write: re-record the stat so the entry reads
      // clean again.
      const records = await this.#loadRecords(dir, { forWrite: true });
      const record = records[name];
      if (record) {
        record.stat = statOf(await stat(absolute));
        await this.#saveRecords(dir, records);
      }
      this.#changed(relPath);
    });
  }

  // Show an entry in the OS file manager ('' = the store root) — the real
  // on-disk location, for handing files to anything outside the app (a cloud
  // upload page, a USB stick). A directory opens as a folder; a file opens
  // its folder with the file selected where the platform can.
  async reveal(relPath) {
    const absolute = this.#resolve(relPath);
    const info = await statOrNull(absolute);
    if (!info) throw httpError(404, `no such entry: ${relPath || '/'}`);
    revealWithOs(absolute, info.isDirectory());
  }
}

export { FilesService };
