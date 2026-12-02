# LearnHub AI Course Creation

Turns a PDF into a full course (modules, HTML lessons, quizzes, flashcards, and a final exam), or a topic into an AI-generated video. Finished content is published to the LearnHub main API.

The stack is Node 24, TypeScript run natively with no build step, Fastify, pg, pg-boss and AWS Bedrock (Claude). The only infrastructure it needs is **Postgres**. Postgres holds the `jobs` table, runs the job queue through [pg-boss](https://github.com/timgit/pg-boss), and delivers live job status updates through `LISTEN/NOTIFY`.

## Project structure

```
src/
  server.ts                 HTTP API entrypoint: routes, JWT/API-key auth, SSE, credit reservation
  worker.ts                 worker entrypoint: runs queued jobs; failJob() = fail → refund → notify
  core/
    config.ts               env → typed config
    db.ts                   jobs queries (pg), status updates (+ NOTIFY), refund claim
    queue.ts                pg-boss queues: retry, expiry, dead-letter
    util.ts                 PermanentError, retry, limiter, zod helpers
  services/
    llm.ts                  Bedrock streaming, JSON repair, self-correcting JSON retries
    pdf.ts                  LlamaParse + text quality gate
    text.ts                 token budgeting, TF-IDF section extraction, summarisation
    credits.ts              aiCredits reserve/refund on the main API (advisory-locked)
    learnhub.ts             every main-API call (course/video records, uploads, webhooks)
  pipelines/
    course/                 pipeline.ts · schema.ts · prompts.ts
    video/                  pipeline.ts · schema.ts · prompts.ts
test/                       unit tests (node:test)
docs/API_INTEGRATION.md     frontend-facing API reference
deploy/nginx.conf           reverse proxy (→ 127.0.0.1:8000)
Dockerfile, docker-compose.yml
```

## Run

```bash
cp .env.example .env            # fill in secrets
docker compose up -d --build    # API on 127.0.0.1:8000, Postgres on 127.0.0.1:5434
```

To develop with only Postgres running in Docker:

```bash
npm ci
docker compose up -d postgres
npm start            # API on :8000
npm run worker       # job runner
npm test             # unit tests
npm run typecheck
```

## API

The full reference is in [docs/API_INTEGRATION.md](docs/API_INTEGRATION.md). Every route except `/health` needs `Authorization: Bearer <JWT>`.

| Method | Path | |
|---|---|---|
| POST | `/api/v1/courses/create` | multipart: `pdf_file` or `pdf_url`, optional `course_config` JSON, … → 202 `{job_id}` |
| POST | `/api/v1/videos/create` | JSON: `topic`, `duration_seconds`, … → 202 `{job_id}` |
| GET | `/api/v1/jobs/:id` | status + result |
| GET | `/api/v1/jobs/:id/stream` | Server-Sent Events status stream |
| GET | `/api/v1/jobs` | paginated list (`page`, `pageSize`, `status`, `search`, `sortBy`, `sortOrder`, `token_field`/`token_value`) |
| GET | `/health` | liveness check |

## How a job runs

1. The API checks the request, reserves AI credits, inserts a `jobs` row and puts the job on the queue.
2. The worker runs the pipeline and writes every status change to the `jobs` row. Each change also triggers a `NOTIFY`, which the SSE stream forwards to the client.
3. Course jobs save a checkpoint (the plan plus finished modules) in `jobs.result`, so a retried job resumes where it stopped instead of starting over.
4. If a job hits a permanent error, or crashes or times out on every attempt (it lands on the dead-letter queue), `failJob()` handles it. It marks the job failed, refunds the credits, marks the record failed on the main API, and sends the webhook.

## Changes from the earlier Python version

- `course_config` limits and the quiz/flashcard count derivation are actually applied now.
- `ai_usage` counts every LLM call, not just the planner's.
- Video jobs send one completion webhook instead of two, and retry individual scenes instead of re-rendering everything.
