// HTTP API — same routes, fields and response shapes as the FastAPI app, so the
// frontend needs no changes. Errors are `{ detail }` like FastAPI.
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { jwtVerify, errors as joseErrors } from 'jose';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import pg from 'pg';
import { config } from './core/config.ts';
import { CourseConfig } from './pipelines/course/schema.ts';
import { VideoRequest } from './pipelines/video/schema.ts';
import { zodMessage } from './core/util.ts';
import { CostEstimateRequest, estimateCost } from './services/cost.ts';
import type { CourseJobData } from './pipelines/course/pipeline.ts';
import { creditsEnabled, CreditBusyError, InsufficientCreditsError, refundCredits, reserveCredits, type CreditTarget } from './services/credits.ts';
import { CHANNEL, findIdempotent, getJob, insertJob, isTerminal, listJobs as queryJobs, migrate, pool, setStatus, STATUSES, type JobRow, type Status } from './core/db.ts';
import * as api from './services/learnhub.ts';
import { boss, Q, startQueue } from './core/queue.ts';
import type { VideoJobData } from './pipelines/video/pipeline.ts';

class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) { super(message); this.statusCode = statusCode; }
}

if (!config.jwtSecret) throw new Error('JWT_SECRET must be set.');
const jwtKey = new TextEncoder().encode(config.jwtSecret);

const app = Fastify({
  logger: { level: 'info' },
  routerOptions: { ignoreTrailingSlash: true },
  requestIdHeader: 'x-request-id',
  genReqId: () => randomUUID(),
});

app.setErrorHandler((err: any, req, reply) => {
  const status = err.statusCode ?? 500;
  if (status >= 500) req.log.error(err);
  reply.status(status).send({ message: err.message });
});
app.setNotFoundHandler((req, reply) => reply.status(404).send({ message: `Route ${req.method}:${req.url} not found` }));
app.addHook('onSend', async (req, reply) => { reply.header('x-request-id', req.id); });

if (config.allowedOrigins.length) {
  const wildcard = config.allowedOrigins.includes('*');
  // Never send credentials with a wildcard origin (would expose JWTs to any site).
  await app.register(cors, { origin: wildcard ? true : config.allowedOrigins, credentials: !wildcard });
}
await app.register(multipart, { limits: { fileSize: config.maxPdfBytes, files: 1 } });

if (config.apiKey) {
  app.addHook('onRequest', async (req) => {
    if (req.method !== 'OPTIONS' && req.url !== '/health' && req.headers['x-api-key'] !== config.apiKey) {
      throw new HttpError(401, 'Invalid or missing API key.');
    }
  });
}

app.get('/health', { logLevel: 'warn' }, async () => ({ status: 'ok', service: 'Course Creation API' }));

// ── Live status fan-out: one LISTEN connection → per-job listeners ───────────
const bus = new EventEmitter().setMaxListeners(0);
const listener = new pg.Client({ connectionString: config.databaseUrl });
await listener.connect();
await listener.query(`LISTEN ${CHANNEL}`);
listener.on('notification', (m) => {
  try { const d = JSON.parse(m.payload!); bus.emit(d.job_id, d); } catch { /* ignore malformed */ }
});
// ponytail: no reconnect loop — losing the LISTEN connection exits and the
// container restarts; add reconnect if restarts become noticeable.
listener.on('error', (e) => { app.log.fatal(e, 'LISTEN connection lost'); process.exit(1); });

// ── Authenticated API ────────────────────────────────────────────────────────
declare module 'fastify' { interface FastifyRequest { claims: Record<string, any> } }

const rawTokens = (req: FastifyRequest): api.Auth => ({
  access: (req.headers.authorization ?? '').replace(/^Bearer /, '').trim() || null,
  refresh: String(req.headers['x-learnhub-refresher'] ?? '').trim() || null,
});

await app.register(async (r) => {
  r.addHook('onRequest', async (req, reply) => {
    if (req.method === 'OPTIONS') return;
    const token = rawTokens(req).access;
    reply.header('WWW-Authenticate', 'Bearer');
    if (!token || !req.headers.authorization?.startsWith('Bearer ')) throw new HttpError(401, 'Missing Bearer token.');
    try {
      req.claims = (await jwtVerify(token, jwtKey, { algorithms: ['HS256'] })).payload as Record<string, any>;
    } catch (e) {
      throw new HttpError(401, e instanceof joseErrors.JWTExpired ? 'Token has expired.' : 'Invalid or malformed token.');
    }
    reply.removeHeader('WWW-Authenticate');
  });

  r.post('/courses/create', createCourse);
  r.post('/courses/cost-estimate', async (req) => {
    const p = CostEstimateRequest.safeParse(req.body);
    if (!p.success) throw new HttpError(422, zodMessage(p.error));
    return estimateCost(p.data);
  });
  r.post('/videos/create', createVideo);
  r.get('/jobs/:id', async (req) => {
    const job = await getJob((req.params as any).id);
    if (!job) throw new HttpError(404, `Job '${(req.params as any).id}' not found.`);
    return jobView(job);
  });
  r.get('/jobs/:id/stream', streamJob);
  r.get('/jobs', listJobs);
}, { prefix: '/api/v1' });

const jobView = (j: JobRow) => ({
  job_id: j.id, status: j.status, progress: j.progress, result: j.result, error: j.error,
  token_data: j.token_data, created_at: j.created_at, updated_at: j.updated_at,
});

// ── Shared create-job steps ──────────────────────────────────────────────────

/**
 * Reserve credits, run `body`, and refund if `body` throws (deduct-on-accept,
 * refund-on-failure). No-op without MAIN_API_BASE_URL or with CHECK_CREDITS=false.
 */
async function withCredits<T>(target: CreditTarget, cost: number, auth: api.Auth, body: () => Promise<T>): Promise<T> {
  if (!creditsEnabled()) return body();
  try {
    await reserveCredits(target, cost, auth);
  } catch (e) {
    if (e instanceof InsufficientCreditsError) throw new HttpError(402, `${e.message} Please top up your credits to continue.`);
    if (e instanceof CreditBusyError) throw new HttpError(503, 'Credit system temporarily busy. Please try again in a moment.');
    app.log.error(e, 'credit reservation failed');
    throw new HttpError(503, 'Credit reservation failed. Please try again later.');
  }
  try { return await body(); } catch (e) {
    await refundCredits(target, cost, auth);
    throw e;
  }
}

async function enqueue(jobId: string, name: string, data: object, opts: object = {}) {
  try {
    await boss.send(name, data, opts);
  } catch (e) {
    await setStatus(jobId, 'failed', null, { error: `Could not enqueue job: ${e}` });
    throw new HttpError(503, 'Job queue is temporarily unavailable. Please retry shortly.');
  }
}

const tokenData = (claims: Record<string, any>, cost: number, f: { dashboard_type?: string | null; credit_api_path?: string | null; credit_api_url?: string | null }) => ({
  ...claims,
  ...(f.dashboard_type ? { dashboard_type: f.dashboard_type } : {}),
  reserved_credit_cost: cost,
  ...(f.credit_api_path ? { credit_api_path: f.credit_api_path } : {}),
  ...(f.credit_api_url ? { credit_api_url: f.credit_api_url } : {}),
});

const BLOCKED_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1', '169.254.169.254']);

// ── POST /courses/create (multipart) ─────────────────────────────────────────

async function createCourse(req: FastifyRequest, reply: FastifyReply) {
  const jobId = randomUUID();
  const fields: Record<string, string> = {};
  let filePath: string | null = null, keepFile = false;
  try {
    for await (const part of req.parts()) {
      if (part.type !== 'file') { fields[part.fieldname] = String(part.value ?? ''); continue; }
      // Swagger-style empty file inputs (no filename) count as "not provided".
      if (part.fieldname !== 'pdf_file' || !part.filename) { part.file.resume(); continue; }
      if (!part.filename.toLowerCase().endsWith('.pdf')) {
        part.file.resume();
        throw new HttpError(415, 'Uploaded file must be a PDF (.pdf extension required).');
      }
      await mkdir(config.uploadsDir, { recursive: true });
      filePath = join(config.uploadsDir, `${jobId}.pdf`);
      try {
        await pipeline(part.file, createWriteStream(filePath));
      } catch (e: any) {
        if (e.statusCode === 413 || part.file.truncated) throw new HttpError(413, `PDF exceeds the ${config.maxPdfBytes / 1024 / 1024} MB upload limit.`);
        throw e;
      }
    }

    const pdfUrl = (fields.pdf_url ?? '').trim();
    const hasUrl = /^https?:\/\//.test(pdfUrl);
    if (!filePath && !hasUrl) throw new HttpError(400, "Provide either 'pdf_file' (upload) or 'pdf_url' — not neither.");
    if (filePath && hasUrl) throw new HttpError(400, "Provide either 'pdf_file' or 'pdf_url' — not both.");
    if (hasUrl) {
      const host = new URL(pdfUrl).hostname.toLowerCase();
      if (BLOCKED_HOSTS.has(host)) throw new HttpError(400, 'pdf_url must not point to a local / internal address.');
    }

    const opt = (k: string) => fields[k]?.trim() || null;
    const auth = rawTokens(req);
    const destId = opt('destination_course_id'), idemKey = opt('idempotency_key');

    if (idemKey && destId) {
      const hit = await findIdempotent(idemKey, destId);
      if (hit) {
        reply.status(202);
        return { job_id: hit.id, status: hit.status, message: 'Returned existing job (idempotency key matched).' };
      }
    }

    let courseConfig: CourseConfig | null = null;
    if (opt('course_config')) {
      let raw: unknown;
      try { raw = JSON.parse(fields.course_config); } catch { throw new HttpError(400, 'course_config must be valid JSON.'); }
      const parsed = CourseConfig.safeParse(raw);
      if (!parsed.success) throw new HttpError(422, `Invalid course_config: ${zodMessage(parsed.error)}`);
      courseConfig = parsed.data;
    }

    const est = opt('estimated_credit_cost');
    const cost = est === null ? config.courseCreditCost : Number(est);
    if (!Number.isFinite(cost)) throw new HttpError(422, 'estimated_credit_cost must be a number.');
    if (cost <= 0) throw new HttpError(400, 'estimated_credit_cost must be greater than 0.');

    const f = { dashboard_type: opt('dashboard_type'), credit_api_path: opt('credit_api_path'), credit_api_url: opt('credit_api_url') };
    const target = { tokenPayload: req.claims, dashboardType: f.dashboard_type, creditApiPath: f.credit_api_path, creditApiUrl: f.credit_api_url };

    await withCredits(target, cost, auth, async () => {
      await insertJob({
        id: jobId, webhook_url: opt('webhook_url'), token_data: tokenData(req.claims, cost, f),
        access_token: auth.access, refresh_token: auth.refresh, destination_course_id: destId, idempotency_key: idemKey,
      });
      // Let the frontend resume polling after a reload (non-fatal).
      if (config.mainApiBaseUrl && destId && auth.access) {
        await api.setAiJobId(config.mainApiBaseUrl, 'courses', destId, jobId, auth).catch((e) => req.log.warn(`aiJobID sync failed: ${e}`));
      }
      const data: CourseJobData = {
        jobId, pdf: filePath ? { type: 'file', value: filePath } : { type: 'url', value: pdfUrl },
        userInstructions: opt('user_instructions'), webhookUrl: opt('webhook_url'), requestId: req.id, courseConfig,
      };
      await enqueue(jobId, Q.course, data);
    });
    keepFile = true;
    reply.status(202);
    return {
      job_id: jobId, status: 'pending',
      message: 'Course creation job accepted. Poll GET /api/v1/jobs/{job_id} for status updates, or await the webhook notification if you provided a webhook_url.',
    };
  } finally {
    if (filePath && !keepFile) await rm(filePath, { force: true });
  }
}

// ── POST /videos/create (JSON) ───────────────────────────────────────────────

async function createVideo(req: FastifyRequest, reply: FastifyReply) {
  if (!config.openrouter.apiKey) throw new HttpError(503, 'OPENROUTER_API_KEY is not configured on this server.');
  if (!config.mainApiBaseUrl) throw new HttpError(503, 'MAIN_API_BASE_URL is not configured on this server.');
  const parsed = VideoRequest.safeParse(req.body);
  if (!parsed.success) throw new HttpError(422, zodMessage(parsed.error));
  const b = parsed.data;
  const auth = rawTokens(req);

  if (b.idempotency_key && b.destination_video_id) {
    const hit = await findIdempotent(b.idempotency_key, b.destination_video_id, 'video');
    if (hit) {
      reply.status(202);
      return { job_id: hit.id, status: hit.status, message: 'Returned existing video job (idempotency key matched).' };
    }
  }

  const jobId = randomUUID();
  const target = { tokenPayload: req.claims, dashboardType: b.dashboard_type, creditApiPath: b.credit_api_path, creditApiUrl: b.credit_api_url };
  await withCredits(target, b.estimated_credit_cost, auth, async () => {
    await insertJob({
      id: jobId, webhook_url: b.webhook_url ?? null, token_data: tokenData(req.claims, b.estimated_credit_cost, b),
      access_token: auth.access, refresh_token: auth.refresh, destination_course_id: b.destination_video_id ?? null,
      idempotency_key: b.idempotency_key ?? null, job_type: 'video',
    });
    // Budget: every ~5s scene may take the full clip wait, plus 10 min for script/direct/upload/concat.
    const scenes = Math.max(1, Math.ceil(b.duration_seconds / 5));
    const expireInSeconds = Math.max(1800, scenes * Math.max(300, config.openrouter.clipMaxWaitSeconds) + 600);
    const data: VideoJobData = {
      jobId, topic: b.topic, durationSeconds: b.duration_seconds, aspectRatio: b.aspect_ratio, modelId: b.model_id,
      webhookUrl: b.webhook_url, requestId: req.id, characterImages: b.character_images, firstFrameImageUrl: b.first_frame_image_url,
    };
    await enqueue(jobId, Q.video, data, { expireInSeconds });
  });
  if (b.destination_video_id && auth.access) {
    await api.setAiJobId(config.mainApiBaseUrl, 'videos', b.destination_video_id, jobId, auth).catch((e) => req.log.warn(`aiJobID sync failed: ${e}`));
  }
  reply.status(202);
  return { job_id: jobId, status: 'pending', message: `Video generation queued. Poll GET /api/v1/jobs/${jobId} for progress.` };
}

// ── GET /jobs/:id/stream (SSE) ───────────────────────────────────────────────

async function streamJob(req: FastifyRequest, reply: FastifyReply) {
  const id = (req.params as any).id as string;
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    ...(reply.getHeaders() as Record<string, string>),
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no', Connection: 'keep-alive',
  });
  const send = (d: unknown) => res.write(`data: ${JSON.stringify(d)}\n\n`);
  let ping: NodeJS.Timeout | undefined, maxAge: NodeJS.Timeout | undefined;
  const close = () => { bus.off(id, onUpdate); clearInterval(ping); clearTimeout(maxAge); res.end(); };
  const onUpdate = (d: { status: string }) => { send(d); if (isTerminal(d.status)) close(); };

  bus.on(id, onUpdate); // subscribe before the snapshot so no update slips between them
  const job = await getJob(id);
  if (!job) { res.write('event: error\ndata: {"error":"not_found"}\n\n'); return close(); }
  send({ job_id: job.id, status: job.status, progress: job.progress, error: job.error });
  if (isTerminal(job.status)) return close();
  ping = setInterval(() => res.write(': ping\n\n'), 15_000); // defeat proxy idle timeouts
  maxAge = setTimeout(close, 600_000); // cycle connections every 10 min
  req.raw.on('close', close);
}

// ── GET /jobs (paginated) ────────────────────────────────────────────────────

const SORTABLE = new Set(['created_at', 'updated_at', 'status', 'id']);

async function listJobs(req: FastifyRequest) {
  const q = req.query as Record<string, string | undefined>;
  const page = Math.max(1, Number(q.page ?? 1) || 1);
  const pageSize = Number(q.pageSize ?? 20);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new HttpError(422, 'pageSize must be between 1 and 100.');
  const sortBy = q.sortBy ?? 'created_at';
  if (!SORTABLE.has(sortBy)) throw new HttpError(400, `Invalid sortBy '${sortBy}'. Must be one of: ${[...SORTABLE].join(', ')}.`);
  const dir = (q.sortOrder ?? 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';

  if (q.status && !(STATUSES as readonly string[]).includes(q.status)) throw new HttpError(400, `Invalid status '${q.status}'. Must be one of: ${STATUSES.join(', ')}.`);

  const { rows, total } = await queryJobs({
    status: q.status as Status | undefined, search: q.search, token_field: q.token_field, token_value: q.token_value,
    sortBy: sortBy as 'created_at', dir: dir === 'ASC' ? 'asc' : 'desc', page, pageSize,
  });
  return { items: rows.map(jobView), total, page, page_size: pageSize, total_pages: Math.max(1, Math.ceil(total / pageSize)) };
}

// ── Start ────────────────────────────────────────────────────────────────────

await migrate();
await startQueue();
await app.listen({ host: '0.0.0.0', port: config.port });

const shutdown = async () => { await app.close(); await boss.stop({ graceful: false }); await listener.end(); await pool.end(); process.exit(0); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
