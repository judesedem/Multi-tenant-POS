// Background jobs (docs/failure-analysis.md, F2).
//
// Every job runs inside runAsJob, so its privileged queries use the job pool
// and never the connections that sign-in, idempotency keys and checkout need.
import { runAsJob } from './db.js';

const timers = new Set();

/** Runs one job now, as a job, logging (never throwing) a failure. */
export function runJob(name, fn) {
  return runAsJob(async () => {
    try {
      return await fn();
    } catch (err) {
      console.error(`[jobs] ${name} failed`, err);
      return undefined;
    }
  });
}

/** Runs fn every intervalMs (and once at start when runNow). */
export function every(name, intervalMs, fn, { runNow = false } = {}) {
  const tick = () => runJob(name, fn);
  if (runNow) tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  timers.add(timer);
  return timer;
}

/** Stops every scheduled job (on shutdown). */
export function stopJobs() {
  for (const t of timers) clearInterval(t);
  timers.clear();
}
