// US-1305: the in-app help panel. Opens on the current screen's articles,
// searches the whole help centre, and shows an article. Any element with
// data-help="<slug>" opens that article (context links on key screens).
import { api } from './api.js';
import { esc, modal } from './ui.js';

/** Light markdown, escaped first: ## headings, - lists, **bold**, `code`, paragraphs. */
export function renderMarkdown(src) {
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`(.+?)`/g, '<code>$1</code>');
  const out = [];
  let list = null;
  for (const raw of String(src).split('\n')) {
    const line = raw.trimEnd();
    if (/^- /.test(line)) { (list ||= []).push(`<li>${inline(line.slice(2))}</li>`); continue; }
    if (list) { out.push(`<ul>${list.join('')}</ul>`); list = null; }
    if (/^## /.test(line)) out.push(`<h3>${inline(line.slice(3))}</h3>`);
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  if (list) out.push(`<ul>${list.join('')}</ul>`);
  return out.join('');
}

export const helpLink = (slug, text = 'Help') => `<a href="#" class="help-link" data-help="${esc(slug)}" title="Help: ${esc(text)}">? ${esc(text)}</a>`;

export function openHelp({ context = '', slug = '' } = {}) {
  const { el } = modal({
    title: 'Help',
    wide: true,
    body: `<form data-search class="row"><input type="search" name="q" class="grow" placeholder="Search help, e.g. refund, stock count, VAT" aria-label="Search help">
        <button class="btn">Search</button></form>
      <div data-out class="help-body" aria-live="polite"><div class="empty">Loading…</div></div>`,
  });
  const out = el.querySelector('[data-out]');
  const list = (rows, heading, q = '') => {
    out.innerHTML = `${heading ? `<h3>${esc(heading)}</h3>` : ''}${rows.length ? `<ul class="help-list">${rows.map((a) => `<li><a href="#" data-open="${esc(a.slug)}"><b>${esc(a.title)}</b></a>
      <div class="muted small">${a.snippet ? renderMarkdown(a.snippet).replace(/<\/?p>/g, '') : esc(a.summary)}</div></li>`).join('')}</ul>`
      : `<div class="empty">Nothing found${q ? ` for “${esc(q)}”` : ''}. Try fewer or different words.</div>`}
      ${heading !== 'All help articles' ? '<p><a href="#" data-all>Browse all articles</a></p>' : ''}`;
  };
  let current = '';
  const show = async (s) => {
    current = s;
    try {
      const a = await api(`/help/${encodeURIComponent(s)}`);
      out.innerHTML = `<p><a href="#" data-back>← Back</a></p><h2>${esc(a.title)}</h2><p class="muted">${esc(a.summary)}</p>${renderMarkdown(a.body)}
        <div class="row help-feedback" data-fb><span class="muted small">Was this helpful?</span><button class="btn sm" data-yes>Yes</button><button class="btn sm" data-no>No</button></div>
        ${a.related.length ? `<h3>Related</h3><ul class="help-list">${a.related.map((r) => `<li><a href="#" data-open="${esc(r.slug)}">${esc(r.title)}</a></li>`).join('')}</ul>` : ''}`;
      out.scrollTop = 0;
    } catch {
      out.innerHTML = '<div class="empty">That article is not available.</div>';
    }
  };
  const home = async () => {
    const rows = context ? await api(`/help?context=${encodeURIComponent(context)}`) : [];
    if (rows.length) list(rows, 'Help for this screen');
    else list(await api('/help'), 'All help articles');
  };
  el.querySelector('[data-search]').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = e.target.q.value.trim();
    if (!q) return home();
    list(await api(`/help?q=${encodeURIComponent(q)}&context=${encodeURIComponent(context)}`), `Results for “${q}”`, q);
  });
  out.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-open],[data-back],[data-all],[data-yes],[data-no]');
    if (!a) return;
    e.preventDefault();
    if (a.dataset.open) show(a.dataset.open);
    else if (a.hasAttribute('data-back')) home();
    else if (a.hasAttribute('data-all')) list(await api('/help'), 'All help articles');
    else {
      await api(`/help/${encodeURIComponent(current)}/feedback`, { method: 'POST', body: { helpful: a.hasAttribute('data-yes') } }).catch(() => {});
      out.querySelector('[data-fb]').innerHTML = '<span class="muted small">Thanks for the feedback.</span>';
    }
  });
  if (slug) show(slug); else home();
}
