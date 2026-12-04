// US-1303: platform console → Health. Per business: traffic, error rate,
// latency and offline sync backlog, with alerts; open one for minute-by-minute
// charts, its slowest routes and its errors grouped by fingerprint.
import { api } from '../api.js';
import { esc, errorToast, fmtDateTime } from '../ui.js';

const ms = (v) => (v == null ? '—' : v >= 10_000 ? '>5 s' : `${v} ms`);

/** A single-series column chart (inline SVG) with a hover title per minute. */
function columns(series, key, { label, color = 'var(--brand, #2563eb)', format = (v) => String(v) }) {
  const w = 600; const h = 110; const pad = 24;
  const vals = series.map((s) => s[key] ?? 0);
  const max = Math.max(1, ...vals);
  const bw = (w - pad) / series.length;
  const bars = series.map((s, i) => {
    const v = s[key] ?? 0;
    const bh = Math.round(((h - 18) * v) / max);
    const t = new Date(s.minute).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return `<rect x="${(pad + i * bw + 1).toFixed(1)}" y="${h - 14 - bh}" width="${Math.max(1, bw - 2).toFixed(1)}" height="${Math.max(bh, v ? 1 : 0)}" rx="2" fill="${color}">
      <title>${t}: ${s[key] == null ? 'no requests' : format(v)}</title></rect>`;
  }).join('');
  return `<figure class="stack" style="margin:0"><figcaption class="small muted">${esc(label)} · peak ${format(max)}</figcaption>
    <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)} per minute" style="width:100%;max-width:${w}px">
      <line x1="${pad}" y1="${h - 14}" x2="${w}" y2="${h - 14}" stroke="currentColor" stroke-opacity=".2"/>
      <text x="0" y="12" font-size="10" fill="currentColor" opacity=".6">${esc(format(max))}</text>
      ${bars}
      <text x="${pad}" y="${h - 2}" font-size="10" fill="currentColor" opacity=".6">${new Date(series[0]?.minute).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</text>
      <text x="${w}" y="${h - 2}" font-size="10" text-anchor="end" fill="currentColor" opacity=".6">now</text>
    </svg></figure>`;
}

export async function render(root, [tenantId]) {
  let minutes = Number(sessionStorage.getItem('healthMinutes')) || 60;
  const picker = () => `<label class="field inline">Window <select data-min>${[15, 60, 360, 1440].map((m) =>
    `<option value="${m}" ${m === minutes ? 'selected' : ''}>${m < 60 ? `${m} minutes` : m === 60 ? '1 hour' : `${m / 60} hours`}</option>`).join('')}</select></label>`;

  async function list() {
    const d = await api(`/platform/health?minutes=${minutes}`);
    const alerting = d.tenants.filter((t) => t.alerts.length);
    root.innerHTML = `<div class="row between"><h1>Health</h1>${picker()}</div>
      ${alerting.length ? `<div class="card stack" role="alert" style="border-color:var(--danger,#dc2626)"><strong>⚠ ${alerting.length} business${alerting.length === 1 ? '' : 'es'} need attention</strong>
        ${alerting.map((t) => `<div><a href="#/health/${t.tenant_id}">${esc(t.name)}</a>: ${esc(t.alerts.join(', '))}</div>`).join('')}</div>`
        : '<p class="muted">No business has a high error rate, slow responses or a sync backlog.</p>'}
      <div class="table-wrap" style="margin-top:1rem"><table><thead><tr><th>Business</th><th class="num">Requests</th><th class="num">Server errors</th>
        <th class="num">Error rate</th><th class="num">p50</th><th class="num">p95</th><th class="num">Sync backlog</th><th class="num">Cards to capture</th><th>Last error</th></tr></thead><tbody>
        ${d.tenants.map((t) => `<tr>
          <td><a href="#/health/${t.tenant_id}">${esc(t.name)}</a><div class="muted small">${esc(t.slug)}${t.status !== 'active' ? ` · ${esc(t.status)}` : ''}</div></td>
          <td class="num">${t.requests}</td><td class="num ${t.errors_5xx ? 'text-danger' : ''}">${t.errors_5xx}</td>
          <td class="num ${t.alerts.some((a) => a.startsWith('error')) ? 'text-danger' : ''}">${t.requests ? `${t.error_rate_pct}%` : '—'}</td>
          <td class="num">${ms(t.p50_ms)}</td><td class="num">${ms(t.p95_ms)}</td>
          <td class="num ${t.sync_backlog ? 'text-warn' : ''}">${t.sync_backlog}${t.registers_behind ? ` <span class="muted small">(${t.registers_behind} till${t.registers_behind === 1 ? '' : 's'})</span>` : ''}</td>
          <td class="num">${t.cards_to_capture}</td><td class="small">${t.last_error_at ? fmtDateTime(t.last_error_at) : '—'}</td></tr>`).join('')}
      </tbody></table></div>
      <p class="muted small">Latency percentiles are the upper bound of the bucket they fall in (25, 50, 100, 250, 500 ms, 1, 2.5, 5 s). Errors and requests are tagged with the business; each error has the request id returned to the client in X-Request-Id.</p>`;
  }

  async function detail() {
    const d = await api(`/platform/health/${tenantId}?minutes=${Math.min(minutes, 360)}`);
    root.innerHTML = `<div class="row between"><h1><a href="#/health">Health</a> › ${esc(d.tenant.name)}</h1>${picker()}</div>
      <section class="card stack">
        ${columns(d.series, 'requests', { label: 'Requests per minute' })}
        ${columns(d.series, 'errors_5xx', { label: 'Server errors per minute', color: 'var(--danger, #dc2626)' })}
        ${columns(d.series, 'avg_ms', { label: 'Average response time', color: 'var(--muted, #64748b)', format: (v) => `${v} ms` })}
      </section>
      <div class="grid-2" style="margin-top:1rem">
        <section class="card"><h3>Routes</h3><div class="table-wrap"><table><thead><tr><th>Route</th><th class="num">Requests</th><th class="num">Errors</th><th class="num">Avg</th><th class="num">Max</th></tr></thead><tbody>
          ${d.routes.map((r) => `<tr><td class="small"><code>${esc(r.route)}</code></td><td class="num">${r.requests}</td><td class="num ${r.errors_5xx ? 'text-danger' : ''}">${r.errors_5xx}</td>
            <td class="num">${ms(r.avg_ms)}</td><td class="num">${ms(r.max_ms)}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">No requests in this window.</td></tr>'}
        </tbody></table></div></section>
        <section class="card"><h3>Registers and sync backlog</h3><div class="table-wrap"><table><thead><tr><th>Register</th><th class="num">Waiting to sync</th><th>Last seen</th></tr></thead><tbody>
          ${d.registers.map((r) => `<tr><td>${esc(r.name)} <span class="muted small">${esc(r.store_name)}</span></td><td class="num ${r.queued_sales ? 'text-warn' : ''}">${r.queued_sales}</td>
            <td class="small">${r.last_seen_at ? fmtDateTime(r.last_seen_at) : 'never'}</td></tr>`).join('')}
        </tbody></table></div></section>
      </div>
      <section class="card" style="margin-top:1rem"><h3>Errors (last 7 days, grouped)</h3>
        ${d.errors.length ? d.errors.map((e) => `<details class="stack" style="margin:.5rem 0"><summary><strong>${esc(e.message)}</strong>
          <span class="muted small"> · ${esc(e.route)} · ${e.status} · ${e.occurrences}× · last ${fmtDateTime(e.last_seen)} · request <code>${esc(e.last_request_id)}</code></span></summary>
          <pre class="small" style="white-space:pre-wrap;overflow:auto;max-height:240px">${esc(e.stack)}</pre></details>`).join('')
          : '<div class="empty">No server errors.</div>'}
      </section>`;
  }

  async function draw() {
    try { await (tenantId ? detail() : list()); } catch (err) { errorToast(err); }
  }
  root.addEventListener('change', (e) => {
    if (e.target.matches('[data-min]')) { minutes = Number(e.target.value); sessionStorage.setItem('healthMinutes', minutes); draw(); }
  });
  await draw();
  const timer = setInterval(() => { if (!root.isConnected) clearInterval(timer); else draw(); }, 30_000);
}
