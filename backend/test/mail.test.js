// Email edge cases: attachments that share a name, and bodies with broken
// cid: links.

import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveInner, viewModel } from '../lib/extract/views.js';
import { makeEml } from './helpers/makeDocs.js';

test('mail: attachments with one name keep their own label and bytes', async () => {
  const eml = makeEml({
    subject: 'Fwd: notes',
    from: 'a@example.com',
    to: 'b@example.com',
    body: 'See attached.',
    attachments: [
      { name: 'notes.txt', type: 'text/plain', bytes: Buffer.from('first attachment') },
      { name: 'notes.txt', type: 'text/plain', bytes: Buffer.from('second attachment') },
    ],
  });
  const model = await viewModel('m.eml', eml);
  assert.deepEqual(model.attachments.map((a) => [a.index, a.name, a.label]), [[0, 'notes.txt', 'notes.txt'], [1, 'notes.txt', 'notes.txt (2)']]);

  // Each attachment's own bytes, by index.
  for (const [index, text] of [[0, 'first attachment'], [1, 'second attachment']]) {
    const inner = await resolveInner('m.eml', eml, [index]);
    assert.equal(Buffer.from(inner.bytes).toString(), text);
  }
});

test('mail: a malformed cid: link does not stop the message opening', async () => {
  const eml = makeEml({
    subject: 'Pic',
    from: 'a@example.com',
    to: 'b@example.com',
    body: '',
    html: '<p>Look <img src="cid:img%zz"></p>',
  });
  const model = await viewModel('m.eml', eml);
  assert.match(model.html, /cid:img%zz/);
});
