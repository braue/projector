// Test inputs for an RTAC project — the XML half of RTAC testing
// (services/rtacTests.js). A test drives the logic by writing tags over the
// RTAC's API; the tags the logic actually reads usually come from devices, so
// the test copy of a project gets:
//
//   a virtual tag list (TEST_IN by default) with one tag per test input, and
//   one Tag Processor row per input mapping TEST_IN.<name> onto the tag the
//   logic reads (its "target"), solved after every other row so it wins.
//
// Everything is cloned from the project's OWN XML where it can be — a
// virtual tag row of the same type, a Tag Processor row, the ExportSource —
// because the columns differ between AcSELerator versions (schema 37 and 39
// exports do not share a row shape). Only SPS and MV have a built-in row (the
// schema 39 shape, from a real export) for a project with no virtual tag of
// that type to copy. Re-running replaces the list and the earlier rows, so
// the test copy can always be rebuilt from the original.
//
// Pure string functions plus `applyTestInputs(dir, …)`, which edits an export
// folder in place (a scratch copy — services/rtacTests.js places the result
// as the "<name> (test).rtac" entry).

import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const DEFAULT_LIST = 'TEST_IN';

/** The member a test writes for each input type (IEC 61850 naming). */
const MEMBERS = {
  SPS: ['stVal'],
  MV: ['instMag.f', 'mag.f'],
  INS: ['stVal'],
  STR: ['strVal'],
};

// The schema 39 virtual-tag row: every column, and which ones each built-in
// type fills (the rest are written disabled and empty, as AcSELerator does).
const VTL_COLUMNS = [
  'Enable', 'Tag Name', 'Tag Type', 'Tag Alias', 'Status Value', 'Inst Magnitude', 'Magnitude', 'Deadband',
  'Zero Deadband', 'Max Value', 'H H Limit', 'H Limit', 'L Limit', 'L L Limit', 'Min Value', 'Inst Angle',
  'Angle', 'Actual Value', 'Frozen Value', 'String Value', 'Comment',
];
const BUILT_IN = {
  SPS: { 'Status Value': '0' },
  MV: {
    'Inst Magnitude': '0', Magnitude: '0', Deadband: '100', 'Zero Deadband': '2', 'Max Value': '1e+37',
    'H H Limit': '1e+36', 'H Limit': '1e+35', 'L Limit': '-1e+35', 'L L Limit': '-1e+36', 'Min Value': '-1e+37',
  },
};
const ALWAYS = ['Enable', 'Tag Name', 'Tag Type', 'Tag Alias', 'Comment'];

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const rowsOf = (xml) => [...xml.matchAll(/( *)<Row>[\s\S]*?<\/Row>/g)];
const valueOf = (row, column) =>
  new RegExp(`<Column>${reEsc(column)}</Column>\\s*<Value>(?:<!\\[CDATA\\[)?([^<\\]]*)`).exec(row)?.[1] ?? null;
const setValue = (row, column, value) =>
  row.replace(new RegExp(`(<Column>${reEsc(column)}</Column>\\s*<Value>)[^<]*(</Value>)`), `$1${esc(value)}$2`);

/** Check and normalise the inputs: [{ name, type, target, targetType }]. */
function cleanInputs(raw) {
  if (!Array.isArray(raw) || !raw.length) throw new Error('give at least one test input');
  const seen = new Set();
  return raw.map((input, i) => {
    const name = String(input?.name ?? '').trim();
    const type = String(input?.type ?? '').trim().toUpperCase();
    const target = String(input?.target ?? '').trim();
    const where = `input ${i + 1}${name ? ` (${name})` : ''}`;
    if (!NAME.test(name)) throw new Error(`${where}: name must be letters, digits and _ (not starting with a digit)`);
    if (seen.has(name.toLowerCase())) throw new Error(`${where}: listed twice`);
    seen.add(name.toLowerCase());
    if (!/^[A-Za-z0-9_]+$/.test(type)) throw new Error(`${where}: type is required (SPS, MV, …)`);
    if (!/^[A-Za-z_][\w.[\]]*$/.test(target)) throw new Error(`${where}: target must be the tag the logic reads, e.g. SEL_751_FDR1.SV01`);
    const targetType = String(input?.targetType ?? type).trim().toUpperCase();
    return { name, type, target, targetType };
  });
}

/** A built-in virtual tag row of `type`, indented like the file. */
function builtInRow(type, indent) {
  const fills = BUILT_IN[type];
  const pad = `${indent}  `;
  const settings = VTL_COLUMNS.map((column) => {
    const on = ALWAYS.includes(column) || column in fills;
    const value = column === 'Enable' ? 'True' : column === 'Tag Type' ? type : (fills[column] ?? '');
    return `${pad}<Setting${on ? '' : ' enabled="false"'}>\n${pad}  <Column>${column}</Column>\n${pad}  <Value>${esc(value)}</Value>\n${pad}</Setting>`;
  });
  return `<Row>\n${settings.join('\n')}\n${indent}</Row>`;
}

/**
 * The virtual tag list file for `inputs`. `models` maps a tag type to a row
 * of that type from the project's own lists (text, `<Row>…</Row>`);
 * `exportSource` is the project's `<ExportSource>…</ExportSource>`.
 */
function virtualTagList({ list = DEFAULT_LIST, inputs, models = {}, exportSource }) {
  const indent = '        ';
  const rows = inputs.map((input) => {
    let row = models[input.type];
    if (!row) {
      if (!BUILT_IN[input.type]) {
        throw new Error(`${input.name}: this project has no ${input.type} virtual tag to copy — use SPS or MV, or add one ${input.type} tag to any virtual tag list in AcRTAC first`);
      }
      row = builtInRow(input.type, indent);
    }
    row = setValue(row, 'Enable', 'True');
    row = setValue(row, 'Tag Name', `${list}.${input.name}`);
    row = setValue(row, 'Tag Alias', '');
    row = setValue(row, 'Comment', `Projector test input → ${input.target}`);
    return `${indent}${row.trimStart()}`;
  });
  return `﻿<?xml version="1.0" encoding="utf-8"?>
<RTACModule>
  <TagList>
    ${exportSource.trim()}
    <Name>${list}</Name>
    <TagListType>Virtual</TagListType>
    <SettingPages>
      <SettingPage>
        <Name>Inputs</Name>
        <Commands>
          <AddItems>
            <Quantity>${inputs.length}</Quantity>
          </AddItems>
        </Commands>
${rows.join('\n')}
      </SettingPage>
    </SettingPages>
  </TagList>
</RTACModule>
`;
}

/** The Tag Processor with any earlier `list` rows removed and one row per input appended. */
function tagProcessorRows(xml, { list = DEFAULT_LIST, inputs }) {
  const ours = new RegExp(`<Column>SourceExpression</Column>\\s*<Value>${reEsc(list)}\\.`);
  let out = xml;
  for (const m of rowsOf(xml).reverse()) {
    if (!ours.test(m[0])) continue;
    out = out.slice(0, m.index) + out.slice(m.index + m[0].length).replace(/^\r?\n/, '');
  }
  const all = rowsOf(out);
  if (!all.length) throw new Error('the Tag Processor has no row to copy');
  // A plain mapping row (a source, no logging) is the cleanest model.
  const model = [...all].reverse().find((m) => valueOf(m[0], 'SourceExpression') && valueOf(m[0], 'LoggingEnable') !== 'True')
    ?? [...all].reverse().find((m) => valueOf(m[0], 'SourceExpression'));
  if (!model) throw new Error('the Tag Processor has no mapping row to copy');
  let order = Math.max(0, ...all.map((m) => Number(valueOf(m[0], 'SolveOrder') ?? 0)));
  const made = inputs.map((input) => {
    order += 1;
    let row = model[0].trimStart();
    row = setValue(row, 'Build', 'True');
    row = setValue(row, 'DestinationTagName', input.target);
    row = setValue(row, 'DTDataType', input.targetType);
    row = setValue(row, 'SourceExpression', `${list}.${input.name}`);
    row = setValue(row, 'SEDataType', input.type);
    row = setValue(row, 'LoggingEnable', 'False');
    return setValue(row, 'SolveOrder', String(order));
  });
  const last = all[all.length - 1];
  const at = last.index + last[0].length;
  return out.slice(0, at) + made.map((row) => `\n${last[1]}${row}`).join('') + out.slice(at);
}

/** Navigator Layout with `list` under the Virtual Tag Lists folder (made if missing). */
function navigatorWithList(xml, list = DEFAULT_LIST) {
  if (new RegExp(`<Item Name="${reEsc(list)}" />`).test(xml)) return xml;
  const folder = /\n( *)<Item Name="Virtual Tag Lists" IsFolder="true">\s*\n( *)<Items>/.exec(xml);
  if (folder) {
    const at = folder.index + folder[0].length;
    return `${xml.slice(0, at)}\n${folder[2]}  <Item Name="${list}" />${xml.slice(at)}`;
  }
  const device = /\n( *)<Item Name="SEL_RTAC">\s*\n( *)<Items>/.exec(xml);
  if (!device) return xml;
  const i = device[2];
  const at = device.index + device[0].length;
  return `${xml.slice(0, at)}\n${i}  <Item Name="Virtual Tag Lists" IsFolder="true">\n${i}    <Items>\n${i}      <Item Name="${list}" />\n${i}    </Items>\n${i}  </Item>${xml.slice(at)}`;
}

async function walkXml(dir) {
  const out = [];
  const walk = async (at) => {
    for (const entry of await readdir(at, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (/\.xml$/i.test(entry.name)) out.push(full);
    }
  };
  await walk(dir);
  return out;
}

const read = (file) => readFile(file, 'utf8').then((s) => s.replace(/^﻿/, ''));

/**
 * Add `inputs` to the RTAC export folder `dir`, in place. Returns what a test
 * writes for each input ({ name, type, target, tags }) and the list's name.
 */
async function applyTestInputs(dir, { inputs: raw, list = DEFAULT_LIST }) {
  if (!NAME.test(list)) throw new Error('the list name must be letters, digits and _');
  const inputs = cleanInputs(raw);
  const files = await walkXml(dir);
  const tpFile = files.find((f) => path.basename(f).toLowerCase() === 'tag processor.xml');
  if (!tpFile) throw new Error('this RTAC export has no Tag Processor.xml');
  const tp = await read(tpFile);
  const exportSource = /<ExportSource>[\s\S]*?<\/ExportSource>/.exec(tp)?.[0];
  if (!exportSource) throw new Error('the Tag Processor has no ExportSource to copy');

  // A row of each type from the project's own virtual tag lists (never our own list).
  const ownFile = (f) => path.basename(f, '.xml').toLowerCase() === list.toLowerCase();
  const models = {};
  for (const file of files) {
    if (ownFile(file)) continue;
    const xml = await read(file);
    if (!/<TagListType>Virtual<\/TagListType>/.test(xml)) continue;
    for (const m of rowsOf(xml)) {
      const type = valueOf(m[0], 'Tag Type');
      if (type && !models[type]) models[type] = m[0];
    }
  }

  const listDir = files.map((f) => path.dirname(f)).find((d) => path.basename(d) === 'Virtual Tag Lists')
    ?? path.join(path.dirname(tpFile), 'Virtual Tag Lists');
  await mkdir(listDir, { recursive: true });
  await writeFile(path.join(listDir, `${list}.xml`), virtualTagList({ list, inputs, models, exportSource }));
  await writeFile(tpFile, `﻿${tagProcessorRows(tp, { list, inputs })}`);
  const navigator = path.join(dir, 'Navigator Layout.xml');
  const nav = await read(navigator).catch(() => null);
  if (nav !== null) await writeFile(navigator, navigatorWithList(nav, list));

  return {
    list,
    inputs: inputs.map((input) => ({
      ...input,
      tags: (MEMBERS[input.type] ?? ['stVal']).map((m) => `${list}.${input.name}.${m}`),
    })),
  };
}

export { applyTestInputs, cleanInputs, navigatorWithList, tagProcessorRows, virtualTagList, DEFAULT_LIST, MEMBERS };
