# Course Creation API — Integration Guide

> **Base URL:** `https://<your-domain>/api/v1`
> **Auth:** Bearer JWT (HS256)
> **Content negotiation:** JSON responses, multipart/form-data for course creation

---

## Table of Contents

1. [Authentication](#1-authentication)
2. [Endpoints Overview](#2-endpoints-overview)
3. [POST /api/v1/courses/create](#3-post-apiv1coursescreate)
4. [GET /api/v1/jobs/{job_id}](#4-get-apiv1jobsjob_id)
5. [GET /api/v1/jobs/](#5-get-apiv1jobs)
6. [GET /health](#6-get-health)
7. [Webhook Notifications](#7-webhook-notifications)
8. [Complete Integration Flow](#8-complete-integration-flow)
9. [Response Schemas (Full)](#9-response-schemas-full)
10. [Error Reference](#10-error-reference)
11. [Code Examples](#11-code-examples)

---

## 1. Authentication

Every `/api/v1/*` endpoint requires a **Bearer JWT token** in the `Authorization` header.

```
Authorization: Bearer <JWT_TOKEN>
```

### How tokens are validated

| Property         | Value                                                    |
|------------------|----------------------------------------------------------|
| Algorithm        | `HS256`                                                  |
| Signing key      | Raw `JWT_SECRET` environment variable (string, as-is)    |
| Required claims  | `exp` (expiry — standard JWT NumericDate)                |
| Optional claims  | Any — the full decoded payload is available server-side  |

### Token generation (for your auth service)

Your auth service must sign tokens with the **exact same `JWT_SECRET`** string configured on the Course Creation API server.

```javascript
// Node.js example (jsonwebtoken)
const jwt = require('jsonwebtoken');

const token = jwt.sign(
  { corpID: 20, accessRole: 'corporate' },
  process.env.JWT_SECRET,          // same secret as Course Creation API
  { algorithm: 'HS256', expiresIn: '90d' }
);
```

```python
# Python example (PyJWT)
import jwt, datetime

token = jwt.encode(
    {
        "corpID": 20,
        "accessRole": "corporate",
        "iat": datetime.datetime.now(datetime.timezone.utc),
        "exp": datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=90),
    },
    JWT_SECRET,          # same secret as Course Creation API
    algorithm="HS256",
)
```

### Auth error responses

| Status | `detail`                                      | Meaning                                  |
|--------|-----------------------------------------------|------------------------------------------|
| `401`  | `"Missing Bearer token."`                     | No `Authorization` header sent           |
| `401`  | `"Token has expired."`                        | `exp` claim is in the past               |
| `401`  | `"Invalid or malformed token."`               | Signature mismatch or bad JWT format     |
| `500`  | `"Authentication is misconfigured on the server."` | `JWT_SECRET` not set on the server  |

All `401` responses include the header `WWW-Authenticate: Bearer` per RFC 6750.

---

## 2. Endpoints Overview

| Method | Path                        | Auth | Description                            |
|--------|-----------------------------|------|----------------------------------------|
| `POST` | `/api/v1/courses/create`    | ✅   | Submit PDF → start AI course generation |
| `GET`  | `/api/v1/jobs/{job_id}`     | ✅   | Poll status/result of a specific job    |
| `GET`  | `/api/v1/jobs/`             | ✅   | List recent jobs (newest first)         |
| `GET`  | `/health`                   | ❌   | Liveness probe (always public)          |

---

## 3. POST /api/v1/courses/create

Submit a PDF (file upload or URL) to kick off AI-powered course generation. Returns immediately with a `job_id` — the actual processing happens asynchronously.

### Request

**Content-Type:** `multipart/form-data`

| Field               | Type         | Required | Description                                             |
|---------------------|--------------|----------|---------------------------------------------------------|
| `pdf_file`          | `File`       | *        | Direct PDF file upload (binary)                         |
| `pdf_url`           | `string`     | *        | Public URL pointing to a PDF file                       |
| `user_instructions` | `string`     | No       | Free-text hints or requirements for the AI agents       |
| `webhook_url`       | `string`     | No       | URL to receive a POST when job completes or fails       |

> **\*** Exactly ONE of `pdf_file` or `pdf_url` must be provided — not both, not neither.

### Validation rules

- `pdf_file` must have a `.pdf` extension
- `pdf_file` max size: `50 MB` (configurable via `MAX_PDF_SIZE_MB`)
- `pdf_url` must use `http://` or `https://` scheme
- `pdf_url` must not point to localhost, `127.0.0.1`, `0.0.0.0`, `[::1]`, or `169.254.169.254` (SSRF protection)

### Response — `202 Accepted`

```json
{
  "job_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "status": "pending",
  "message": "Course creation job accepted. Poll GET /api/v1/jobs/{job_id} for status updates, or await the webhook notification if you provided a webhook_url."
}
```

### cURL example

```bash
# With file upload
curl -X POST https://your-domain.com/api/v1/courses/create \
  -H "Authorization: Bearer <JWT_TOKEN>" \
  -F "pdf_file=@./my-document.pdf" \
  -F "user_instructions=Focus on practical examples" \
  -F "webhook_url=https://myapp.com/hooks/course-done"

# With PDF URL
curl -X POST https://your-domain.com/api/v1/courses/create \
  -H "Authorization: Bearer <JWT_TOKEN>" \
  -F "pdf_url=https://example.com/files/textbook.pdf" \
  -F "user_instructions=Target beginner level"
```

---

## 4. GET /api/v1/jobs/{job_id}

Poll the status and (when complete) the result of a course-creation job.

### Request

| Parameter | In   | Type     | Required | Description      |
|-----------|------|----------|----------|------------------|
| `job_id`  | path | `string` | Yes      | UUID of the job  |

### Response — `200 OK`

```json
{
  "job_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "status": "completed",
  "progress": "All 5 modules generated successfully",
  "result": { "...GeneratedCourse object..." },
  "error": null,
  "created_at": "2026-04-13T10:30:00Z",
  "updated_at": "2026-04-13T10:35:42Z"
}
```

### Job status lifecycle

```
pending → parsing_pdf → planning → generating → validating → completed
                                                           ↘ failed
```

| Status        | Meaning                                                    |
|---------------|------------------------------------------------------------|
| `pending`     | Job queued, waiting for a worker                           |
| `parsing_pdf` | Worker is extracting text from the PDF (via Docling/Llama) |
| `planning`    | Planner agent is creating the curriculum structure          |
| `generating`  | Executor agent is generating module content in parallel     |
| `validating`  | Pydantic schema validation of the generated course         |
| `completed`   | Done — `result` field contains the full course JSON        |
| `failed`      | Something went wrong — `error` field has the message       |

### Recommended polling strategy

```
Poll every 3–5 seconds.
Stop when status is "completed" or "failed".
Typical processing time: 30 seconds – 3 minutes depending on PDF size.
```

---

## 5. GET /api/v1/jobs/

Paginated job list with search, sort, and status filtering.

### Request

| Parameter   | In    | Type     | Required | Default      | Description                                                                                     |
|-------------|-------|----------|----------|--------------|-------------------------------------------------------------------------------------------------|
| `page`      | query | `int`    | No       | `1`          | Page number (1-based)                                                                           |
| `pageSize`  | query | `int`    | No       | `20`         | Items per page (1–100)                                                                          |
| `status`    | query | `string` | No       | —            | Filter: `pending` \| `parsing_pdf` \| `planning` \| `generating` \| `validating` \| `completed` \| `failed` |
| `search`    | query | `string` | No       | —            | Search term — matches against job ID, progress text, or error message (case-insensitive)        |
| `sortBy`    | query | `string` | No       | `created_at` | Sort column: `created_at` \| `updated_at` \| `status` \| `id`                                  |
| `sortOrder` | query | `string` | No       | `desc`       | Sort direction: `asc` \| `desc`                                                                 |

### Response — `200 OK`

```json
{
  "items": [
    {
      "job_id": "a1b2c3d4-...",
      "status": "completed",
      "progress": "All 5 modules generated successfully",
      "result": { "...full course..." },
      "error": null,
      "created_at": "2026-04-13T10:30:00Z",
      "updated_at": "2026-04-13T10:35:42Z"
    },
    {
      "job_id": "f9e8d7c6-...",
      "status": "failed",
      "progress": "Planning curriculum...",
      "result": null,
      "error": "LLM returned invalid JSON",
      "created_at": "2026-04-13T09:00:00Z",
      "updated_at": "2026-04-13T09:01:15Z"
    }
  ],
  "total": 42,
  "page": 1,
  "page_size": 20,
  "total_pages": 3
}
```

| Field         | Type    | Description                                  |
|---------------|---------|----------------------------------------------|
| `items`       | array   | Array of `JobStatusResponse` objects         |
| `total`       | int     | Total matching rows (before pagination)      |
| `page`        | int     | Current page number (1-based)                |
| `page_size`   | int     | Requested page size                          |
| `total_pages` | int     | `ceil(total / page_size)`                    |

### cURL examples

```bash
# Page 1, default 20 items, newest first
curl -H "Authorization: Bearer <TOKEN>" \
  https://your-domain.com/api/v1/jobs/

# Page 2, 10 per page, only completed jobs
curl -H "Authorization: Bearer <TOKEN>" \
  "https://your-domain.com/api/v1/jobs/?page=2&pageSize=10&status=completed"

# Search for a job by partial ID, sorted by updated_at ascending
curl -H "Authorization: Bearer <TOKEN>" \
  "https://your-domain.com/api/v1/jobs/?search=a1b2c3&sortBy=updated_at&sortOrder=asc"

# Search for failed jobs containing "timeout" in the error message
curl -H "Authorization: Bearer <TOKEN>" \
  "https://your-domain.com/api/v1/jobs/?status=failed&search=timeout"
```

---

## 6. GET /health

Public liveness probe — no authentication required.

### Response — `200 OK`

```json
{
  "status": "ok",
  "service": "Course Creation API"
}
```

---

## 7. Webhook Notifications

If you provide a `webhook_url` when creating a course, the server will send a `POST` request to that URL when the job finishes (success or failure).

### Webhook request

```
POST <your-webhook-url>
Content-Type: application/json
```

**Payload on success:**
```json
{
  "job_id": "a1b2c3d4-...",
  "status": "completed",
  "result": { "...full GeneratedCourse object..." }
}
```

**Payload on failure:**
```json
{
  "job_id": "a1b2c3d4-...",
  "status": "failed",
  "error": "Error description here"
}
```

### Webhook behaviour

- Timeout: **30 seconds**
- Retries: **None** (fire-and-forget — if delivery fails it's logged but not retried)
- HTTP method: `POST`
- Your endpoint should return `2xx` to indicate successful receipt

---

## 8. Complete Integration Flow

```
┌──────────────────┐
│   Your Frontend   │
└────────┬─────────┘
         │
         │  1. POST /api/v1/courses/create
         │     Headers: Authorization: Bearer <token>
         │     Body: multipart/form-data { pdf_file | pdf_url }
         │
         ▼
┌──────────────────┐
│  Course Creation  │──── Returns 202 { job_id, status: "pending" }
│      API          │
└────────┬─────────┘
         │
         │  2. GET /api/v1/jobs/{job_id}   (poll every 3-5s)
         │     Headers: Authorization: Bearer <token>
         │
         ▼
┌──────────────────┐
│   Poll response   │
│                   │
│  status: pending  │ ──→ keep polling
│  status: parsing  │ ──→ keep polling (show progress to user)
│  status: planning │ ──→ keep polling
│  status: generating ──→ keep polling
│  status: validating ──→ keep polling
│  status: completed│ ──→ 3. Read result.modules[] and render course
│  status: failed   │ ──→ 3. Show error to user
└──────────────────┘
```

### Sequence in code (pseudocode)

```
token = getUserToken()

// Step 1: Create
response = POST /api/v1/courses/create
  headers: { Authorization: "Bearer " + token }
  body: FormData { pdf_file: <file> }

jobId = response.job_id

// Step 2: Poll
loop every 3 seconds:
  status = GET /api/v1/jobs/{jobId}
    headers: { Authorization: "Bearer " + token }

  if status.status == "completed":
    course = status.result   // ← this is the GeneratedCourse object
    break

  if status.status == "failed":
    showError(status.error)
    break

  updateProgressUI(status.status, status.progress)

// Step 3: Use the course data
course.course_name        // "Wine Knowledge Certification"
course.modules[0]         // First module
course.modules[0].content_items[0]  // First lesson in first module
course.modules[0].quizzes[0]        // First quiz
course.modules[0].flashcards[0]     // First flashcard
```

---

## 9. Response Schemas (Full)

### JobResponse (returned by POST /courses/create)

```typescript
interface JobResponse {
  job_id: string;            // UUID
  status: JobStatus;         // "pending"
  message: string;           // Human-readable confirmation
}
```

### JobStatusResponse (returned by GET /jobs/{id} and inside GET /jobs/ items[])

```typescript
interface JobStatusResponse {
  job_id: string;                    // UUID
  status: JobStatus;                 // current lifecycle stage
  progress: string | null;           // human-readable step description
  result: GeneratedCourse | null;    // present only when status === "completed"
  error: string | null;              // present only when status === "failed"
  created_at: string;                // ISO 8601 datetime
  updated_at: string;                // ISO 8601 datetime
}

type JobStatus =
  | "pending"
  | "parsing_pdf"
  | "planning"
  | "generating"
  | "validating"
  | "completed"
  | "failed";
```

### PaginatedJobsResponse (returned by GET /jobs/)

```typescript
interface PaginatedJobsResponse {
  items: JobStatusResponse[];   // jobs for the current page
  total: number;                // total matching rows (before pagination)
  page: number;                 // current page (1-based)
  page_size: number;            // items per page
  total_pages: number;          // ceil(total / page_size)
}
```

### GeneratedCourse (the `result` field when job completes)

```typescript
interface GeneratedCourse {
  cover_url: string | null;
  course_name: string;                  // required, non-empty
  course_duration: string | null;       // "HH:MM:SS" format
  course_des: string | null;            // course description (rich text / HTML)
  course_code: string | null;
  is_private: boolean;                  // default false
  creator_name: string | null;
  creator_email: string | null;         // validated email format
  modules: Module[];                    // array of course modules
}
```

### Module

```typescript
interface Module {
  module_name: string;                  // required
  module_description: string | null;    // overview of the module
  content_items: ContentItem[];         // video lessons / reading material
  quizzes: QuizItem[];                  // assessment questions
  flashcards: FlashcardItem[];          // study cards
}
```

### ContentItem (video lesson / reading)

```typescript
interface ContentItem {
  cover_url: string | null;
  video_url: string | null;
  content_name: string;                 // required, non-empty
  content_des: string | null;           // lesson body (rich narrative text)
  reward_points: number;                // ≥ 1
  content_duration: string;             // "HH:MM:SS", max 20 minutes
}
```

### QuizItem

```typescript
interface QuizItem {
  quiz_question: string;                // required, non-empty
  option_a: string | null;
  option_b: string | null;
  option_c: string | null;
  option_d: string | null;              // at least 2 options must be non-empty
  correct_option: "optionA" | "optionB" | "optionC" | "optionD" | null;
  reward_points: number;                // ≥ 1
}
```

### FlashcardItem

```typescript
interface FlashcardItem {
  flash_question: string;               // required, non-empty
  flash_answer: string;                 // required, non-empty
  reward_points: number;                // ≥ 1
  cover_url: string | null;
}
```

---

## 10. Error Reference

### HTTP status codes

| Code  | Meaning                                                          |
|-------|------------------------------------------------------------------|
| `200` | Success (GET requests)                                           |
| `202` | Accepted — job created, processing started (POST /courses/create)|
| `400` | Bad request — missing/invalid parameters                         |
| `401` | Unauthorized — missing or invalid JWT token                      |
| `404` | Job not found                                                    |
| `413` | PDF exceeds upload size limit (default 50 MB)                    |
| `415` | Unsupported media type — file is not a PDF                       |
| `500` | Server error (misconfigured auth, internal failure)              |

### Error response format

All errors follow this structure:

```json
{
  "detail": "Human-readable error message describing what went wrong."
}
```

### Common errors and fixes

| Error `detail`                                     | Cause                                  | Fix                                       |
|----------------------------------------------------|----------------------------------------|-------------------------------------------|
| `"Missing Bearer token."`                          | No `Authorization` header              | Add `Authorization: Bearer <token>`       |
| `"Token has expired."`                             | JWT `exp` is in the past               | Get a fresh token from your auth service  |
| `"Invalid or malformed token."`                    | Wrong secret or corrupted JWT          | Check JWT_SECRET matches between services |
| `"Provide either 'pdf_file' or 'pdf_url'..."`     | Neither or both were sent              | Send exactly one                          |
| `"Uploaded file must be a PDF..."`                 | Non-PDF file uploaded                  | Upload a .pdf file only                   |
| `"PDF exceeds the 50 MB upload limit."`            | File too large                         | Compress or split the PDF                 |
| `"Job 'xxx' not found."`                           | Invalid job_id or job was purged       | Check the job_id is correct               |

---

## 11. Code Examples

### JavaScript / TypeScript (Fetch API)

```javascript
const API_BASE = 'https://your-domain.com/api/v1';
const TOKEN = 'your-jwt-token-here';

// ── Helper: auth headers ──────────────────────────────────────────────────
function authHeaders(extra = {}) {
  return { Authorization: `Bearer ${TOKEN}`, ...extra };
}

// ── 1. Create a course from a PDF file ────────────────────────────────────
async function createCourse(pdfFile, userInstructions = '') {
  const body = new FormData();
  body.append('pdf_file', pdfFile);
  if (userInstructions) body.append('user_instructions', userInstructions);

  const res = await fetch(`${API_BASE}/courses/create`, {
    method: 'POST',
    headers: authHeaders(),          // NOTE: do NOT set Content-Type for FormData
    body,
  });

  if (!res.ok) throw new Error((await res.json()).detail);
  return res.json();                 // { job_id, status, message }
}

// ── 2. Poll until complete ────────────────────────────────────────────────
async function pollJob(jobId, onProgress) {
  while (true) {
    const res = await fetch(`${API_BASE}/jobs/${jobId}`, {
      headers: authHeaders(),
    });
    if (!res.ok) throw new Error((await res.json()).detail);

    const data = await res.json();

    if (data.status === 'completed') return data.result;   // GeneratedCourse
    if (data.status === 'failed')    throw new Error(data.error);

    onProgress?.(data.status, data.progress);
    await new Promise(r => setTimeout(r, 4000));            // wait 4s
  }
}

// ── 3. Full usage ─────────────────────────────────────────────────────────
async function generateCourse(file) {
  const { job_id } = await createCourse(file, 'Focus on beginners');

  const course = await pollJob(job_id, (status, progress) => {
    console.log(`[${status}] ${progress ?? '...'}`);
  });

  console.log('Course name:', course.course_name);
  console.log('Modules:', course.modules.length);
  course.modules.forEach((m, i) => {
    console.log(`  Module ${i + 1}: ${m.module_name}`);
    console.log(`    Lessons:    ${m.content_items.length}`);
    console.log(`    Quizzes:    ${m.quizzes.length}`);
    console.log(`    Flashcards: ${m.flashcards.length}`);
  });
}
```

### Python (requests)

```python
import time
import requests

API_BASE = "https://your-domain.com/api/v1"
TOKEN = "your-jwt-token-here"
HEADERS = {"Authorization": f"Bearer {TOKEN}"}


def create_course(pdf_path: str, instructions: str = "") -> str:
    """Submit a PDF and return the job_id."""
    with open(pdf_path, "rb") as f:
        files = {"pdf_file": (pdf_path.split("/")[-1], f, "application/pdf")}
        data = {}
        if instructions:
            data["user_instructions"] = instructions

        resp = requests.post(
            f"{API_BASE}/courses/create",
            headers=HEADERS,
            files=files,
            data=data,
        )
        resp.raise_for_status()
        return resp.json()["job_id"]


def poll_job(job_id: str) -> dict:
    """Poll until the job completes or fails. Returns the course dict."""
    while True:
        resp = requests.get(f"{API_BASE}/jobs/{job_id}", headers=HEADERS)
        resp.raise_for_status()
        data = resp.json()

        print(f"  [{data['status']}] {data.get('progress', '...')}")

        if data["status"] == "completed":
            return data["result"]
        if data["status"] == "failed":
            raise RuntimeError(data["error"])

        time.sleep(4)


# Usage
job_id = create_course("./textbook.pdf", "Target intermediate level")
course = poll_job(job_id)

print(f"Course: {course['course_name']}")
for i, mod in enumerate(course["modules"], 1):
    print(f"  Module {i}: {mod['module_name']}")
    print(f"    Lessons:    {len(mod['content_items'])}")
    print(f"    Quizzes:    {len(mod['quizzes'])}")
    print(f"    Flashcards: {len(mod['flashcards'])}")
```

### React Hook (complete integration)

```jsx
import { useState, useCallback, useRef } from 'react';

const API_BASE = '/api/v1';

export function useCourseCreation(token) {
  const [status, setStatus] = useState('idle');    // idle | submitting | polling | done | error
  const [progress, setProgress] = useState(null);  // "Planning curriculum..."
  const [course, setCourse] = useState(null);       // GeneratedCourse
  const [error, setError] = useState(null);
  const abortRef = useRef(false);

  const headers = token ? { Authorization: `Bearer ${token}` } : {};

  const submit = useCallback(async (pdfFile, instructions) => {
    abortRef.current = false;
    setStatus('submitting');
    setProgress(null);
    setCourse(null);
    setError(null);

    try {
      // ── Create job ──────────────────────────────────────────────────
      const body = new FormData();
      body.append('pdf_file', pdfFile);
      if (instructions) body.append('user_instructions', instructions);

      const createRes = await fetch(`${API_BASE}/courses/create`, {
        method: 'POST',
        headers,
        body,
      });
      if (!createRes.ok) throw new Error((await createRes.json()).detail);
      const { job_id } = await createRes.json();

      // ── Poll ────────────────────────────────────────────────────────
      setStatus('polling');

      while (!abortRef.current) {
        const pollRes = await fetch(`${API_BASE}/jobs/${job_id}`, { headers });
        if (!pollRes.ok) throw new Error((await pollRes.json()).detail);
        const data = await pollRes.json();

        setProgress(data.progress);

        if (data.status === 'completed') {
          setCourse(data.result);
          setStatus('done');
          return data.result;
        }
        if (data.status === 'failed') {
          throw new Error(data.error || 'Job failed');
        }

        await new Promise(r => setTimeout(r, 4000));
      }
    } catch (err) {
      setError(err.message);
      setStatus('error');
    }
  }, [token]);

  const cancel = useCallback(() => { abortRef.current = true; }, []);

  return { status, progress, course, error, submit, cancel };
}
```

**Usage in a component:**
```jsx
function App() {
  const { status, progress, course, error, submit } = useCourseCreation(myToken);

  return (
    <div>
      <input type="file" accept=".pdf" onChange={e => {
        submit(e.target.files[0], 'Focus on practical examples');
      }} />

      {status === 'polling' && <p>⏳ {progress ?? 'Processing...'}</p>}
      {status === 'error'   && <p>❌ {error}</p>}
      {status === 'done'    && <p>✅ {course.course_name} — {course.modules.length} modules</p>}
    </div>
  );
}
```

---

## Optional: API Key (additional layer)

If the server has `API_KEY` configured in its environment, **all** requests (except `/health`) also require:

```
X-API-Key: <configured-api-key>
```

This is a separate layer from JWT auth. Most deployments leave `API_KEY` empty (disabled).

---

## Optional: CORS

The server uses configurable CORS via `ALLOWED_ORIGINS`. For development it defaults to `["*"]`. In production, set it to your frontend's domain:

```env
ALLOWED_ORIGINS=["https://your-frontend.com"]
```
