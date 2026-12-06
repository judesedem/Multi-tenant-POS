// Background jobs (docs/failure-analysis.md, F2 and F4).
//
// F2: every job runs inside runAsJob, so its privileged queries use the job
// pool and never the connections that sign-in, idempotency keys and checkout
// need.
//
// F4: every app instance schedules every job, and during a blue/green release
// both colours do. Two guards stop work being done twice:
//  - a run is skipped while the previous run of the same job is still going
//    in this process (a 5-second job whose run takes 30 seconds no longer
//    piles up);
//  - a singleton job (the default) only runs where it holds the job's lease
//    in job_leases. The lease is taken in one statement, renewed while the
//    job runs and released when it ends, so no connection is held meanwhile.
//    Jobs that already share work out safely row by row (SKIP LOCKED or
//    leases on each row) pass singleton: false and run on every instance.
import os from 'node:os';
import crypto from 'node:crypto';
import { adminPool, runAsJob } from './db.js';

/** This process, as named in job_leases. */
export const holder = `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;
const LEASE_MS = 120_000;
const running = new Set();
const timers = new Set();
export const jobStats = new Map(); // name -> { runs, failed, skippedRunning, skippedElsewhere }

function stat(name) {
  if (!jobStats.has(name)) jobStats.set(name, { runs: 0, failed: 0, skippedRunning: 0, skippedElsewhere: 0 });
  return jobStats.get(name);
}

async function acquire(name, leaseMs) {
  return (await adminPool.query(
    `INSERT INTO job_leases (name, holder, lease_until, started_at, finished_at)
     VALUES ($1, $2, now() + make_interval(secs => $3), now(), NULL)
     ON CONFLICT (name) DO UPDATE SET holder = EXCLUDED.holder, lease_until = EXCLUDED.lease_until, started_at = now(), finished_at = NULL
      WHERE job_leases.lease_until < now() OR job_leases.holder = EXCLUDED.holder
     RETURNING name`, [name, holder, leaseMs / 1000])).rowCount === 1;
}

/**
 * Runs one job now, as a job, logging (never throwing) a failure. Returns the
 * job's result, or undefined when it failed or was skipped.
 */
export function runJob(name, fn, { singleton = false, leaseMs = LEASE_MS } = {}) {
  const s = stat(name);
  if (running.has(name)) {
    s.skippedRunning++;
    return Promise.resolve(undefined);
  }
  running.add(name);
  return runAsJob(async () => {
    let leased = false;
    let renew = null;
    let error = '';
    try {
      if (singleton) {
        leased = await acquire(name, leaseMs);
        if (!leased) {
          s.skippedElsewhere++;
          return undefined;
        }
        renew = setInterval(() => {
          runAsJob(() => adminPool.query(
            'UPDATE job_leases SET lease_until = now() + make_interval(secs => $3) WHERE name = $1 AND holder = $2',
            [name, holder, leaseMs / 1000])).catch((err) => console.error(`[jobs] ${name}: lease renewal failed`, err.message));
        }, Math.max(100, Math.floor(leaseMs / 3)));
        renew.unref();
      }
      s.runs++;
      return await fn();
    } catch (err) {
      s.failed++;
      error = String(err?.message || err).slice(0, 500);
      console.error(`[jobs] ${name} failed`, err);
      return undefined;
    } finally {
      clearInterval(renew);
      if (leased) {
        await adminPool.query(
          'UPDATE job_leases SET lease_until = now(), finished_at = now(), last_error = $3 WHERE name = $1 AND holder = $2',
          [name, holder, error]).catch((err) => console.error(`[jobs] ${name}: lease release failed`, err.message));
      }
      running.delete(name);
    }
  });
}

/** Runs fn every intervalMs (and once at start when runNow). Singleton unless told otherwise. */
export function every(name, intervalMs, fn, { runNow = false, singleton = true } = {}) {
  const tick = () => runJob(name, fn, { singleton });
  if (runNow) tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  timers.add(timer);
  return timer;
}

/** Stops every scheduled job (on shutdown). Runs in progress finish. */
export function stopJobs() {
  for (const t of timers) clearInterval(t);
  timers.clear();
}
