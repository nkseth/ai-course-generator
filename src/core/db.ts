import pg from 'pg';
import { readFile } from 'node:fs/promises';
import { config } from './config.ts';

// Naive-UTC `timestamp` columns come back as strings (not local-time Dates).
export const pool = new pg.Pool({
  connectionString: config.databaseUrl, max: 10,
  types: { getTypeParser: (oid: number, fmt?: any) => (oid === 1114 ? (v: string) => v : pg.types.getTypeParser(oid, fmt)) },
});
const q = (text: string, params: unknown[] = []) => pool.query(text, params);

/** Run fn inside one transaction on a dedicated connection. */
export async function inTx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}

export const STATUSES = ['pending', 'parsing_pdf', 'planning', 'generating', 'validating', 'publishing', 'completed', 'failed'] as const;
export type Status = (typeof STATUSES)[number];
export const isTerminal = (s: string) => s === 'completed' || s === 'failed';

// Same table + enum as the Python app (stored enum *names*, i.e. upper-case), so both
// can run against one database. Columns are snake_case so rows match the API shape.
const up = (s: Status) => s.toUpperCase();
const NOW = `(now() AT TIME ZONE 'utc')`;
const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));

/** Apply schema.sql (idempotent, so it also adopts Python-era databases). */
export async function migrate() {
  await q(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
}

export interface JobRow {
  id: string; status: Status; progress: string | null; webhook_url: string | null; result: any; error: string | null;
  token_data: any; access_token: string | null; refresh_token: string | null; destination_course_id: string | null;
  idempotency_key: string | null; job_type: 'course' | 'video'; credits_refunded_at: string | null;
  created_at: string; updated_at: string;
}

// DB stores upper-case enum names and naive-UTC timestamps; the API speaks lower-case / ISO.
const iso = (t: string | null) => t && t.replace(' ', 'T');
const toJob = (r: any): JobRow => ({
  ...r, status: r.status.toLowerCase(),
  credits_refunded_at: iso(r.credits_refunded_at), created_at: iso(r.created_at)!, updated_at: iso(r.updated_at)!,
});

export async function getJob(id: string): Promise<JobRow | undefined> {
  const { rows } = await q('SELECT * FROM jobs WHERE id = $1', [id]);
  return rows[0] && toJob(rows[0]);
}

export async function insertJob(j: Partial<JobRow> & { id: string }) {
  await q(
    `INSERT INTO jobs (id, status, webhook_url, token_data, access_token, refresh_token, destination_course_id, idempotency_key, job_type)
     VALUES ($1, 'PENDING', $2, $3, $4, $5, $6, $7, $8)`,
    [j.id, j.webhook_url, json(j.token_data), j.access_token, j.refresh_token, j.destination_course_id, j.idempotency_key, j.job_type ?? 'course'],
  );
}

/** A recent job with the same idempotency key for this destination (last hour). */
export async function findIdempotent(key: string, destId: string, jobType?: string) {
  const { rows } = await q(
    `SELECT id, status FROM jobs WHERE idempotency_key = $1 AND destination_course_id = $2
       AND ($3::text IS NULL OR job_type = $3) AND created_at >= ${NOW} - interval '1 hour' LIMIT 1`,
    [key, destId, jobType ?? null],
  );
  return rows[0] && { id: rows[0].id as string, status: (rows[0].status as string).toLowerCase() };
}

export interface ListOpts {
  status?: Status; search?: string; token_field?: string; token_value?: string;
  sortBy: 'created_at' | 'updated_at' | 'status' | 'id'; dir: 'asc' | 'desc'; page: number; pageSize: number;
}

export async function listJobs(o: ListOpts) {
  const params: unknown[] = [];
  const where: string[] = [];
  const p = (v: unknown) => `$${params.push(v)}`;
  if (o.status) where.push(`status = ${p(up(o.status))}`);
  const search = o.search?.trim();
  if (search) { const s = p(`%${search}%`); where.push(`(id ILIKE ${s} OR progress ILIKE ${s} OR error ILIKE ${s})`); }
  if (o.token_field && o.token_value !== undefined) where.push(`token_data ->> ${p(o.token_field)} = ${p(o.token_value)}`);
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { rows: [{ total }] } = await q(`SELECT count(*)::int AS total FROM jobs ${w}`, params);
  // sortBy/dir are validated against fixed unions by the route's schema, so they're safe to inline.
  const { rows } = await q(
    `SELECT * FROM jobs ${w} ORDER BY ${o.sortBy} ${o.dir === 'asc' ? 'ASC' : 'DESC'} LIMIT ${p(o.pageSize)} OFFSET ${p((o.page - 1) * o.pageSize)}`,
    params,
  );
  return { rows: rows.map(toJob), total: total as number };
}

// Live status for SSE: every write below fires pg_notify so the API process can
// push to open streams without Redis. Payload kept well under NOTIFY's 8KB cap.
export const CHANNEL = 'job_status';
const notify = (id: string, status: string, progress: string | null, error: string | null) =>
  q('SELECT pg_notify($1, $2)', [CHANNEL, JSON.stringify({
    job_id: id, status, progress: progress?.slice(0, 1000) ?? null, error: error?.slice(0, 2000) ?? null,
  })]);

const OPEN = `status NOT IN ('COMPLETED', 'FAILED')`;

/**
 * Move a job to `status`. Never touches a terminal job, so a stale/duplicate
 * attempt can't resurrect a job another path already failed (and refunded).
 * Returns false when the job was already terminal.
 */
export async function setStatus(
  id: string, status: Status, progress: string | null, extra: { error?: string; result?: unknown } = {},
): Promise<boolean> {
  const params: unknown[] = [id, up(status), progress];
  const sets = ['status = $2', 'progress = $3', `updated_at = ${NOW}`];
  if (status === 'completed') sets.push('error = NULL');
  else if (extra.error !== undefined) sets.push(`error = $${params.push(extra.error)}`);
  if (extra.result !== undefined) sets.push(`result = $${params.push(json(extra.result))}`);
  const { rowCount } = await q(`UPDATE jobs SET ${sets.join(', ')} WHERE id = $1 AND ${OPEN}`, params);
  if (rowCount) await notify(id, status, progress, extra.error ?? null);
  return !!rowCount;
}

/** Update progress text (and optionally the resume checkpoint) without changing status. */
export async function setProgress(id: string, progress: string, checkpoint?: unknown) {
  const params: unknown[] = [id, progress];
  const result = checkpoint === undefined ? '' : `, result = $${params.push(json(checkpoint))}`;
  const { rows: [r] } = await q(
    `UPDATE jobs SET progress = $2, updated_at = ${NOW}${result} WHERE id = $1 AND ${OPEN} RETURNING status`, params);
  if (r) await notify(id, r.status.toLowerCase(), progress, null);
}

/** Remember an attempt's error so the dead-letter handler can report the real cause. */
export const noteError = (id: string, error: string) =>
  q(`UPDATE jobs SET error = $2 WHERE id = $1 AND ${OPEN}`, [id, error.slice(0, 5000)]);

/** Atomically claim the right to refund; only one caller ever wins. */
export async function claimRefund(id: string): Promise<boolean> {
  const { rowCount } = await q(`UPDATE jobs SET credits_refunded_at = ${NOW} WHERE id = $1 AND credits_refunded_at IS NULL`, [id]);
  return !!rowCount;
}
export const releaseRefund = (id: string) => q('UPDATE jobs SET credits_refunded_at = NULL WHERE id = $1', [id]);
