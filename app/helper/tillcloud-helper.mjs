#!/usr/bin/env node
// TillCloud hardware helper (US-1005).
//
// Runs on the till's computer and lets the TillCloud web app use local
// hardware with no setup: it finds supported receipt printers (USB and
// network), cash drawers (connected to the printer), customer displays (USB
// serial pole displays, or a second screen showing its display page) and
// barcode scanners (keyboard mode: no driver needed), then prints receipts in
// ESC/POS, opens the drawer and updates the display when the app asks.
//
//   node tillcloud-helper.mjs              start (http://127.0.0.1:9101)
//   HELPER_SIMULATE=1 node tillcloud-helper.mjs   add a demo printer and display (no hardware)
//
// It listens on this computer only (127.0.0.1) and only answers the TillCloud
// web app's origin. Unlisted devices can be added in ~/.tillcloud-helper.json:
//   { "printers": [{ "name": "Bar printer", "host": "192.168.1.50" }, { "name": "USB", "path": "/dev/usb/lp1" }],
//     "displays": [{ "path": "/dev/ttyUSB0" }], "origins": ["https://pos.example.com"] }
// Requires Node.js 18 or later; nothing to install.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERSION = '1.0.0';
// Filled in by the TillCloud server when the helper is downloaded.
const SUPPORTED = /*SUPPORTED_HARDWARE*/[];
const ORIGIN = /*APP_ORIGIN*/'http://localhost:8080';

// ---------------------------------------------------------------- ESC/POS

const ESC = 0x1b;
const GS = 0x1d;
export const CMD = {
  init: [ESC, 0x40],
  codepage437: [ESC, 0x74, 0x00],
  align: (n) => [ESC, 0x61, n],
  bold: (on) => [ESC, 0x45, on ? 1 : 0],
  size: (big) => [GS, 0x21, big ? 0x11 : 0x00],
  feed: (n) => [ESC, 0x64, n],
  cut: [GS, 0x56, 0x41, 0x03],
  // Pulse drawer pin 2 for 50 ms on, 500 ms off: the standard drawer kick.
  drawer: [ESC, 0x70, 0x00, 0x19, 0xfa],
};

/** Printers print one byte per character: accents are removed, other symbols replaced. */
export function toAscii(s) {
  return String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—−]/g, '-').replace(/•/g, '*').replace(/…/g, '...')
    .replace(/₵/g, 'C').replace(/€/g, 'EUR').replace(/£/g, 'GBP').replace(/₦/g, 'N')
    .replace(/[^\x20-\x7e]/g, '?');
}

function wrap(text, width) {
  const out = [];
  let s = text;
  while (s.length > width) {
    let cut = s.lastIndexOf(' ', width);
    if (cut <= 0) cut = width;
    out.push(s.slice(0, cut).trimEnd());
    s = s.slice(cut).replace(/^ /, '');
  }
  out.push(s);
  return out;
}

/**
 * Lays receipt rows out in fixed-width lines. Rows (from the web app):
 * { c, big, bold } centred, { l, r, big } left and right, { t } text, { hr }.
 */
export function layout(doc, columns = 48) {
  const lines = [];
  for (const row of doc) {
    const width = row.big ? Math.floor(columns / 2) : columns;
    if (row.hr) lines.push({ text: '-'.repeat(columns) });
    else if (row.c !== undefined) for (const t of wrap(toAscii(row.c), width)) lines.push({ text: t, align: 1, big: row.big, bold: row.bold || row.big });
    else if (row.l !== undefined) {
      const l = toAscii(row.l);
      const r = toAscii(row.r);
      if (l.length + r.length + 1 <= width) lines.push({ text: l + ' '.repeat(width - l.length - r.length) + r, big: row.big, bold: row.big });
      else {
        for (const t of wrap(l, width)) lines.push({ text: t, big: row.big });
        lines.push({ text: r.padStart(width), big: row.big, bold: row.big });
      }
    } else for (const t of wrap(toAscii(row.t), width)) lines.push({ text: t, bold: row.bold });
  }
  return lines;
}

export function encodeReceipt(doc, { columns = 48, openDrawer = false } = {}) {
  const bytes = [...CMD.init, ...CMD.codepage437];
  if (openDrawer) bytes.push(...CMD.drawer);
  for (const line of layout(doc, columns)) {
    bytes.push(...CMD.align(line.align || 0), ...CMD.bold(line.bold), ...CMD.size(line.big), ...Buffer.from(line.text + '\n', 'latin1'));
  }
  bytes.push(...CMD.align(0), ...CMD.bold(false), ...CMD.size(false), ...CMD.feed(4), ...CMD.cut);
  return Buffer.from(bytes);
}

export function preview(doc, columns = 48) {
  return layout(doc, columns).map((l) => (l.align === 1 ? l.text.padStart(Math.floor((columns + l.text.length) / 2)) : l.text)).join('\n');
}

export function testPageDoc(device, info = {}) {
  const cols = device.columns || 48;
  return [
    { c: 'TillCloud test print', big: true },
    { c: info.business || '' },
    { hr: true },
    { l: 'Printer', r: device.model || device.name },
    { l: 'Connection', r: device.connection },
    { l: 'Paper', r: `${device.paper_mm || 80} mm, ${cols} columns` },
    { l: 'Register', r: info.register || '-' },
    { l: 'Printed', r: new Date().toISOString().slice(0, 16).replace('T', ' ') },
    { l: 'Helper', r: `v${VERSION}` },
    { hr: true },
    { t: '0123456789'.repeat(Math.ceil(cols / 10)).slice(0, cols) },
    { t: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz' },
    { l: 'Left', r: 'Right' },
    { c: 'Centred', bold: true },
    { hr: true },
    { c: 'If you can read this, receipts will print.' },
  ];
}

/** Two lines of 20 characters for an ESC/POS pole display. */
export function encodeDisplay(lines) {
  const [a = '', b = ''] = lines.map((l) => toAscii(l).slice(0, 20).padEnd(20));
  return Buffer.from([...CMD.init, 0x0c, ...Buffer.from(a + b, 'latin1')]);
}

// ---------------------------------------------------------------- detection

function read(p) { try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; } }
function list(p) { try { return fs.readdirSync(p); } catch { return []; } }

/** The USB vendor, product and names of the device a /sys class entry belongs to. */
function usbInfo(classEntry) {
  let dir;
  try { dir = fs.realpathSync(path.join(classEntry, 'device')); } catch { return null; }
  for (let i = 0; i < 6 && dir && dir !== '/'; i++, dir = path.dirname(dir)) {
    const vendor = read(path.join(dir, 'idVendor'));
    if (vendor) return { vendor, product: read(path.join(dir, 'idProduct')), name: [read(path.join(dir, 'manufacturer')), read(path.join(dir, 'product'))].filter(Boolean).join(' ') };
  }
  return null;
}

const matchUsb = (supported, vendor, kind) => supported.find((h) => h.kind === kind && h.usb_vendors.includes(String(vendor).toLowerCase())) || null;
const generic = (supported, kind, re) => supported.find((h) => h.kind === kind && re.test(h.name)) || null;

/**
 * Finds connected devices. Linux: USB printers (/dev/usb/lp*), USB serial pole
 * displays (/dev/ttyUSB*, /dev/ttyACM*) and USB scanners, identified by their
 * vendor id; on every system: network printers from discovery and the config file.
 */
export function detectDevices({ sysRoot = '/sys', devRoot = '/dev', supported = SUPPORTED, config = {}, network = [], simulate = false } = {}) {
  const devices = [];
  for (const lp of list(path.join(sysRoot, 'class/usbmisc')).filter((n) => /^lp\d+$/.test(n)).sort()) {
    const usb = usbInfo(path.join(sysRoot, 'class/usbmisc', lp)) || {};
    const model = matchUsb(supported, usb.vendor, 'printer');
    const fallback = generic(supported, 'printer', /58 mm/);
    devices.push({ id: `usb:${lp}`, kind: 'printer', name: usb.name || `USB printer ${lp}`, model: model?.name || fallback?.name || 'ESC/POS printer',
      connection: 'USB', path: path.join(devRoot, 'usb', lp), usb: usb.vendor ? `${usb.vendor}:${usb.product}` : null,
      supported: Boolean(model), columns: (model || fallback)?.columns || 48, paper_mm: (model || fallback)?.paper_mm || 80 });
  }
  for (const tty of list(path.join(sysRoot, 'class/tty')).filter((n) => /^tty(USB|ACM)\d+$/.test(n)).sort()) {
    const usb = usbInfo(path.join(sysRoot, 'class/tty', tty));
    const model = usb && matchUsb(supported, usb.vendor, 'display');
    if (model) devices.push({ id: `serial:${tty}`, kind: 'display', name: usb.name || tty, model: model.name, connection: 'USB serial', path: path.join(devRoot, tty), usb: `${usb.vendor}:${usb.product}`, supported: true });
  }
  for (const dev of list(path.join(sysRoot, 'bus/usb/devices'))) {
    const vendor = read(path.join(sysRoot, 'bus/usb/devices', dev, 'idVendor'));
    const model = vendor && matchUsb(supported, vendor, 'scanner');
    if (model) {
      const name = [read(path.join(sysRoot, 'bus/usb/devices', dev, 'manufacturer')), read(path.join(sysRoot, 'bus/usb/devices', dev, 'product'))].filter(Boolean).join(' ');
      devices.push({ id: `hid:${dev}`, kind: 'scanner', name: name || 'Barcode scanner', model: model.name, connection: 'USB (keyboard mode)', supported: true });
    }
  }
  const netModel = generic(supported, 'printer', /network/i);
  for (const p of [...network, ...(config.printers || []).filter((x) => x.host)]) {
    devices.push({ id: `net:${p.host}:${p.port || 9100}`, kind: 'printer', name: p.name || `Network printer ${p.host}`, model: netModel?.name || 'ESC/POS network printer',
      connection: 'Network', host: p.host, port: p.port || 9100, supported: true, columns: p.columns || 48, paper_mm: 80 });
  }
  for (const p of (config.printers || []).filter((x) => x.path)) {
    devices.push({ id: `path:${p.path}`, kind: 'printer', name: p.name || p.path, model: 'ESC/POS printer (configured)', connection: 'Configured', path: p.path, supported: false, columns: p.columns || 48, paper_mm: 80 });
  }
  for (const d of config.displays || []) {
    devices.push({ id: `serial:${d.path}`, kind: 'display', name: d.name || d.path, model: 'ESC/POS pole display (configured)', connection: 'Serial', path: d.path, supported: false });
  }
  if (simulate) {
    devices.push({ id: 'sim:printer', kind: 'printer', name: 'Demo printer', model: 'Simulated 80 mm ESC/POS printer', connection: 'Simulated', supported: true, columns: 48, paper_mm: 80 });
    devices.push({ id: 'sim:display', kind: 'display', name: 'Demo pole display', model: 'Simulated 2 x 20 display', connection: 'Simulated', supported: true });
  }
  // A drawer cannot be detected: it hangs off the printer's kick port.
  for (const p of devices.filter((d) => d.kind === 'printer')) p.drawer = true;
  return devices;
}

/** Looks for printers answering on port 9100 on this computer's local networks. */
export async function discoverNetwork({ port = 9100, timeoutMs = 300, hosts = null } = {}) {
  if (!hosts) {
    hosts = [];
    for (const addrs of Object.values(os.networkInterfaces())) {
      for (const a of addrs || []) {
        if (a.family !== 'IPv4' || a.internal || !/^(10|172\.(1[6-9]|2\d|3[01])|192\.168)\./.test(a.address)) continue;
        const prefix = a.address.split('.').slice(0, 3).join('.');
        for (let i = 1; i < 255; i++) if (`${prefix}.${i}` !== a.address) hosts.push(`${prefix}.${i}`);
      }
    }
  }
  const found = [];
  const probe = (host) => new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok) => { s.destroy(); if (ok) found.push({ host, port }); resolve(); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
  for (let i = 0; i < hosts.length; i += 64) await Promise.all(hosts.slice(i, i + 64).map(probe));
  return found;
}

// ---------------------------------------------------------------- output

async function send(device, bytes, sim) {
  if (device.connection === 'Simulated') { sim.push({ device: device.id, bytes, at: new Date().toISOString() }); return; }
  if (device.host) {
    await new Promise((resolve, reject) => {
      const s = net.connect({ host: device.host, port: device.port || 9100 });
      s.setTimeout(5000, () => { s.destroy(); reject(new Error(`${device.name} did not answer`)); });
      s.once('error', (err) => reject(new Error(`${device.name}: ${err.code || err.message}`)));
      s.once('connect', () => s.end(bytes, resolve));
    });
    return;
  }
  await fs.promises.writeFile(device.path, bytes).catch((err) => {
    throw new Error(err.code === 'EACCES' ? `No permission to use ${device.path}: add this user to the "lp" (printers) or "dialout" (displays) group`
      : `${device.name}: ${err.code || err.message}`);
  });
}

// ---------------------------------------------------------------- server

const DISPLAY_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Customer display</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><style>
html,body{margin:0;height:100%;background:#0b1f33;color:#fff;font-family:system-ui,sans-serif}
main{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4vh;text-align:center;padding:4vw}
#a{font-size:6vw}#b{font-size:9vw;font-weight:700}</style></head>
<body><main><div id="a">Welcome</div><div id="b"></div></main><script>
const es = new EventSource('/display/events');
es.onmessage = (e) => { const l = JSON.parse(e.data); document.getElementById('a').textContent = l[0] || ''; document.getElementById('b').textContent = l[1] || ''; };
</script></body></html>`;

/**
 * The helper's HTTP API, for the TillCloud web app in the same computer's browser.
 * Options are for tests and the config file; the defaults are for real use.
 */
export function createHelper({ supported = SUPPORTED, origins = [ORIGIN], detect = {}, simulate = process.env.HELPER_SIMULATE === '1' } = {}) {
  const state = { devices: [], network: [], display: ['Welcome', ''], listeners: new Set(), printed: [] };
  const allowed = new Set(origins.map((o) => o.replace(/\/+$/, '')));
  const rescan = () => { state.devices = detectDevices({ supported, simulate, network: state.network, ...detect }); return state.devices; };
  rescan();

  const json = (res, status, body, origin) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}) });
    res.end(JSON.stringify(body));
  };
  const body = (req) => new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 1_000_000) { reject(new Error('Too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new Error('Not JSON')); } });
  });
  const device = (id, kind) => state.devices.find((d) => d.id === id && d.kind === kind) || state.devices.find((d) => !id && d.kind === kind);
  const pushDisplay = async (lines) => {
    state.display = lines;
    for (const res of state.listeners) res.write(`data: ${JSON.stringify(lines)}\n\n`);
    const pole = state.devices.find((d) => d.kind === 'display');
    if (pole) await send(pole, encodeDisplay(lines), state.printed);
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const origin = req.headers.origin;
    // Only the TillCloud web app may use the hardware; other web pages are refused.
    if (origin && !allowed.has(origin)) return json(res, 403, { error: 'This website may not use the till hardware' });
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '', 'Access-Control-Allow-Methods': 'GET, POST',
        'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Private-Network': 'true', 'Access-Control-Max-Age': '600', Vary: 'Origin' });
      return res.end();
    }
    try {
      if (req.method === 'GET' && url.pathname === '/status') {
        return json(res, 200, { version: VERSION, devices: state.devices.map(({ path: _p, ...d }) => d), display_url: `http://127.0.0.1:${server.address().port}/display` }, origin);
      }
      if (req.method === 'GET' && url.pathname === '/display') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(DISPLAY_PAGE); }
      if (req.method === 'GET' && url.pathname === '/display/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write(`data: ${JSON.stringify(state.display)}\n\n`);
        state.listeners.add(res);
        req.on('close', () => state.listeners.delete(res));
        return;
      }
      if (req.method !== 'POST') return json(res, 404, { error: 'Not found' }, origin);
      // Writes need the web app's origin: a browser always sends it, so no other page can print.
      if (!origin) return json(res, 403, { error: 'Origin required' });
      const b = await body(req);
      if (url.pathname === '/rescan') {
        if (b.network) state.network = await discoverNetwork(b.hosts ? { hosts: b.hosts, port: b.port } : {});
        return json(res, 200, { devices: rescan().map(({ path: _p, ...d }) => d) }, origin);
      }
      if (url.pathname === '/display') {
        await pushDisplay((Array.isArray(b.lines) ? b.lines : []).slice(0, 2).map((l) => String(l ?? '').slice(0, 60)));
        return json(res, 200, { ok: true }, origin);
      }
      const printer = device(b.printer, 'printer');
      if (!printer) return json(res, 404, { error: 'No receipt printer found' }, origin);
      if (url.pathname === '/print') {
        if (!Array.isArray(b.doc) || b.doc.length > 500) return json(res, 400, { error: 'doc must be a list of receipt rows' }, origin);
        const bytes = encodeReceipt(b.doc, { columns: printer.columns, openDrawer: Boolean(b.open_drawer) });
        await send(printer, bytes, state.printed);
        return json(res, 200, { ok: true, printer: printer.id, bytes: bytes.length }, origin);
      }
      if (url.pathname === '/test-print') {
        const bytes = encodeReceipt(testPageDoc(printer, b.info || {}), { columns: printer.columns });
        await send(printer, bytes, state.printed);
        return json(res, 200, { ok: true, printer: printer.id, model: printer.model, bytes: bytes.length }, origin);
      }
      if (url.pathname === '/drawer') {
        await send(printer, Buffer.from(CMD.drawer), state.printed);
        return json(res, 200, { ok: true, printer: printer.id }, origin);
      }
      return json(res, 404, { error: 'Not found' }, origin);
    } catch (err) {
      return json(res, 502, { error: err.message }, origin);
    }
  });
  return { server, state, rescan };
}

// ---------------------------------------------------------------- main

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cfgPath = path.join(os.homedir(), '.tillcloud-helper.json');
  let config = {};
  try { config = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (err) { if (err.code !== 'ENOENT') console.warn(`[helper] ignoring ${cfgPath}: ${err.message}`); }
  const port = Number(process.env.HELPER_PORT || 9101);
  const helper = createHelper({ origins: [ORIGIN, ...(config.origins || []), ...(process.env.TILLCLOUD_ORIGINS || '').split(',').filter(Boolean)], detect: { config } });
  helper.server.listen(port, '127.0.0.1', () => {
    console.log(`[helper] TillCloud hardware helper v${VERSION} on http://127.0.0.1:${port} for ${ORIGIN}`);
    for (const d of helper.state.devices) console.log(`[helper]   ${d.kind}: ${d.model} (${d.connection})`);
    console.log(`[helper]   customer display page: http://127.0.0.1:${port}/display`);
  });
  // Network printers are found in the background, and USB devices re-checked every 10 s (plug in, it appears).
  if (process.env.HELPER_DISCOVER !== '0') discoverNetwork().then((found) => { helper.state.network = found; helper.rescan(); if (found.length) console.log(`[helper] network printers: ${found.map((f) => f.host).join(', ')}`); });
  setInterval(() => helper.rescan(), 10_000).unref();
}
