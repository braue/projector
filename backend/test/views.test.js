// The in-app viewers' models: workbooks, decks, CSV, mail and archives, and
// files inside containers. Plus find-in-PDF's one limit: a scanned page has
// no text layer, and nothing reads it (there is no OCR).

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { formatNumber } from '../lib/extract/office.js';
import { pdfPages } from '../lib/extract/pdf.js';
import { resolveInner, viewModel } from '../lib/extract/views.js';
import { searchPages } from '../services/pdfText.js';
import { makeEml, makePdf, makePptx, makeScannedPdf, makeXlsx, zip } from './helpers/makeDocs.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

test('views: workbooks, decks, mail and archives — and files inside containers', async () => {
  const book = await viewModel('p.xlsx', makeXlsx({
    Data: [['Name', 'When', 'Amps'], ['R1', { v: 46336, fmt: 'm/d/yyyy' }, { v: 1234.5, fmt: '#,##0.00 "A"' }]],
  }));
  assert.equal(book.format, 'sheet');
  assert.deepEqual(book.sheets[0].rows[1].cells.map((c) => c.v), ['R1', '11/10/2026', '1,234.50 A']);

  const deck = await viewModel('d.pptx', makePptx([{ title: 'T', bullets: ['b1'], notes: 'n1' }]));
  assert.deepEqual([deck.slides[0].title, deck.slides[0].paragraphs[0].text, deck.slides[0].notes], ['T', 'b1', 'n1']);

  const csv = await viewModel('x.csv', Buffer.from('a;b\n"x;1";"say ""hi"""\n'));
  assert.deepEqual(csv.sheets[0].rows[1].cells.map((c) => c.v), ['x;1', 'say "hi"']);

  const archive = zip({ 'docs/m.eml': makeEml({ subject: 'S', from: 'a@x', to: 'b@x', body: 'body', attachments: [{ name: 'n.txt', type: 'text/plain', bytes: Buffer.from('deep') }] }) });
  const listing = await viewModel('a.zip', archive);
  assert.deepEqual(listing.entries.map((e) => e.name), ['docs/m.eml']);
  const mail = await viewModel('a.zip', archive, ['docs/m.eml']);
  assert.equal(mail.subject, 'S');
  assert.deepEqual(mail.attachments.map((a) => a.name), ['n.txt']);
  const deep = await resolveInner('a.zip', archive, ['docs/m.eml', 0]);
  assert.equal(deep.name, 'n.txt');
  assert.equal(Buffer.from(deep.bytes).toString(), 'deep');
  // A text file inside a container is shown as its text.
  const text = await viewModel('a.zip', archive, ['docs/m.eml', 0]);
  assert.deepEqual([text.format, text.text], ['code', 'deep']);
});

test('views: an Outlook message opens with its attachments, and the message inside it', async () => {
  const bytes = await readFile(path.join(FIXTURES, 'mail', 'outer-mail.msg'));
  const outer = await viewModel('outer.msg', bytes);
  assert.equal(outer.subject, 'Outer mail');
  assert.deepEqual(outer.attachments.map((a) => a.name), ['OUTER 1.pdf', 'OUTER 2.pdf', 'Inner mail.msg']);
  const inner = await viewModel('outer.msg', bytes, [2]);
  assert.equal(inner.subject, 'Inner mail');
  assert.deepEqual(inner.attachments.map((a) => a.name), ['INNER 1.pdf', 'INNER 2.pdf']);
});

test('number formats: the common Excel codes', () => {
  assert.equal(formatNumber(0.125, '0.0%'), '12.5%');
  assert.equal(formatNumber(-1500, '#,##0;(#,##0)'), '(1,500)');
  assert.equal(formatNumber(1 / 3, 'General'), '0.3333333333');
  assert.equal(formatNumber(45000.5, 'yyyy-mm-dd hh:mm'), '2023-03-15 12:00');
  assert.equal(formatNumber(13.8, '0.0 "kV"'), '13.8 kV');
});

test('view of a corrupt workbook throws', async () => {
  await assert.rejects(viewModel('bad.xlsx', Buffer.from('nope')));
});

test('pdf text: the text layer page by page; a scan has none and says so', async () => {
  const { pages } = await pdfPages(await makePdf([['cover'], ['R3777 on page two']]));
  assert.deepEqual(searchPages(pages, 'r3777').matches.map((m) => m.page), [2]);

  const scan = await pdfPages(await makeScannedPdf('Feeder Evergreen'));
  const result = searchPages(scan.pages, 'evergreen');
  assert.equal(result.pages, 1);
  assert.equal(result.hasText, false);
  assert.equal(result.total, 0);
});
