// US-905: zero-downtime releases. The load balancer only sends traffic to an
// instance whose readiness check passes: the database answers, every migration
// in this build is applied, and the instance is not shutting down. On SIGTERM
// the instance reports not ready at once, keeps serving what it already has,
// waits for in-flight requests to finish, then exits.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adminPool } from './db.js';

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
export const lifecycle = { draining: false, inFlight: 0, startedAt: new Date(), version: process.env.APP_VERSION || 'dev' };

/** Counts requests in progress (for draining). */
export function trackInFlight(_req, res, next) {
  lifecycle.inFlight++;
  let done = false;
  const end = () => { if (!done) { done = true; lifecycle.inFlight--; } };
  res.on('finish', end);
  res.on('close', end);
  next();
}

let expected = null;
async function expectedMigrations() {
  expected ||= (await fs.readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
  return expected;
}

/** Readiness: 200 only when this instance can take traffic. */
export async function readiness() {
  const checks = { draining: !lifecycle.draining };
  try {
    await adminPool.query('SELECT 1');
    checks.database = true;
    const applied = new Set((await adminPool.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const missing = (await expectedMigrations()).filter((f) => !applied.has(f));
    checks.migrations = missing.length === 0;
    if (missing.length) checks.missing_migrations = missing;
  } catch (err) {
    checks.database = false;
    checks.error = err.message;
  }
  const ready = checks.draining && checks.database && checks.migrations;
  return { ready, status: ready ? 'ready' : 'not_ready', version: lifecycle.version, in_flight: lifecycle.inFlight,
    started_at: lifecycle.startedAt.toISOString(), checks };
}

/**
 * Graceful shutdown: stop being ready, stop accepting new connections, let
 * in-flight requests finish (up to `graceMs`), run `beforeExit`, then resolve.
 * Idle keep-alive connections are closed so the process can end.
 */
export async function drain(server, { graceMs = 25_000, beforeExit = async () => {} } = {}) {
  if (lifecycle.draining) return;
  lifecycle.draining = true;
  console.log(`[lifecycle] draining: ${lifecycle.inFlight} request(s) in flight`);
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeIdleConnections?.();
  const deadline = Date.now() + graceMs;
  while (lifecycle.inFlight > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    server.closeIdleConnections?.();
  }
  if (lifecycle.inFlight > 0) {
    console.warn(`[lifecycle] ${lifecycle.inFlight} request(s) still running after ${graceMs} ms; closing anyway`);
    server.closeAllConnections?.();
  }
  await Promise.race([closed, new Promise((r) => setTimeout(r, 2000))]);
  await beforeExit();
  console.log('[lifecycle] stopped cleanly');
}
