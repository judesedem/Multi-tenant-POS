// US-1204 / US-1203: platform console → Compliance. The annual PCI DSS SAQ A,
// quarterly restore tests and penetration tests, with what is overdue.
import { api } from '../api.js';
import { esc, toast, errorToast, fmtDate, formValues } from '../ui.js';

export async function render(root) {
  const items = await api('/platform/compliance');
  root.innerHTML = `<h1>Compliance</h1>
    <p class="muted">TillCloud keeps card data out of scope: cards are read only by the gateway's terminals, only tokens, brand and last four digits are stored,
      requests containing card numbers are refused and logs mask them. See <code>docs/compliance/pci-saq-a.md</code>.</p>
    <div class="kpis">${items.map((i) => `<div class="kpi"><div class="label">${esc(i.name)}</div>
      <div class="value ${i.overdue ? 'text-danger' : ''}">${i.last ? fmtDate(i.last.completed_at) : 'Never'}</div>
      <div class="small ${i.overdue ? 'text-danger' : 'muted'}">${i.overdue ? 'Overdue' : `Next due ${fmtDate(i.due_on)}`} · every ${i.every_days} days</div></div>`).join('')}</div>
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
