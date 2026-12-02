import PgBoss from 'pg-boss';
import { config } from './config.ts';
import { inTx } from './db.ts';

// The job queue lives in Postgres (schema `pgboss`). Expiry + retries + a
// dead-letter queue replace Celery acks, the watchdog and the stuck-job sweeper:
// any attempt that crashes or exceeds expireInSeconds is retried, and once
// retries run out the payload lands on the DLQ where the worker fails + refunds it.
export const Q = { course: 'course', courseDead: 'course-dead', video: 'video', videoDead: 'video-dead' } as const;

export const boss = new PgBoss({ connectionString: config.databaseUrl, max: 5 });
boss.on('error', (err) => console.error('[pg-boss]', err));

export async function startQueue() {
  await boss.start();
  // API and worker boot together; concurrent createQueue calls deadlock on a fresh DB.
  await inTx(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('queue-setup'))");
    for (const name of [Q.courseDead, Q.videoDead]) await boss.createQueue(name);
    // Course: one retry, resumed from the checkpoint in jobs.result.
    await boss.createQueue(Q.course, { name: Q.course, deadLetter: Q.courseDead, retryLimit: 1, retryDelay: 30, expireInSeconds: 60 * 60 });
    // Video: no whole-job retry (re-rendering every clip is expensive); steps retry internally.
    await boss.createQueue(Q.video, { name: Q.video, deadLetter: Q.videoDead, retryLimit: 0, expireInSeconds: 3 * 60 * 60 });
  });
}
