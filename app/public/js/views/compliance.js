// US-1204 / US-1203: platform console → Compliance. The annual PCI DSS SAQ A,
// quarterly restore tests and penetration tests, with what is overdue.
import { api } from '../api.js';
import { esc, toast, errorToast, fmtDate, fmtDateTime, formValues } from '../ui.js';

export async function render(root) {
  const [items, sec, pitr] = await Promise.all([api('/platform/compliance'), api('/platform/security'), api('/platform/pitr')]);
  const yes = (ok, text) => `<span class="badge ${ok ? 'ok' : 'danger'}">${ok ? 'Yes' : 'No'}</span> ${text ? `<span class="small muted">${esc(text)}</span>` : ''}`;
  root.innerHTML = `<h1>Compliance</h1>
    <p class="muted">TillCloud keeps card data out of scope: cards are read only by the gateway's terminals, only tokens, brand and last four digits are stored,
      requests containing card numbers are refused and logs mask them. See <code>docs/compliance/pci-saq-a.md</code>.</p>
    <div class="kpis">${items.map((i) => `<div class="kpi"><div class="label">${esc(i.name)}</div>
      <div class="value ${i.overdue ? 'text-danger' : ''}">${i.last ? fmtDate(i.last.completed_at) : 'Never'}</div>
      <div class="small ${i.overdue ? 'text-danger' : 'muted'}">${i.overdue ? 'Overdue' : `Next due ${fmtDate(i.due_on)}`} · every ${i.every_days} days</div></div>`).join('')}</div>
    <section class="card stack" style="max-width:720px;margin-top:1rem">
      <h2>Point-in-time recovery</h2>
      ${pitr.alerts.length ? pitr.alerts.map((w) => `<div class="badge warn" style="align-self:flex-start">${esc(w)}</div>`).join('') : '<p><span class="badge ok">No warnings</span></p>'}
      <p>The database can be restored to any moment from <strong>${pitr.window.from ? fmtDateTime(pitr.window.from) : '—'}</strong>
        to <strong>${pitr.window.to ? fmtDateTime(pitr.window.to) : '—'}</strong> (${pitr.window.days} days; the target is ${pitr.window.target_days}).
        WAL archiving is <strong>${esc(pitr.settings.archive_mode)}</strong> (a segment at least every ${esc(pitr.settings.archive_timeout)} when there are writes);
        ${pitr.archiver.archived_count} segments archived, ${pitr.archiver.failed_count} failures.</p>
      <p class="muted small">Restore with <code>./build.sh restore "TIME"</code> into a scratch database; <code>./build.sh restore-test</code> runs the quarterly drill and records it below.
        Last restore test: ${pitr.restore_test.last ? `${fmtDate(pitr.restore_test.last.completed_at)}, ${esc(pitr.restore_test.last.notes)}` : 'never'}.</p>
      ${pitr.base_backups.length ? `<div class="table-wrap"><table><thead><tr><th>Base backup</th><th>Finished</th><th class="num">Size</th></tr></thead><tbody>
        ${pitr.base_backups.map((b) => `<tr><td><code>${esc(b.label)}</code></td><td>${fmtDateTime(b.finished_at)}</td><td class="num">${(b.size_bytes / 1048576).toFixed(1)} MB</td></tr>`).join('')}
      </tbody></table></div>` : ''}
    </section>
    <section class="card stack" style="max-width:720px;margin-top:1rem">
      <h2>Encryption</h2>
      ${sec.warnings.length ? `<div class="stack">${sec.warnings.map((w) => `<div class="badge warn" style="align-self:flex-start">${esc(w)}</div>`).join('')}</div>` : '<p><span class="badge ok">No warnings</span></p>'}
      <div class="table-wrap"><table><tbody>
        <tr><td>HTTPS enforced, HSTS</td><td>${yes(sec.transport.https_enforced, `TLS ${sec.transport.minimum_tls}+ at the proxy`)}</td></tr>
        <tr><td>Database connection encrypted</td><td>${yes(sec.database.encrypted, [sec.database.tls_version, sec.database.cipher, `mode ${sec.database.ssl_mode}`].filter(Boolean).join(' · '))}</td></tr>
        <tr><td>Backups encrypted</td><td>${yes(!sec.backups.unencrypted, `${sec.backups.algorithm} · key ${sec.backups.master_key_id} · ${sec.backups.encrypted} encrypted, ${sec.backups.unencrypted} not`)}</td></tr>
        <tr><td>Backup key from the vault</td><td>${yes(sec.backups.master_key_from_vault)}</td></tr>
        ${Object.entries(sec.secrets).map(([k, v]) => `<tr><td><code>${esc(k)}</code></td><td>${yes(v === 'file', v === 'file' ? 'vault-mounted file' : 'environment variable')}</td></tr>`).join('')}
      </tbody></table></div>
    </section>
    <section class="card stack" style="max-width:720px;margin-top:1rem">
      <h2>Record a completed assessment</h2>
      <form class="stack" data-f>
        <div class="form-grid">
          <label class="field"><span>What</span><select name="kind">${items.map((i) => `<option value="${i.kind}">${esc(i.name)}</option>`).join('')}</select></label>
          <label class="field"><span>Completed on</span><input type="date" name="completed_at" required></label>
          <label class="field"><span>Result</span><select name="result"><option value="passed">Passed</option><option value="failed">Failed</option></select></label>
          <label class="field"><span>Evidence (link)</span><input name="evidence_url" placeholder="https://…"></label>
        </div>
        <label class="field"><span>Notes</span><textarea name="notes" rows="2"></textarea></label>
        <button class="btn primary" style="align-self:flex-start">Record</button>
      </form>
    </section>
    ${items.map((i) => i.history.length ? `<section class="card" style="margin-top:1rem"><h3>${esc(i.name)}</h3>
      <div class="table-wrap"><table><thead><tr><th>Completed</th><th>Result</th><th>By</th><th>Evidence</th><th>Notes</th></tr></thead><tbody>
      ${i.history.map((h) => `<tr><td>${fmtDate(h.completed_at)}</td><td>${h.result === 'passed' ? '<span class="badge ok">Passed</span>' : '<span class="badge danger">Failed</span>'}</td>
        <td>${esc(h.completed_by)}</td><td>${h.evidence_url ? `<a href="${esc(h.evidence_url)}" target="_blank" rel="noopener">Open</a>` : ''}</td><td class="small">${esc(h.notes)}</td></tr>`).join('')}
      </tbody></table></div></section>` : '').join('')}`;
  root.querySelector('[data-f]').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/platform/compliance', { method: 'POST', body: formValues(e.target) });
      toast('Recorded', 'ok');
      render(root);
    } catch (err) { errorToast(err); }
  });
}
