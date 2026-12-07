// The firmware library: the office keeps every SEL .upg as
//
//   I:\ReleasesField\<model>\<file>.upg      e.g. 3555\SEL-3555-R156-V1-Z000174-D20260924.upg
//                                                3532\SEL-3532-N-R152-V4-Z000359-D20250814.upg
//                                                3530-4\...
//
// The FOLDER is the model; the file name gives the release (R156-V1) and
// build date. An RTAC's FID (SEL-3530-4-R151-V2-Z…-D…) names its model the
// same way as the part between "SEL-" and "-R": it is matched to the folder
// of that name, else to the longest folder it starts with ("3532-N" → 3532),
// so a 3530-4 never takes the 3530's files when a 3530-4 folder exists.

import { readdir } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_RELEASES_DIR = 'I:\\ReleasesField';

const PATTERN = /^SEL-(.+?)-R(\d+)-V(\d+)(?:-Z(\d+))?(?:-D(\d{8}))?(?:\.upg)?$/i;

/** {model, release, version, label, z, date} from a FID or an .upg name
 *  (model = the text between "SEL-" and "-R"), or null when it isn't one. */
export function parseFirmware(text) {
  const m = PATTERN.exec(String(text ?? '').trim());
  if (!m) return null;
  const [, model, r, v, z, d] = m;
  return {
    model: model.toUpperCase(),
    release: `R${r}`,
    version: `V${v}`,
    label: `R${r}-V${v}`,
    z: z ?? null,
    date: d ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : null,
  };
}

/** The library model (folder) a device's model belongs to: the same name,
 *  else the longest one it starts with followed by "-"; null when none. */
export function modelFolder(models, deviceModel) {
  const want = String(deviceModel ?? '').toUpperCase();
  if (!want) return null;
  let best = null;
  for (const m of models) {
    const have = String(m).toUpperCase();
    if (have === want) return m;
    if (want.startsWith(`${have}-`) && (!best || have.length > best.length)) best = m;
  }
  return best;
}

/** Newest first: release, then version, then build date. */
function newer(a, b) {
  const num = (s) => Number(String(s).slice(1));
  return num(b.release) - num(a.release) || num(b.version) - num(a.version)
    || String(b.date ?? '').localeCompare(String(a.date ?? ''));
}

/** Every .upg in `root`'s model folders: [{model, release, version, label,
 *  z, date, name, file}], model = its folder's name, newest first. An .upg
 *  loose in the root takes the model its name says. Throws when the root
 *  can't be read. */
export async function listReleases(root) {
  const found = [];
  const add = (model, dir, name) => {
    const parsed = parseFirmware(name);
    if (parsed) found.push({ ...parsed, model: model ?? parsed.model, name, file: path.join(dir, name) });
  };
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const dir = path.join(root, entry.name);
      const files = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const f of files) if (f.isFile() && /\.upg$/i.test(f.name)) add(entry.name, dir, f.name);
    } else if (/\.upg$/i.test(entry.name)) {
      add(null, root, entry.name);
    }
  }
  return found.sort(newer);
}

/** The releases for a device whose FID says `deviceModel`. */
export function releasesFor(releases, deviceModel) {
  const folder = modelFolder(new Set(releases.map((r) => r.model)), deviceModel);
  return folder ? releases.filter((r) => r.model === folder) : [];
}

/** The file for one device: the newest build of `label` in its model's folder. */
export function pickRelease(releases, label, deviceModel) {
  return releasesFor(releases, deviceModel).find((r) => r.label === label) ?? null;
}
