// US-1305: platform console → Help centre. Write and publish the articles
// tenants see in the in-app help, choose the screens they belong to, and see
// which ones are read and found helpful.
import { api } from '../api.js';
import { renderMarkdown } from '../help.js';
import { esc, toast, errorToast, fmtDateTime, confirmDialog } from '../ui.js';

export async function render(root) {
  let data = await api('/platform/help');
  const draw = () => {
    root.innerHTML = `
      <div class="row between"><h1>Help centre</h1><button class="btn primary" data-new>New article</button></div>
      <div class="table-wrap"><table><thead><tr><th>Article</th><th>Screens</th><th class="num">Views</th><th class="num">Helpful</th><th>Updated</th><th></th></tr></thead>
        <tbody>${data.articles.map((a) => `<tr><td><b>${esc(a.title)}</b>${a.published ? '' : ' <span class="badge">Draft</span>'}<div class="muted small">${esc(a.summary)}</div></td>
          <td class="small">${a.contexts.map(esc).join(', ') || '—'}</td><td class="num">${a.views}</td>
          <td class="num">${a.helpful_yes + a.helpful_no ? `${Math.round((100 * a.helpful_yes) / (a.helpful_yes + a.helpful_no))}% <span class="muted small">of ${a.helpful_yes + a.helpful_no}</span>` : '—'}</td>
          <td class="nowrap small">${fmtDateTime(a.updated_at)}<div class="muted">${esc(a.updated_by)}</div></td>
          <td><button class="btn sm" data-edit="${esc(a.slug)}">Edit</button></td></tr>`).join('')}</tbody></table></div>`;
    root.querySelector('[data-new]').addEventListener('click', () => edit(null));
    root.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => edit(data.articles.find((a) => a.slug === b.dataset.edit))));
  };
  const edit = (a) => {
    root.innerHTML = `<p><a href="#" data-back>← All articles</a></p><h1>${a ? 'Edit article' : 'New article'}</h1>
      <form data-f class="grid-2">
        <div class="stack">
          <label class="field"><span>Title</span><input name="title" required maxlength="120" value="${esc(a?.title || '')}"></label>
          <label class="field"><span>Slug (link name)</span><input name="slug" required pattern="[a-z0-9][a-z0-9-]{1,80}" value="${esc(a?.slug || '')}"></label>
          <label class="field"><span>Summary</span><input name="summary" maxlength="240" value="${esc(a?.summary || '')}"></label>
          <label class="field"><span>Article</span><textarea name="body" rows="16" required>${esc(a?.body || '## Heading\nText.\n\n- A list item')}</textarea></label>
          <p class="muted small">## for headings, - for lists, **bold** and \`code\`.</p>
          <fieldset class="field"><legend>Show on these screens</legend><div class="row" style="flex-wrap:wrap">
            ${data.contexts.map((c) => `<label class="checkbox"><input type="checkbox" name="ctx" value="${c}" ${a?.contexts.includes(c) ? 'checked' : ''}> ${c}</label>`).join('')}</div></fieldset>
          <label class="checkbox"><input type="checkbox" name="published" ${a?.published === false ? '' : 'checked'}> Published</label>
          <p class="error" data-err></p>
          <div class="row"><button class="btn primary">Save</button>${a ? '<button class="btn danger" type="button" data-del>Delete</button>' : ''}</div>
        </div>
        <div class="card"><h3>Preview</h3><div data-preview></div></div>
      </form>`;
    const f = root.querySelector('[data-f]');
    const preview = () => { root.querySelector('[data-preview]').innerHTML = `<h2>${esc(f.title.value)}</h2><p class="muted">${esc(f.summary.value)}</p>${renderMarkdown(f.body.value)}`; };
    f.addEventListener('input', preview);
    preview();
    root.querySelector('[data-back]').addEventListener('click', (e) => { e.preventDefault(); draw(); });
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = { slug: f.slug.value, title: f.title.value, summary: f.summary.value, body: f.body.value, published: f.published.checked,
        contexts: [...f.querySelectorAll('[name=ctx]:checked')].map((x) => x.value) };
      try {
        await api(a ? `/platform/help/${encodeURIComponent(a.slug)}` : '/platform/help', { method: a ? 'PUT' : 'POST', body });
        toast('Article saved', 'ok');
        data = await api('/platform/help');
        draw();
      } catch (err) { root.querySelector('[data-err]').textContent = err.message; }
    });
    root.querySelector('[data-del]')?.addEventListener('click', async () => {
      if (!(await confirmDialog('Delete article', `Delete "${a.title}"? Links to it will stop working.`, { confirmText: 'Delete', danger: true }))) return;
      try { await api(`/platform/help/${encodeURIComponent(a.slug)}`, { method: 'DELETE' }); data = await api('/platform/help'); draw(); } catch (err) { errorToast(err); }
    });
  };
  draw();
}
