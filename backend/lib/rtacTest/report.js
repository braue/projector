// The RTAC test report — one self-contained HTML file per run (no scripts,
// no external files), so it opens in any browser, prints cleanly and can be
// attached to a FAT/SAT package as it is. Drawn from runner.js's result.
//
//   header    title, RTAC, plan file, when, verdict
//   summary   counts, and one line per test (id, name, requirement, result)
//   tests     each test's steps: what was set or expected, what was read,
//             how long it took; then which tags were put back

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const LABEL = { pass: 'Pass', fail: 'Fail', error: 'Error', skipped: 'Skipped' };
const badge = (status) => `<span class="badge ${esc(status)}">${LABEL[status] ?? esc(status)}</span>`;

function when(iso) {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function duration(a, b) {
  const s = Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

function stepRow(step, i) {
  const what = step.kind === 'set'
    ? `Set ${(step.values ?? []).map((v) => `<code>${esc(v.tag)}</code> = ${esc(JSON.stringify(v.value))}`).join(', ')}`
    : step.kind === 'expect'
      ? `Expect <code>${esc(step.tag ?? '')}</code> ${esc(step.expected ?? '')}`
      : `Wait`;
  const observed = step.kind === 'expect' && step.observed !== undefined ? esc(JSON.stringify(step.observed)) : '';
  return `<tr class="${esc(step.status)}">
<td class="n">${i + 1}</td>
<td>${what}${step.note ? `<div class="note">${esc(step.note)}</div>` : ''}</td>
<td>${observed}</td>
<td class="detail">${esc(step.detail ?? '')}</td>
<td class="ms">${step.ms != null ? `${(step.ms / 1000).toFixed(1)} s` : ''}</td>
<td>${badge(step.status)}</td>
</tr>`;
}

function testSection(test) {
  const restored = test.restore?.length
    ? `<p class="restore">Put back: ${test.restore.map((r) => r.ok
      ? `<code>${esc(r.tag)}</code> = ${esc(JSON.stringify(r.value))}`
      : `<code>${esc(r.tag)}</code> <span class="bad">not restored (${esc(r.detail)})</span>`).join(', ')}</p>`
    : '';
  return `<section class="test" id="${esc(test.id)}">
<h3>${badge(test.status)} ${esc(test.id)} · ${esc(test.name)}</h3>
${test.requirement ? `<p class="req">Requirement: ${esc(test.requirement)}</p>` : ''}
<table class="steps">
<thead><tr><th>#</th><th>Step</th><th>Read</th><th>Detail</th><th>Time</th><th>Result</th></tr></thead>
<tbody>${test.steps.map(stepRow).join('\n')}</tbody>
</table>
${restored}
</section>`;
}

/** The report for `result` (runner.js), run from plan file `planPath`. */
function reportHtml(result, { planPath = null, project = null } = {}) {
  const s = result.summary;
  const verdict = result.aborted ? 'aborted' : s.fail || s.error ? 'fail' : 'pass';
  const verdictText = result.aborted ? 'Stopped before the end' : verdict === 'pass' ? 'All tests passed' : `${s.fail + s.error} of ${s.total} tests did not pass`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${esc(result.title)} — test report</title>
<style>
  :root { --ink: #1f2328; --muted: #59636e; --line: #d1d9e0; --soft: #f6f8fa;
          --pass: #1a7f37; --pass-bg: #dafbe1; --fail: #cf222e; --fail-bg: #ffebe9; --skip: #59636e; --skip-bg: #eef1f4; }
  * { box-sizing: border-box; }
  body { margin: 0; color: var(--ink); font: 14px/1.5 -apple-system, "Segoe UI", system-ui, sans-serif; }
  main { max-width: 1100px; margin: 0 auto; padding: 32px 28px 48px; }
  h1 { font-size: 24px; margin: 0 0 4px; } h2 { font-size: 17px; margin: 32px 0 10px; }
  h3 { font-size: 15px; margin: 0 0 6px; display: flex; align-items: center; gap: 8px; }
  .meta { color: var(--muted); margin: 0 0 18px; } .meta span + span::before { content: " · "; }
  .verdict { display: flex; align-items: center; gap: 12px; padding: 14px 18px; border-radius: 10px; font-size: 16px; font-weight: 600; }
  .verdict.pass { background: var(--pass-bg); color: var(--pass); }
  .verdict.fail, .verdict.aborted { background: var(--fail-bg); color: var(--fail); }
  .counts { display: flex; gap: 18px; margin: 14px 0 0; color: var(--muted); }
  .counts b { color: var(--ink); font-size: 18px; margin-right: 4px; }
  table { width: 100%; border-collapse: collapse; }
  th { text-align: left; font-weight: 600; color: var(--muted); font-size: 12px; border-bottom: 1px solid var(--line); padding: 6px 8px; }
  td { border-bottom: 1px solid var(--line); padding: 7px 8px; vertical-align: top; }
  .summary td:first-child { white-space: nowrap; } .summary a { color: inherit; }
  .test { margin: 22px 0 0; padding: 16px 18px; border: 1px solid var(--line); border-radius: 10px; break-inside: avoid; }
  .req { margin: 0 0 10px; color: var(--muted); }
  .steps tr.fail td, .steps tr.error td { background: var(--fail-bg); }
  .steps tr.skipped td { color: var(--skip); }
  .n, .ms { white-space: nowrap; color: var(--muted); width: 1%; } .detail { color: var(--muted); }
  .note { color: var(--muted); font-size: 12px; margin-top: 2px; }
  code { font: 12.5px ui-monospace, "Cascadia Mono", Consolas, monospace; background: var(--soft); padding: 1px 4px; border-radius: 4px; }
  .badge { display: inline-block; min-width: 56px; padding: 1px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; text-align: center; }
  .badge.pass { background: var(--pass-bg); color: var(--pass); }
  .badge.fail, .badge.error { background: var(--fail-bg); color: var(--fail); }
  .badge.skipped { background: var(--skip-bg); color: var(--skip); }
  .restore { margin: 10px 0 0; color: var(--muted); font-size: 13px; } .bad { color: var(--fail); }
  footer { margin-top: 36px; color: var(--muted); font-size: 12px; }
  @media print { main { padding: 0; } .test { border-color: #999; } a { text-decoration: none; } }
</style>
</head>
<body>
<main>
<h1>${esc(result.title)}</h1>
<p class="meta"><span>RTAC ${esc(result.device)}</span>${project ? `<span>${esc(project)}</span>` : ''}${planPath ? `<span>${esc(planPath)}</span>` : ''}<span>${esc(when(result.startedAt))}</span><span>${esc(duration(result.startedAt, result.endedAt))}</span></p>
${result.description ? `<p>${esc(result.description)}</p>` : ''}
<div class="verdict ${verdict}">${verdictText}</div>
<div class="counts"><span><b>${s.total}</b>tests</span><span><b>${s.pass}</b>passed</span><span><b>${s.fail}</b>failed</span><span><b>${s.error}</b>errors</span><span><b>${s.skipped}</b>skipped</span></div>

<h2>Summary</h2>
<table class="summary">
<thead><tr><th>Test</th><th>Name</th><th>Requirement</th><th>Result</th></tr></thead>
<tbody>
${result.tests.map((t) => `<tr><td><a href="#${esc(t.id)}">${esc(t.id)}</a></td><td>${esc(t.name)}</td><td>${esc(t.requirement ?? '')}</td><td>${badge(t.status)}</td></tr>`).join('\n')}
</tbody>
</table>

<h2>Tests</h2>
${result.tests.map(testSection).join('\n')}

<footer>Generated by Projector. Tags were written and read over the RTAC's JSON API, about every 0.2 s, so times are approximate to that interval.</footer>
</main>
</body>
</html>
`;
}

export { reportHtml };
