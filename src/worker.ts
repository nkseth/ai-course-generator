import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type PgBoss from 'pg-boss';
import { config } from './core/config.ts';
import { runCourse, type CourseJobData } from './pipelines/course/pipeline.ts';
import { creditsEnabled, refundCredits } from './services/credits.ts';
import { claimRefund, getJob, noteError, pool, releaseRefund, setStatus } from './core/db.ts';
import * as api from './services/learnhub.ts';
import { boss, Q, startQueue } from './core/queue.ts';
import { errMsg, PermanentError } from './core/util.ts';
import { runVideo, type VideoJobData } from './pipelines/video/pipeline.ts';

const removeUpload = (jobId: string) => rm(join(config.uploadsDir, `${jobId}.pdf`), { force: true });

/**
 * The single definitive-failure path (permanent error, or retries exhausted via
 * the dead-letter queue): mark failed → refund → flag the record on the main API
 * → webhook. setStatus refuses terminal jobs, so this runs at most once per job.
 */
async function failJob(jobId: string, error?: string) {
  const job = await getJob(jobId);
  if (!job) return;
  const isVideo = job.job_type === 'video';
  const message = error ?? job.error ?? 'Job timed out or its worker crashed, and retries were exhausted.';
  if (!(await setStatus(jobId, 'failed', isVideo ? 'Video generation failed — see error for details.' : 'Course creation failed.', { error: message }))) return;
  console.error(`[job ${jobId}] FAILED: ${message}`);
  const auth = { access: job.access_token, refresh: job.refresh_token };
  const td = job.token_data ?? {};

  if (creditsEnabled() && job.token_data && (await claimRefund(jobId))) {
    const cost = Number(td.reserved_credit_cost) || (isVideo ? config.videoCreditCost : config.courseCreditCost);
    const target = { tokenPayload: td, dashboardType: td.dashboard_type, creditApiPath: td.credit_api_path, creditApiUrl: td.credit_api_url };
    if (!(await refundCredits(target, cost, auth))) await releaseRefund(jobId); // leave it claimable for a manual retry
  }
  if (config.mainApiBaseUrl && job.destination_course_id) {
    await (isVideo ? api.markVideoFailed : api.markCourseFailed)(config.mainApiBaseUrl, job.destination_course_id, auth)
      .catch((e) => console.warn(`[job ${jobId}] mark failed on main API: ${e}`));
  }
  if (job.webhook_url) await api.sendWebhook(job.webhook_url, { job_id: jobId, status: 'failed', error: message });
  await removeUpload(jobId);
}

/** Permanent errors fail the job now; anything else is rethrown so pg-boss retries (then dead-letters) it. */
function handler<T extends { jobId: string }>(run: (d: T) => Promise<void>) {
  return async ([job]: PgBoss.Job<T>[]) => {
    try {
      await run(job.data);
      await removeUpload(job.data.jobId);
    } catch (e) {
      if (e instanceof PermanentError) return failJob(job.data.jobId, e.message);
      await noteError(job.data.jobId, errMsg(e));
      throw e;
    }
  };
}
const dead = async ([job]: PgBoss.Job<{ jobId: string }>[]) => failJob(job.data.jobId);

await startQueue();
// pg-boss runs one job per work() loop; register N loops for N-way concurrency.
for (let i = 0; i < config.courseWorkers; i++) await boss.work<CourseJobData>(Q.course, { pollingIntervalSeconds: 2 }, handler(runCourse));
for (let i = 0; i < config.videoWorkers; i++) await boss.work<VideoJobData>(Q.video, { pollingIntervalSeconds: 2 }, handler(runVideo));
await boss.work(Q.courseDead, dead);
await boss.work(Q.videoDead, dead);
console.info(`[worker] ready (course x${config.courseWorkers}, video x${config.videoWorkers})`);

const shutdown = async () => {
  console.info('[worker] shutting down');
  await boss.stop({ graceful: true, timeout: 30_000 });
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
