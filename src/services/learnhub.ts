// Calls back into the LearnHub main API (course/video records, presigned uploads,
// webhooks). Request shapes are copied exactly from the Python app — they are a
// contract with the main API, including its quirks (/quizes, snake vs camel keys).
import { limiter } from '../core/util.ts';

export interface Auth { access?: string | null; refresh?: string | null }

/** The worker can't refresh user sessions, so a 401 means publishing must stop. */
export class AuthExpiredError extends Error {}

const headers = (a: Auth) => ({
  'Content-Type': 'application/json',
  ...(a.access ? { Authorization: `Bearer ${a.access}` } : {}),
  ...(a.refresh ? { 'x-learnhub-refresher': a.refresh } : {}),
});

/** JSON body on success, null on any failure (logged). Throws AuthExpiredError on 401. */
export async function call(method: string, url: string, auth: Auth, body?: unknown): Promise<any | null> {
  try {
    const r = await fetch(url, {
      method, headers: headers(auth), signal: AbortSignal.timeout(30_000),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (r.status === 401) throw new AuthExpiredError(`401 Unauthorized from ${url}`);
    const text = await r.text();
    if (!r.ok) { console.warn(`[push] ${method} ${url} → HTTP ${r.status}: ${text.slice(0, 300)}`); return null; }
    return JSON.parse(text);
  } catch (e) {
    if (e instanceof AuthExpiredError) throw e;
    console.warn(`[push] ${method} ${url} failed: ${e}`);
    return null;
  }
}

/** The main API interpolates text into MySQL unparameterised; a straight apostrophe breaks it. */
export const s = (t: unknown) => (t ? String(t).replace(/'/g, '’') : '');

/** courseCode is UNIQUE upstream: `<BASE(<=20)>-<last 8 of unique hint>`. */
export function uniqueCourseCode(preferred?: string | null, titleHint?: string | null, uniqueHint?: string | null): string {
  const clean = (v?: string | null) => (v ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  const base = clean(preferred) || clean(titleHint).slice(0, 12) || 'COURSE';
  const seed = clean(uniqueHint) || crypto.randomUUID().replace(/-/g, '').toUpperCase();
  return `${base.slice(0, 20)}-${seed.slice(-8)}`;
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const unwrap = (b: unknown): Record<string, any> => (isObj(b) ? (isObj(b.result) ? b.result : isObj(b.data) ? b.data : b) : {});

export async function sendWebhook(url: string, payload: unknown) {
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(30_000) });
    if (!r.ok) console.error(`[webhook] ${url} → HTTP ${r.status}`);
  } catch (e) { console.error(`[webhook] ${url} failed: ${e}`); }
}

/** Write aiJobID onto the placeholder record so the frontend can resume after reload. PUT (the PATCH route ignores aiJobID). */
export async function setAiJobId(base: string, kind: 'courses' | 'videos', id: string, jobId: string, auth: Auth) {
  return (await call('PUT', `${base}/${kind}/${id}`, auth, { aiJobID: jobId })) !== null;
}

// ── Course ───────────────────────────────────────────────────────────────────

/** Course PUT is a full replace; on failure (e.g. duplicate name) retry once with the id appended. */
async function putCourse(base: string, courseId: string, update: Record<string, any>, auth: Auth) {
  const url = `${base}/courses/${courseId}`;
  let res = await call('PUT', url, auth, update);
  if (res === null && update.courseName) {
    const retryUpdate = { ...update, courseName: `${update.courseName} ${courseId}` };
    res = await call('PUT', url, auth, retryUpdate);
    if (res !== null) update.courseName = retryUpdate.courseName;
  }
  return res;
}

const getCourse = async (base: string, id: string, auth: Auth) => unwrap(await call('GET', `${base}/courses/${id}`, auth));

/** As soon as the plan exists, swap the placeholder title/description for the real ones. */
export async function pushCourseOutline(base: string, courseId: string, outline: Record<string, any>, cfg: Record<string, any>, auth: Auth) {
  const rec = await getCourse(base, courseId, auth);
  const code = uniqueCourseCode(cfg.course_code || outline.course_code, outline.course_name, courseId);
  const res = await putCourse(base, courseId, {
    courseName: s(cfg.course_title || outline.course_name || rec.courseName || ''),
    courseDes: s(outline.course_description || rec.courseDes),
    courseDuration: outline.estimated_total_duration || rec.courseDuration || '00:00:00',
    courseCode: rec.courseCode || code,
    coverURL: rec.coverURL || '',
    isPrivate: rec.isPrivate ? 1 : 0,
    creatorName: cfg.creator_name || rec.creatorName || '',
    creatorEmail: rec.creatorEmail || '',
    aiStatus: 'generating',
    aiGenerated: 1,
    aiJobID: rec.aiJobID,
  }, auth);
  if (res === null) console.warn(`[push] course outline PUT failed for course ${courseId}`);
}

/** Real-time per-module push. Returns the remote module id. */
export async function pushModule(base: string, courseId: string, mod: Record<string, any>, auth: Auth): Promise<string | null> {
  const res = await call('POST', `${base}/courses/${courseId}/modules`, auth, {
    module_name: mod.module_name ?? '', module_description: mod.module_description ?? '',
    mod_order: mod.modOrder, is_final: mod.isFinal ?? false, content_items: mod.content_items ?? [],
  });
  return res ? String(res.id ?? res.module_id ?? '') || null : null;
}

export async function pushModuleItems(base: string, moduleId: string, kind: 'quizzes' | 'flashcards', items: unknown[], auth: Auth) {
  if (!items.length) return true;
  return (await call('POST', `${base}/modules/${moduleId}/${kind}`, auth, { [kind]: items })) !== null;
}

/** Mark the placeholder course failed ("Failed - " prefix, aiStatus=failed), replaying its other fields (full-replace PUT). */
export async function markCourseFailed(base: string, courseId: string, auth: Auth) {
  const rec = await getCourse(base, courseId, auth);
  const name: string = rec.courseName || rec.course_name || 'Untitled Course';
  await call('PUT', `${base}/courses/${courseId}`, auth, {
    courseName: s(name.startsWith('Failed - ') ? name : `Failed - ${name}`),
    courseDes: s(rec.courseDes),
    courseDuration: rec.courseDuration || '00:00:00',
    courseCode: rec.courseCode || uniqueCourseCode(null, null, courseId),
    coverURL: rec.coverURL || '',
    isPrivate: rec.isPrivate ? 1 : 0,
    creatorName: rec.creatorName || '',
    creatorEmail: rec.creatorEmail || '',
    aiStatus: 'failed',
    aiGenerated: rec.aiGenerated ? 1 : 0,
  });
}

/**
 * Populate the placeholder course with everything generated: course fields, then
 * modules (skipping ones already pushed live), then per-module children one POST
 * per record (the API has no bulk endpoint here), 5 modules at a time.
 */
export async function pushFullCourse(base: string, courseId: string, course: Record<string, any>, auth: Auth, skipModules: Set<string>) {
  let failed = 0;
  const rec = await getCourse(base, courseId, auth);
  const updated = await putCourse(base, courseId, {
    courseName: s(course.course_name),
    courseDes: s(course.course_des),
    courseDuration: course.course_duration || '00:00:00',
    courseCode: rec.courseCode || uniqueCourseCode(course.course_code, course.course_name, courseId),
    coverURL: course.cover_url || '',
    isPrivate: course.is_private ? 1 : 0,
    creatorName: course.creator_name || '',
    creatorEmail: course.creator_email || '',
    aiStatus: 'created',
    aiGenerated: 1,
    aiJobID: rec.aiJobID,
  }, auth);
  if (updated === null) failed++;

  const modules: Record<string, any>[] = (course.modules ?? []).filter((m: any) => !skipModules.has(m.module_name));
  for (const [idx, m] of modules.entries()) {
    const res = await call('POST', `${base}/courses/${courseId}/modules`, auth, {
      modName: s(m.module_name), modDes: s(m.module_description), isFinal: m.isFinal ? 1 : 0,
      passingPoints: m.passingPoints || 1, modOrder: m.modOrder || (m.isFinal ? 127 : idx + 1),
    });
    if (res === null) failed++;
  }

  const fetched = await call('GET', `${base}/courses/${courseId}/modules`, auth);
  const list: any[] = Array.isArray(fetched) ? fetched : (fetched?.result || fetched?.data || fetched?.modules || []);
  const idByName = new Map(list.map((m): [string, string] => [s(m.modName || m.modname || ''), String(m.modID || m.moduleID || m.id || '')]).filter(([, id]) => id));

  const slot = limiter(5);
  let authExpired = false;
  const results = await Promise.all(modules.map((m) => slot(async () => {
    if (authExpired) return 1;
    const modId = idByName.get(s(m.module_name));
    if (!modId) { console.warn(`[push] no modID for module '${m.module_name}'`); return 1; }
    const url = `${base}/courses/${courseId}/modules/${modId}`;
    let bad = 0;
    const post = async (path: string, body: unknown) => { if ((await call('POST', `${url}/${path}`, auth, body)) === null) bad++; };
    try {
      for (const [i, c] of (m.content_items ?? []).entries()) {
        await post('contents', {
          contentName: s(c.content_name), contentDes: s(c.content_des), rewardPoints: c.reward_points || 1,
          contentDuration: c.content_duration || '00:00:00', coverURL: c.cover_url || null, videoURL: c.video_url || null,
          contentOrder: c.contentOrder || i + 1,
        });
      }
      for (const f of m.flashcards ?? []) {
        await post('flashcards', { flashQuestion: s(f.flash_question), flashAnswer: s(f.flash_answer), rewardPoints: f.reward_points || 1, coverURL: f.cover_url || '' });
      }
      for (const q of m.quizzes ?? []) { // endpoint really is /quizes
        await post('quizes', {
          quizQuestion: s(q.quiz_question), optionA: s(q.option_a), optionB: s(q.option_b), optionC: s(q.option_c), optionD: s(q.option_d),
          correctOption: q.correct_option || 'optionA', rewardPoints: q.reward_points || 1,
        });
      }
    } catch (e) {
      if (e instanceof AuthExpiredError) authExpired = true; else console.warn(`[push] module '${m.module_name}': ${e}`);
      bad++;
    }
    return bad;
  })));
  failed += results.reduce((a, b) => a + b, 0);
  if (failed) console.warn(`[push] full course ${courseId}: ${failed} failed push(es)`);
}

// ── Video ────────────────────────────────────────────────────────────────────

export async function updateVideoStatus(base: string, videoId: string, aiStatus: string, auth: Auth) {
  try { await call('PUT', `${base}/videos/${videoId}`, auth, { aiStatus }); } catch (e) { console.warn(`[push] video status: ${e}`); }
}

export async function markVideoFailed(base: string, videoId: string, auth: Auth) {
  const rec = unwrap(await call('GET', `${base}/videos/${videoId}`, auth));
  const name: string = rec.videoName || rec.title || 'Untitled Video';
  await call('PUT', `${base}/videos/${videoId}`, auth, { aiStatus: 'failed', videoName: s(name.startsWith('Failed - ') ? name : `Failed - ${name}`) });
}

export async function pushVideoResult(base: string, videoId: string, v: Record<string, any>, auth: Auth) {
  return (await call('PUT', `${base}/videos/${videoId}`, auth, {
    aiStatus: 'created', aiGenerated: 1, videoURL: v.compiled_video_url || '',
    videoName: s(v.title), videoDes: s(v.script?.narrative_overview),
  })) !== null;
}

/** Upload via a presigned PUT URL issued by the main API (keeps AWS creds off this server). */
export async function uploadBytes(base: string, key: string, bytes: Uint8Array, auth: Auth): Promise<string> {
  const r = await fetch(`${base}/coverURL`, {
    method: 'PUT', headers: headers(auth), body: JSON.stringify({ Key: key, ContentType: 'video/mp4' }), signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`coverURL HTTP ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const d = await r.json() as Record<string, string>;
  const putUrl = d.signedURL || d.signedUrl || d.upload_url || d.uploadUrl || d.putUrl || d.url;
  if (!putUrl) throw new Error(`coverURL returned an unexpected shape (keys: ${Object.keys(d)})`);
  const up = await fetch(putUrl, { method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: new Uint8Array(bytes), signal: AbortSignal.timeout(300_000) });
  if (!up.ok) throw new Error(`presigned PUT HTTP ${up.status}`);
  return d.objectUrl || d.object_url || d.finalUrl || d.fileUrl || d.key || key;
}
