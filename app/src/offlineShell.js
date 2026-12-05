// TE-06: serves the service worker (public/sw.js) with the list of app-shell
// files to keep for offline use and a version that changes with their content.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SHELL_DIRS = ['js', 'css', 'shared'];
const SHELL_EXT = /\.(js|css|html|svg|png|ico|woff2?)$/;

function walk(dir, base, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, base, out);
    else if (SHELL_EXT.test(entry.name)) out.push(full);
  }
  return out;
}

/** The files a till needs to open offline, as URL paths, and their combined hash. */
export function shellManifest(publicDir) {
  const files = [path.join(publicDir, 'index.html')];
  for (const d of SHELL_DIRS) {
    const dir = path.join(publicDir, d);
    if (fs.existsSync(dir)) walk(dir, publicDir, files);
  }
  const hash = crypto.createHash('sha256');
  const urls = [];
  for (const f of files.sort()) {
    const rel = `/${path.relative(publicDir, f).split(path.sep).join('/')}`;
    urls.push(rel);
    hash.update(rel).update('\0').update(fs.readFileSync(f));
  }
  return { urls, version: hash.digest('hex').slice(0, 16) };
}

/** Express handler for GET /sw.js. */
export function serviceWorker(publicDir) {
  let body = null;
  return (_req, res) => {
    if (!body) {
      const { urls, version } = shellManifest(publicDir);
      body = fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8')
        .replace("'__VERSION__'", JSON.stringify(version))
        .replace('__PRECACHE__', JSON.stringify(urls));
    }
    res.set('Content-Type', 'text/javascript; charset=utf-8');
    // Browsers check for a new worker on every load; never serve a stale one.
    res.set('Cache-Control', 'no-cache');
    res.set('Service-Worker-Allowed', '/');
    res.send(body);
  };
}
