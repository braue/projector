// The relay ASCII client against a local stand-in relay (plain TCP, a raw
// port so no telnet negotiation): level 1 login with the factory or a set
// password, echo and prompt stripped, commands queued; and the relay
// service's reads and refusals.

import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { SelAscii, commandOutput, modelOf, parseId, parseSettings } from '../lib/selAscii.js';
import { RelayService } from '../services/relay.js';

test('sel ascii: output without echo or prompt; ID fields; model', () => {
  assert.equal(commandOutput('MET\r\n\r\nI MAG 212\r\nV MAG 13.2\r\n\r\n=>', 'MET'), 'I MAG 212\nV MAG 13.2');
  assert.equal(commandOutput('=>TAR\r\nTRIP 0\r\n=>>', 'TAR'), 'TRIP 0');
  const id = parseId('"FID=SEL-351S-6-R514-V0","0B8E"\r\n"PARTNO=0351S61H","05F2"\r\n"DEVID=FEEDER 1","04A1"');
  assert.deepEqual(id, { FID: 'SEL-351S-6-R514-V0', PARTNO: '0351S61H', DEVID: 'FEEDER 1' });
  assert.equal(modelOf(id.FID), 'SEL-351S');
  assert.equal(modelOf('SEL-751-R312'), 'SEL-751');
  assert.equal(modelOf(undefined), null);
});

/** A relay that starts at level 0, takes ACC + `password`, and answers ID
 *  and MET; it echoes like the real thing. */
async function standIn(password = 'OTTER') {
  const seen = [];
  const saved = [];
  let sessions = 0;
  const server = net.createServer((socket) => {
    sessions += 1;
    let level = 0;
    let wantPassword = false;
    let setting = null;
    let pending = null;
    let line = '';
    const prompt = () => (level >= 2 ? '=>>' : level >= 1 ? '=>' : '=');
    socket.on('data', (chunk) => {
      line += chunk.toString('latin1');
      let at;
      while ((at = line.indexOf('\r')) >= 0) {
        const typed = line.slice(0, at);
        line = line.slice(at + 1);
        seen.push(typed);
        if (wantPassword) {
          const want = wantPassword;
          wantPassword = false;
          if (want === 1 && typed === password) level = 1;
          else if (want === 2 && typed === 'TAIL') level = 2;
          else socket.write('\r\nInvalid Password\r\n');
          socket.write(`\r\n${prompt()}`);
          continue;
        }
        if (setting) {
          // SET: one question per line, then "Save settings (Y,N)?"
          if (setting === 'save') {
            if (typed.toUpperCase() === 'Y') saved.push(pending);
            setting = null;
            socket.write(`${typed}\r\n${prompt()}`);
          } else {
            pending = typed || 'kept';
            setting = 'save';
            socket.write(`${typed}\r\nSave settings (Y,N)?`);
          }
          continue;
        }
        socket.write(`${typed}\r\n`);
        const word = typed.trim().toUpperCase();
        if (word === 'ACC') {
          if (level >= 1) {
            level = 1;
            socket.write(prompt());
          } else {
            wantPassword = 1;
            socket.write('Password: ?');
          }
        } else if (word === '') socket.write(prompt());
        else if (word === 'QUI') {
          level = 0;
          socket.write(prompt());
        }
        else if (level < 1) socket.write(`Invalid Access Level\r\n${prompt()}`);
        else if (word.startsWith('2AC')) {
          wantPassword = 2;
          socket.write('Password: ?');
        } else if (word === 'SET TID') {
          if (level < 2) socket.write(`Invalid Access Level\r\n${prompt()}`);
          else {
            setting = 'line';
            // the question arrives in pieces, "?" first
            socket.write('TID := FEEDER 1\r\n?');
            setTimeout(() => socket.write(' '), 30);
          }
        } else if (word === 'ID') socket.write(`"FID=SEL-651R-2-R411","0B8E"\r\n"SERIALNO=1229055105","04D0"\r\n\r\n${prompt()}`);
        else if (word === 'MET') {
          // in two pieces, the prompt only in the second
          socket.write('\r\nI MAG (A)   212.0\r\n');
          setTimeout(() => socket.write(`V MAG (KV)  13.2\r\n\r\n${prompt()}`), 15);
        } else socket.write(`Invalid Command\r\n${prompt()}`);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    seen,
    saved,
    sessions: () => sessions,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('sel ascii: logs in at level 1 with the factory password, queues commands on one session', async () => {
  const relay = await standIn();
  const client = new SelAscii('127.0.0.1', { port: relay.port });
  try {
    const [id, met] = await Promise.all([client.command('ID'), client.command('MET')]);
    assert.equal(parseId(id).FID, 'SEL-651R-2-R411');
    assert.equal(met, 'I MAG (A)   212.0\nV MAG (KV)  13.2');
    assert.equal(relay.sessions(), 1);
    assert.deepEqual(relay.seen, ['', 'ACC', 'OTTER', 'ID', 'MET']);
  } finally {
    client.close();
    await relay.close();
  }
});

test('sel ascii: a wrong password is said plainly', async () => {
  const relay = await standIn('TAIL');
  const client = new SelAscii('127.0.0.1', { port: relay.port });
  try {
    await assert.rejects(client.command('ID'), /refused the level 1 password \(factory default OTTER\)/);
    const right = new SelAscii('127.0.0.1', { port: relay.port, password: 'TAIL' });
    assert.equal(parseId(await right.command('ID')).SERIALNO, '1229055105');
    right.close();
  } finally {
    client.close();
    await relay.close();
  }
});

test('relay service: reads by name, refuses non-relays', async () => {
  const sent = [];
  const svc = new RelayService({
    testNetwork: {
      devices: async () => [
        { id: '651', kind: 'relay', networkIp: '10.0.0.5', port: '1' },
        { id: 'R', kind: 'rtac', networkIp: '10.0.0.6', port: '2' },
      ],
    },
    client: () => ({
      close() {},
      async command(cmd) {
        sent.push(cmd);
        if (cmd === 'ID') return '"FID=SEL-651R-2-R411","0B8E"\n"PARTNO=0651R2","05F2"';
        return `${cmd} text`;
      },
      async type(cmd) {
        sent.push(cmd);
        return { text: `${cmd} text`, prompt: '=>', asking: null };
      },
    }),
  });
  const overview = await svc.overview('651');
  assert.equal(overview.model, 'SEL-651R');
  assert.equal(overview.partNumber, '0651R2');
  assert.equal(overview.status, 'STA text');
  assert.equal((await svc.read('651', 'met')).text, 'MET text');
  await assert.rejects(svc.read('651', 'set'), /read one of/);
  assert.equal((await svc.command('651', ' SHO 1 ')).text, 'SHO 1 text');
  await assert.rejects(svc.command('651', '  '), /type a command/);
  assert.equal((await svc.command('651', '', true)).text, ' text');
  await assert.rejects(svc.overview('R'), /not a relay/);
  const row = await svc.scanRow({ id: '651', kind: 'relay', networkIp: '10.0.0.5' });
  assert.deepEqual([row.model, row.error], ['SEL-651R', null]);
  assert.deepEqual(sent, ['ID', 'STA', 'MET', 'SHO 1', '', 'ID']);
});

test('sel ascii: settings rows by section, several to a line, header skipped', () => {
  const rows = parseSettings('FEEDER 1      Date: 12/04/2026  Time: 21:58:15\nSTATION A     Serial Number: 1213140021\n\nGroup Settings:\nRID      := FEEDER 1\nTID      := "STATION A"\nCTR      := 120      CTRN     := 120\n50P1P    := 15.00    51PP     := 2.00\n\nTrip Logic:\nTR       := M1P + Z1G + 51PT');
  assert.deepEqual(rows.map((r) => [r.section, r.key, r.value]), [
    ['Group Settings', 'RID', 'FEEDER 1'],
    ['Group Settings', 'TID', 'STATION A'],
    ['Group Settings', 'CTR', '120'],
    ['Group Settings', 'CTRN', '120'],
    ['Group Settings', '50P1P', '15.00'],
    ['Group Settings', '51PP', '2.00'],
    ['Trip Logic', 'TR', 'M1P + Z1G + 51PT'],
  ]);
});

test('relay service: settings classes, summary kept, ports found', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'relay-'));
  const sent = [];
  const svc = new RelayService({
    dataDir,
    testNetwork: { devices: async () => [{ id: '651', kind: 'relay', networkIp: '10.0.0.5', port: '1' }] },
    client: () => ({
      close() {},
      async command(cmd) {
        sent.push(cmd);
        if (cmd === 'ID') return '"FID=SEL-651R-2-R411","0B8E"';
        if (cmd === 'GRO') return 'Active Group = 2';
        if (cmd === 'SHO') return 'Group Settings:\nRID      := R932\nTID      := ST A\nCTR      := 500      PTR      := 120.00';
        if (cmd === 'SHO P 5') return 'Port 5\nIPADDR   := 10.0.0.5\nSUBNETM  := 255.255.255.0\nDEFRTR   := 10.0.0.1\nPROTO    := DNP';
        if (cmd.startsWith('SHO P')) return 'Port\nPROTO    := SEL';
        return 'Invalid Command';
      },
    }),
  });
  try {
    const one = await svc.settings('651', 'p5');
    assert.equal(one.command, 'SHO P 5');
    assert.equal(one.settings.find((r) => r.key === 'IPADDR').value, '10.0.0.5');
    await assert.rejects(svc.settings('651', 'X9'), /no settings class/);
    await assert.rejects(svc.settings('651', 'R'), /Invalid Command/);
    const summary = await svc.summary('651');
    assert.deepEqual([summary.rid, summary.tid, summary.group], ['R932', 'ST A', '2']);
    assert.deepEqual(summary.ratios, { CTR: '500', PTR: '120.00' });
    assert.deepEqual(summary.ports.map((p) => [p.port, p.ip, p.gateway, p.protocol]), [['5', '10.0.0.5', '10.0.0.1', 'DNP']]);
    assert.equal((await svc.savedSummary('651')).group, '2');
    const row = await svc.scanRow({ id: '651', kind: 'relay', networkIp: '10.0.0.5' });
    assert.equal(row.settings.rid, 'R932');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('sel ascii: reads still run at level 2; one that drops to level 0 ends the session', async () => {
  const relay = await standIn();
  const client = new SelAscii('127.0.0.1', { port: relay.port });
  try {
    await client.type('2AC');
    assert.equal((await client.type('TAIL', { answer: true })).prompt, '=>>');
    assert.match(await client.command('ID'), /FID=SEL-651R/);
    assert.equal(relay.sessions(), 1);
    await assert.rejects(client.command('QUI'), /"=" prompt; session closed/);
    // the next command logs in again, at level 1
    assert.match(await client.command('ID'), /FID=SEL-651R/);
    assert.equal(relay.sessions(), 2);
  } finally {
    client.close();
    await relay.close();
  }
});

test('sel ascii: the command line raises the level and answers the relay', async () => {
  const relay = await standIn();
  const client = new SelAscii('127.0.0.1', { port: relay.port });
  try {
    assert.deepEqual(await client.type('SET TID'), { text: 'Invalid Access Level', prompt: '=>', asking: null });
    await assert.rejects(client.type('TAIL', { answer: true }), /no longer asking/);
    const asked = await client.type('2ACCESS');
    assert.equal(asked.asking, 'password');
    assert.match(asked.text, /Password: \?/);
    assert.equal(client.asking, 'password');
    assert.deepEqual(await client.type('TAIL', { answer: true }), { text: '', prompt: '=>>', asking: null });
    // SET asks per line, then to save
    const line = await client.type('SET TID');
    assert.equal(line.asking, 'text');
    assert.match(line.text, /TID := FEEDER 1/);
    assert.equal((await client.type('FEEDER 2', { answer: true })).asking, 'text');
    assert.deepEqual(await client.type('Y', { answer: true }), { text: '', prompt: '=>>', asking: null });
    assert.deepEqual(relay.saved, ['FEEDER 2']);
    assert.equal((await client.type('ACC')).prompt, '=>');
  } finally {
    client.close();
    await relay.close();
  }
});

test('sel ascii: a read during an open question hangs up instead of answering it', async () => {
  const relay = await standIn();
  const client = new SelAscii('127.0.0.1', { port: relay.port });
  try {
    await client.type('2AC');
    await client.type('TAIL', { answer: true });
    assert.equal((await client.type('SET TID')).asking, 'text');
    assert.match(await client.command('ID'), /FID=SEL-651R/);
    assert.equal(relay.sessions(), 2);
    // a command typed (not answered) at an open question also hangs up first
    await client.type('2AC');
    assert.equal(client.asking, 'password');
    assert.equal((await client.type('ID')).asking, null);
    assert.equal(relay.sessions(), 3);
    assert.deepEqual(relay.saved, []);
    assert.equal(client.asking, null);
  } finally {
    client.close();
    await relay.close();
  }
});
