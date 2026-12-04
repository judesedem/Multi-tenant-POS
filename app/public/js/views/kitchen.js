// US-409: the kitchen display. Tickets appear when a course is sent, oldest
// first; "Done" (bump) tells the floor the food is ready. Tickets can be printed.
import { api } from '../api.js';
import { state } from '../state.js';
import { esc, toast, errorToast } from '../ui.js';
import { serviceStore } from './tables.js';

let timer = null;
export function destroy() {
  clearInterval(timer);
  timer = null;
}

const mins = (t) => Math.max(0, Math.round((Date.now() - new Date(t).getTime()) / 60000));

function ticketHtml(t, printable = false) {
  const late = !printable && t.status === 'new' && mins(t.fired_at) >= 15;
  return `<div class="${printable ? 'receipt' : `kds-ticket ${t.status} ${late ? 'late' : ''}`}">
    <div class="row between"><b class="${printable ? 'big' : 'kds-no'}">#${t.number}</b><b>${esc(t.table_name)}</b></div>
    <div class="small">Course ${t.course} · ${t.guests} guest${t.guests === 1 ? '' : 's'} · ${t.status === 'new' ? `${mins(t.fired_at)} min` : 'done'}</div>
    ${printable ? '<hr>' : ''}
    <ul class="kds-items">${t.items.map((i) => `<li class="${i.status === 'void' ? 'void' : ''}">
      <b>${i.qty} × ${esc(i.name)}</b>${i.status === 'void' ? ' <b>VOID</b>' : ''}
      ${i.modifiers.map((m) => `<div class="small">+ ${esc(m.name)}</div>`).join('')}
      ${i.note ? `<div class="small"><i>${esc(i.note)}</i></div>` : ''}</li>`).join('')}</ul>
    ${printable ? `<hr><div class="small">Sent by ${esc(t.fired_by_name || '')}</div>` : `<div class="row">
      ${t.status === 'new' ? `<button class="btn primary grow" data-done="${t.id}">Done</button>` : `<button class="btn sm grow" data-recall="${t.id}">Recall</button>`}
      <button class="btn sm" data-print="${t.id}" aria-label="Print ticket">Print</button></div>`}
  </div>`;
}

export async function render(root) {
  destroy();
  const store = serviceStore();
  let tickets = [];
  let seen = null;
  root.innerHTML = `
    <div class="row between"><h1>Kitchen <span class="muted small">${esc(store.name)}</span></h1>
      <div class="row"><label class="checkbox"><input type="checkbox" data-autoprint> Print new tickets</label>
        <a class="btn" href="#/tables">Tables</a></div></div>
    <div class="kds" data-new></div>
    <h2 class="small muted" style="margin-top:1.5rem">Recently done</h2>
    <div class="kds done" data-done-list></div>`;
  const $ = (s) => root.querySelector(s);
  const autoKey = `pos.kitchen-autoprint.${state.me.tenant.id}`;
  $('[data-autoprint]').checked = localStorage.getItem(autoKey) === '1';
  $('[data-autoprint]').addEventListener('change', (e) => localStorage.setItem(autoKey, e.target.checked ? '1' : '0'));

  const print = (t) => {
    const area = document.getElementById('print-area');
    area.innerHTML = ticketHtml(t, true);
    window.print();
  };

  async function load() {
    tickets = await api(`/tables/kitchen?store_id=${store.id}`);
    const fresh = tickets.filter((t) => t.status === 'new');
    // Print tickets that arrived since the last refresh, if this screen prints.
    if (seen && $('[data-autoprint]').checked) fresh.filter((t) => !seen.has(t.id)).forEach(print);
    seen = new Set(fresh.map((t) => t.id));
    $('[data-new]').innerHTML = fresh.length ? fresh.map((t) => ticketHtml(t)).join('') : '<div class="card empty">No orders waiting.</div>';
    $('[data-done-list]').innerHTML = tickets.filter((t) => t.status === 'done').map((t) => ticketHtml(t)).join('')
      || '<div class="muted small">Nothing yet.</div>';
  }

  root.addEventListener('click', async (e) => {
    const done = e.target.closest('[data-done]');
    const recall = e.target.closest('[data-recall]');
    const pr = e.target.closest('[data-print]');
    try {
      if (done) { await api(`/tables/kitchen/${done.dataset.done}/done`, { method: 'POST' }); toast('Marked ready', 'ok'); await load(); }
      if (recall) { await api(`/tables/kitchen/${recall.dataset.recall}/recall`, { method: 'POST' }); await load(); }
      if (pr) print(tickets.find((t) => t.id === pr.dataset.print));
    } catch (err) { errorToast(err); }
  });

  await load();
  timer = setInterval(() => load().catch(() => {}), 8000);
}
