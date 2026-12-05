// The bench device table as CSV — what gets passed around when the switch's
// wiring changes. One row per device under an Identifier, Kind, Network IP,
// Switch, Port, Telnet, User, Password header; Kind is RTAC, Relay, PC or Other,
// and Switch, Telnet, User and Password may be blank (no switch, port 23,
// factory SEL / SEL for RTACs, OTTER for relays); a file with no Switch
// column at all puts every row on the first
// switch. Reading takes the header in any order
// and case (Excel's BOM and CRLF too) and refuses rows it can't place,
// rather than guessing; the server's checks still run on Save.

import type { BenchDevice } from '../api'

const COLUMNS = [
  { key: 'id', label: 'Identifier', names: ['identifier', 'id'] },
  { key: 'kind', label: 'Kind', names: ['kind', 'type'] },
  { key: 'networkIp', label: 'Network IP', names: ['network ip', 'networkip', 'network_ip', 'ip'] },
  { key: 'switch', label: 'Switch', names: ['switch', 'switch ip'], optional: true },
  { key: 'port', label: 'Port', names: ['port', 'switch port'], optional: true },
  { key: 'telnetPort', label: 'Telnet', names: ['telnet', 'telnet port'], optional: true },
  { key: 'user', label: 'User', names: ['user', 'username', 'user name'], optional: true },
  { key: 'password', label: 'Password', names: ['password'], optional: true },
] as const

const KINDS = { rtac: 'RTAC', relay: 'Relay', pc: 'PC', other: 'Other' } as const

type Row = BenchDevice

const quote = (cell: string) => (/[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell)

export function benchToCsv(devices: Row[]): string {
  const lines: string[][] = [COLUMNS.map((c) => c.label)]
  for (const d of devices) {
    lines.push([d.id, KINDS[d.kind], d.networkIp, d.switch, d.port,
      d.telnetPort ? String(d.telnetPort) : '', d.user ?? '', d.password ?? ''])
  }
  return lines.map((cells) => cells.map(quote).join(',')).join('\r\n') + '\r\n'
}

/** RFC 4180 cells: quoted fields may hold commas, quotes ("") and newlines. */
function parseCells(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++ }
      else if (c === '"') quoted = false
      else cell += c
    } else if (c === '"') quoted = true
    else if (c === ',') { row.push(cell); cell = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(cell); rows.push(row); row = []; cell = ''
    } else cell += c
  }
  if (quoted) throw new Error('unclosed quote in the CSV')
  if (cell || row.length) { row.push(cell); rows.push(row) }
  return rows.filter((r) => r.some((x) => x.trim()))
}

export function benchFromCsv(text: string): Row[] {
  const [header, ...body] = parseCells(text.replace(/^﻿/, ''))
  if (!header) throw new Error('the CSV is empty')
  const names = header.map((h) => h.trim().toLowerCase())
  const at = Object.fromEntries(COLUMNS.map((c) => [c.key, names.findIndex((n) => (c.names as readonly string[]).includes(n))]))
  const missing = COLUMNS.filter((c) => at[c.key] < 0 && !('optional' in c)).map((c) => c.label)
  if (missing.length) throw new Error(`the CSV has no ${missing.join(', ')} column${missing.length > 1 ? 's' : ''}`)
  return body.map((cells, i) => {
    const get = (key: string) => (at[key] < 0 ? '' : (cells[at[key]] ?? '').trim())
    const kind = (get('kind').toLowerCase() || 'rtac') as BenchDevice['kind']
    if (!Object.hasOwn(KINDS, kind)) throw new Error(`row ${i + 2}: kind "${get('kind')}" is not RTAC, Relay, PC or Other`)
    const telnet = get('telnetPort')
    return {
      id: get('id'), kind, networkIp: get('networkIp'), port: get('port'),
      // undefined: the file predates switches (Save puts the row on the first)
      switch: at.switch < 0 ? (undefined as unknown as string) : get('switch'),
      ...(kind === 'relay' && telnet ? { telnetPort: Number(telnet) } : {}),
      ...((kind === 'rtac' || kind === 'pc') && get('user') ? { user: get('user') } : {}),
      ...((kind === 'rtac' || kind === 'relay') && get('password') ? { password: get('password') } : {}),
    }
  })
}
