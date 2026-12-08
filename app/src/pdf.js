// A small PDF writer for report attachments (US-805): a title, a few lines of
// text and a table, paged on A4 landscape, in the built-in Helvetica and
// Courier fonts. No dependency; text outside Latin-1 is replaced with '?'.

const A4 = [595, 842];
const MARGIN = 40;

const latin1 = (s) => String(s ?? '').replace(/[–—]/g, '-').replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
  .replace(/[^\x20-\x7e\xa0-\xff]/g, '?');
const esc = (s) => latin1(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

/**
 * doc: { title, lines: [string], columns: [{ key, label, align }], rows: [{}], footer }
 * Returns a Buffer holding the PDF.
 */
export function pdfReport({ title, lines = [], columns = [], rows = [], footer = '', portrait = false }) {
  const [W, H] = portrait ? A4 : [A4[1], A4[0]];
  // Monospaced table: each column as wide as its longest cell, shrunk to fit.
  const cells = rows.map((r) => columns.map((c) => latin1(r[c.key] ?? '')));
  let widths = columns.map((c, i) => Math.max(latin1(c.label).length, ...cells.map((r) => r[i].length), 1));
  const usable = W - 2 * MARGIN;
  let size = 9;
  const charW = (sz) => sz * 0.6; // Courier advance width
  const total = () => widths.reduce((s, w) => s + w, 0) + 2 * (widths.length - 1);
  while (total() * charW(size) > usable && size > 6) size -= 0.5;
  if (total() * charW(size) > usable) {
    // Still too wide: cap the widest (text) columns.
    const max = Math.floor(usable / charW(size)) - 2 * (widths.length - 1);
    while (widths.reduce((s, w) => s + w, 0) > max) {
      const i = widths.indexOf(Math.max(...widths));
      widths[i] -= 1;
    }
  }
  const fit = (s, w, align) => {
    const t = s.length > w ? `${s.slice(0, Math.max(0, w - 1))}~` : s;
    return align === 'right' ? t.padStart(w) : t.padEnd(w);
  };
  const line = (vals) => vals.map((v, i) => fit(v, widths[i], columns[i].align)).join('  ');
  const header = line(columns.map((c) => latin1(c.label)));
  const rule = '-'.repeat(header.length);
  const lead = size + 3;

  const pages = [];
  let ops = [];
  let y = H - MARGIN;
  const text = (font, sz, x, yy, s) => ops.push(`BT /${font} ${sz} Tf ${x} ${yy} Td (${esc(s)}) Tj ET`);
  const newPage = (first) => {
    if (ops.length) pages.push(ops);
    ops = [];
    y = H - MARGIN;
    if (first) {
      text('F2', 16, MARGIN, y - 12, title);
      y -= 34;
      for (const l of lines) { text('F1', 10, MARGIN, y, l); y -= 14; }
      y -= 6;
    } else {
      text('F1', 8, MARGIN, y, `${title} (continued)`);
      y -= 18;
    }
    text('F3', size, MARGIN, y, header); y -= lead;
    text('F3', size, MARGIN, y, rule); y -= lead;
  };
  newPage(true);
  cells.forEach((r, i) => {
    if (y < MARGIN + 30) newPage(false);
    // The last row of a table with a total gets a rule above it.
    if (rows[i]._total) { text('F3', size, MARGIN, y, rule); y -= lead; }
    text('F3', size, MARGIN, y, line(r));
    y -= lead;
  });
  if (!rows.length) { text('F1', 10, MARGIN, y, 'No sales in this period.'); y -= 14; }
  pages.push(ops);

  // Assemble: catalog, pages, fonts, then one page + content stream each.
  const objs = [];
  const add = (body) => { objs.push(body); return objs.length; };
  const catalog = add(null);
  const pagesObj = add(null);
  const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const f3 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>');
  const kids = [];
  pages.forEach((p, i) => {
    const foot = `BT /F1 8 Tf ${MARGIN} 20 Td (${esc(`${footer}${footer ? '   ' : ''}Page ${i + 1} of ${pages.length}`)}) Tj ET`;
    const stream = [...p, foot].join('\n');
    const content = add(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${W} ${H}] /Contents ${content} 0 R `
      + `/Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R /F3 ${f3} 0 R >> >> >>`));
  });
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;

  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets = [];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
