// US-107: Settings → Custom domain. Add a domain, copy the DNS records,
// check verification and see the certificate state.
import { api } from '../api.js';
import { esc, toast, errorToast, fmtDate, fmtDateTime, confirmDialog } from '../ui.js';

export async function domainsTab(el) {
  const rows = await api('/domains');
  const badge = (d) => (d.live ? '<span class="badge ok">Live</span>'
    : d.status === 'failed' ? '<span class="badge danger">Not verified</span>'
      : d.status === 'pending' ? '<span class="badge warn">Waiting for DNS</span>'
        : d.cert_status === 'failed' ? '<span class="badge danger">Certificate failed</span>' : '<span class="badge warn">Issuing certificate</span>');
  el.innerHTML = `
    <section class="card stack" style="max-width:820px">
      <h2>Custom domain</h2>
      <p class="muted">Let staff sign in at your own address, like <code>pos.mybusiness.com</code>. Add the two DNS records shown, then check.
        A secure (HTTPS) certificate is issued automatically once the domain is verified, and renewed before it expires.</p>
      <form class="row" data-add><input name="domain" class="grow" placeholder="pos.mybusiness.com" required aria-label="Domain"><button class="btn primary">Add domain</button></form>
    </section>
    ${rows.map((d) => `<section class="card stack" style="max-width:820px;margin-top:1rem">
      <div class="row between"><h3>${esc(d.domain)} ${badge(d)}</h3>
        <div class="row">${d.live ? `<a class="btn" href="${esc(d.url)}" target="_blank" rel="noopener">Open</a>` : ''}
          <button class="btn" data-check="${d.id}">Check now</button><button class="btn ghost" data-rm="${d.id}" aria-label="Remove ${esc(d.domain)}">Remove</button></div></div>
      <div class="table-wrap"><table><thead><tr><th>Type</th><th>Name</th><th>Value</th><th>Why</th></tr></thead><tbody>
        ${d.records.map((r) => `<tr><td>${r.type}</td><td><code>${esc(r.name)}</code></td><td><code>${esc(r.value)}</code></td><td class="small muted">${esc(r.purpose)}</td></tr>`).join('')}
      </tbody></table></div>
      ${d.check_error ? `<p class="small ${d.status === 'verified' ? 'muted' : 'text-danger'}">${esc(d.check_error)}</p>` : ''}
      <p class="small muted">${d.last_checked_at ? `Last checked ${fmtDateTime(d.last_checked_at)}. ` : 'Checked automatically every 10 minutes. '}
        ${d.cert_status === 'issued' ? `Certificate valid until ${fmtDate(d.cert_expires_at)}; renewed automatically.` : ''}
        ${d.cert_error ? `<span class="text-danger">${esc(d.cert_error)}</span>` : ''}</p>
    </section>`).join('')}`;
  el.querySelector('[data-add]').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api('/domains', { method: 'POST', body: { domain: e.target.domain.value } }); domainsTab(el); } catch (err) { errorToast(err); }
  });
  el.querySelectorAll('[data-check]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const r = await api(`/domains/${b.dataset.check}/verify`, { method: 'POST' });
      toast(r.live ? `${r.domain} is live` : r.status === 'verified' ? 'Verified; the certificate is on its way' : 'Not verified yet', r.live ? 'ok' : '');
      domainsTab(el);
    } catch (err) { errorToast(err); b.disabled = false; }
  }));
  el.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', async () => {
    if (!(await confirmDialog('Remove domain', 'Staff will no longer be able to sign in at this address.', { confirmText: 'Remove', danger: true }))) return;
    try { await api(`/domains/${b.dataset.rm}`, { method: 'DELETE' }); domainsTab(el); } catch (err) { errorToast(err); }
  }));
}
