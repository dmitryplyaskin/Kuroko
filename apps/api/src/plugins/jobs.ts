import type { Database } from 'bun:sqlite';
import type { JsonValue } from '@kuroko/contracts/llm';
import type { PluginAccountContext, ServerPluginActivation } from '@kuroko/plugin-sdk/server';
import { randomUUID } from 'node:crypto';
import { pluginJson } from './data';
import { deadline } from './deadline';

type Job = { id: number; user_id: number; name: string; payload_json: string; attempts: number };

export function createPluginJobs(db: Database) {
  const insert = db.query('INSERT INTO plugin_jobs (plugin_id, user_id, name, payload_json, run_at) VALUES (?, ?, ?, ?, ?)');
  const claim = db.query<Job, [string, number, string, number]>(`UPDATE plugin_jobs SET lease = ?3, run_at = ?4
    WHERE id = (SELECT id FROM plugin_jobs WHERE plugin_id = ?1 AND run_at <= ?2 AND failure = 0 ORDER BY run_at, id LIMIT 1)
    RETURNING id, user_id, name, payload_json, attempts`);
  const finish = db.query('DELETE FROM plugin_jobs WHERE id = ? AND lease = ?');
  const retry = db.query('UPDATE plugin_jobs SET run_at = ?, attempts = ?, failure = ?, lease = NULL WHERE id = ? AND lease = ?');
  const release = db.query('UPDATE plugin_jobs SET run_at = ?, lease = NULL WHERE id = ? AND lease = ?');
  return {
    enqueue(id: string, name: string, userId: number, payload: JsonValue) {
      insert.run(id, userId, name, pluginJson(payload), Date.now());
    },
    start(id: string, jobs: NonNullable<ServerPluginActivation['jobs']>, signal: AbortSignal,
      context: (userId: number, signal: AbortSignal) => PluginAccountContext) {
      let pending = Promise.resolve();
      let running = false;
      const tick = async () => {
        signal.throwIfAborted();
        const now = Date.now();
        const lease = randomUUID();
        const job = claim.get(id, now, lease, now + 60_000);
        if (!job) return;
        const jobSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
        const handler = Object.hasOwn(jobs, job.name) ? jobs[job.name] : undefined;
        try {
          if (!handler) throw new Error('No matching job handler');
          await deadline(Promise.resolve().then(() => {
            jobSignal.throwIfAborted();
            return handler(JSON.parse(job.payload_json), context(job.user_id, jobSignal));
          }), jobSignal);
          jobSignal.throwIfAborted();
          finish.run(job.id, lease);
        } catch {
          if (signal.aborted) release.run(Date.now(), job.id, lease);
          else {
            const attempts = job.attempts + 1;
            retry.run(Date.now() + 1000 * 2 ** attempts, attempts, Number(attempts >= 5), job.id, lease);
            console.warn('plugin_job_failed', { id, job: job.id, attempts });
          }
        }
      };
      const timer = setInterval(() => {
        if (running || signal.aborted) return;
        running = true;
        pending = tick().catch(() => { if (!signal.aborted) console.warn('plugin_job_queue_failed', { id }); })
          .finally(() => { running = false; });
      }, 500);
      timer.unref();
      signal.addEventListener('abort', () => clearInterval(timer), { once: true });
      return () => pending;
    },
  };
}
