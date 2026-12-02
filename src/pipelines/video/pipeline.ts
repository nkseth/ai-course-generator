// Video pipeline: script writer → director (style bible + per-scene prompts) →
// render each scene on OpenRouter (sequential; last frame of clip N anchors clip N+1)
// → ffmpeg cross-fade → upload via main-API presigned URLs → publish.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { config } from '../../core/config.ts';
import { getJob, setProgress, setStatus } from '../../core/db.ts';
import { completeJson } from '../../services/llm.ts';
import * as api from '../../services/learnhub.ts';
import { DIRECTOR_SYSTEM_TEMPLATE, DIRECTOR_USER_TEMPLATE, fmt, SCRIPT_SYSTEM_TEMPLATE, SCRIPT_USER_TEMPLATE } from './prompts.ts';
import { DirectedVideo, VideoScript } from './schema.ts';
import { PermanentError, retry, sleep, validator } from '../../core/util.ts';

const run = promisify(execFile);
const MAX_CLIP_SECONDS = 10;
const XFADE = 0.3;

export interface VideoJobData {
  jobId: string;
  topic: string;
  durationSeconds: number;
  aspectRatio: '16:9' | '9:16' | '1:1';
  modelId?: string | null;
  webhookUrl?: string | null;
  requestId?: string;
  characterImages?: { name: string; image_url: string }[] | null;
  firstFrameImageUrl?: string | null;
}

/** Seed fixed per job (stable across retries) so every scene shares the model's random init. */
export const seedFor = (jobId: string) => createHash('sha256').update(jobId).digest().readUInt32BE(0) & 0x7fffffff;

export async function runVideo(d: VideoJobData): Promise<void> {
  const row = await getJob(d.jobId);
  if (!row) throw new PermanentError(`Job ${d.jobId} not found.`);
  if (row.status === 'completed' || row.status === 'failed') return;
  const id = d.jobId;
  const auth: api.Auth = { access: row.access_token, refresh: row.refresh_token };
  const base = config.mainApiBaseUrl, videoId = row.destination_course_id;
  const remote = (s: string) => (base && videoId ? api.updateVideoStatus(base, videoId, s, auth) : Promise.resolve());
  const canUpload = !!(base && auth.access);
  if (videoId && !canUpload) throw new PermanentError('Cannot update the destination video without both an access token and MAIN_API_BASE_URL.');
  const llm = { temperature: 0.7, maxTokens: 8192 };

  await remote('queued');

  // 1. Script
  await setStatus(id, 'planning', 'Script writer is drafting the video script…');
  await remote('writing_script');
  const nScenes = Math.max(1, Math.ceil(d.durationSeconds / MAX_CLIP_SECONDS));
  const script = await completeJson({
    ...llm, label: 'script_writer', validate: validator(VideoScript),
    system: fmt(SCRIPT_SYSTEM_TEMPLATE, { n_scenes: nScenes, max_clip: MAX_CLIP_SECONDS, total_seconds: d.durationSeconds }),
    messages: [{ role: 'user', content: fmt(SCRIPT_USER_TEMPLATE, { topic: d.topic, total_seconds: d.durationSeconds, n_scenes: nScenes }) }],
  });

  // 2. Direction
  const chars = d.characterImages ?? [];
  await setStatus(id, 'generating', `Director is crafting visual direction for ${script.scenes.length} scenes…`);
  await remote('directing');
  const hint = chars.length
    ? `NOTE: The caller has supplied reference images for these characters: ${chars.map((c) => `"${c.name}"`).join(', ')}. ` +
      'These images will be injected into each scene generation request for that character automatically — make absolutely sure your ' +
      'visual descriptions are precise and consistent so the reference image and the text prompt reinforce each other.'
    : '';
  const directed = await completeJson({
    ...llm, label: 'director', validate: validator(DirectedVideo),
    system: fmt(DIRECTOR_SYSTEM_TEMPLATE, { seed: seedFor(id), aspect_ratio: d.aspectRatio, character_image_hint: hint }),
    messages: [{ role: 'user', content: fmt(DIRECTOR_USER_TEMPLATE, { script_json: JSON.stringify(script, null, 2) }) }],
  });

  // 3. Render, store, compile
  const imageFor = new Map(chars.filter((c) => c.name && c.image_url).map((c) => [c.name.toLowerCase(), c.image_url]));
  const scenes = directed.directed_scenes;
  const store = async (path: string, key: string) => canUpload
    ? api.uploadBytes(base, key, await readFile(path), auth)
    : saveLocal(path, key); // no upload configured → keep it on disk
  const tmp = await mkdtemp(join(tmpdir(), `video_${id}_`));
  const clips: Record<string, any>[] = [];
  const clipPaths: string[] = [];
  let compiledUrl: string;
  try {
    let prevFrame: string | null = null;
    for (const [i, sc] of scenes.entries()) {
      const label = `scene ${sc.scene_number}`;
      const frame = i === 0 ? d.firstFrameImageUrl ?? null : prevFrame;
      const ref = sc.characters_in_scene.map((n) => imageFor.get(n.toLowerCase())).find(Boolean) ?? null;
      await setProgress(id, `Rendering clip ${i + 1}/${scenes.length}: '${sc.title}' (${sc.duration_seconds}s) …`);
      const path = join(tmp, `scene_${String(sc.scene_number).padStart(3, '0')}.mp4`);
      const generationId = await retry(2, label, async () => {
        const { genId, pollUrl } = await submitClip(sc.visual_prompt, sc.duration_seconds, directed.style_bible.seed, d.aspectRatio, d.modelId, frame, ref);
        await download(await pollClip(pollUrl), path);
        return genId;
      });
      clipPaths.push(path);
      prevFrame = await lastFrame(path, tmp);
      await setProgress(id, `Uploading clip ${i + 1}/${scenes.length} …`);
      const url = await store(path, `videos/${id}/scene_${String(sc.scene_number).padStart(3, '0')}.mp4`);
      clips.push({ scene_number: sc.scene_number, title: sc.title, duration_seconds: sc.duration_seconds, generation_id: generationId, s3_url: url, visual_prompt: sc.visual_prompt });
      await remote('generating');
    }
    if (clips.length === 1) compiledUrl = clips[0].s3_url;
    else {
      await setProgress(id, `Compiling ${clips.length} clips into final video …`);
      const out = join(tmp, 'compiled.mp4');
      await concat(clipPaths, out);
      compiledUrl = await store(out, `videos/${id}/compiled.mp4`);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }

  // 4. Publish + complete
  const result = {
    title: directed.title, total_duration_seconds: directed.total_duration_seconds, aspect_ratio: d.aspectRatio,
    script, style_bible: directed.style_bible, clips, clip_urls: clips.map((c) => c.s3_url), compiled_video_url: compiledUrl,
  };
  if (base && videoId && !(await api.pushVideoResult(base, videoId, result, auth))) {
    throw new PermanentError('push_video_result failed; destination video was not updated.');
  }
  const completed = await setStatus(id, 'completed', `Video complete — ${clips.length} clip(s) ready. Compiled video available.`, { result });
  if (completed && d.webhookUrl) {
    await api.sendWebhook(d.webhookUrl, { job_id: id, status: 'completed', request_id: d.requestId, clip_urls: result.clip_urls, total_clips: clips.length, compiled_video_url: compiledUrl });
  }
}

// ── OpenRouter ───────────────────────────────────────────────────────────────

const orHeaders = () => ({
  'Content-Type': 'application/json', Authorization: `Bearer ${config.openrouter.apiKey}`,
  'HTTP-Referer': 'https://coursecreation.ai', 'X-Title': 'CourseCreation Video Agent',
});

async function submitClip(prompt: string, duration: number, seed: number, aspect: string, model: string | null | undefined,
  frameImage: string | null, refImage: string | null) {
  const r = await fetch(`${config.openrouter.baseUrl}/videos`, {
    method: 'POST', headers: orHeaders(), signal: AbortSignal.timeout(60_000),
    body: JSON.stringify({
      model: model || config.openrouter.videoModel, prompt, aspect_ratio: aspect, seed,
      ...(duration ? { duration } : {}),
      // frame_images pins the literal first frame; input_references only guides character look.
      ...(frameImage ? { frame_images: [{ image_url: { url: frameImage }, type: 'image_url', frame_type: 'first_frame' }] } : {}),
      ...(refImage ? { input_references: [{ type: 'image_url', image_url: { url: refImage } }] } : {}),
    }),
  });
  if (!r.ok) throw new Error(`OpenRouter submit HTTP ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const data = await r.json() as { id?: string; polling_url?: string };
  if (!data.id) throw new Error(`OpenRouter /videos returned no id: ${JSON.stringify(data).slice(0, 300)}`);
  return { genId: data.id, pollUrl: data.polling_url || `${config.openrouter.baseUrl}/videos/${data.id}` };
}

async function pollClip(pollUrl: string): Promise<string> {
  const deadline = Date.now() + config.openrouter.clipMaxWaitSeconds * 1000;
  while (Date.now() < deadline) {
    const r = await fetch(pollUrl, { headers: orHeaders(), signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`OpenRouter poll HTTP ${r.status}`);
    const d = await r.json() as Record<string, any>;
    if (d.status === 'completed') {
      const url = d.unsigned_urls?.[0] || d.asset_url || d.video?.url;
      if (!url) throw new Error(`Generation completed but no URL found (keys: ${Object.keys(d)})`);
      return url;
    }
    if (['failed', 'error', 'cancelled'].includes(d.status)) throw new Error(`OpenRouter generation ended with status '${d.status}': ${d.error || d.message || 'no detail'}`);
    await sleep(5000);
  }
  throw new Error(`Video generation did not complete within ${config.openrouter.clipMaxWaitSeconds} seconds.`);
}

async function download(url: string, dest: string) {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${config.openrouter.apiKey}` }, signal: AbortSignal.timeout(180_000) });
  if (!r.ok) throw new Error(`Clip download HTTP ${r.status}`);
  await writeFile(dest, new Uint8Array(await r.arrayBuffer()));
}

async function saveLocal(path: string, key: string): Promise<string> {
  const dest = resolve(config.outputDir, key.replace(/^videos\//, ''));
  await mkdir(resolve(dest, '..'), { recursive: true });
  await copyFile(path, dest);
  return `file://${dest}`;
}

// ── ffmpeg ───────────────────────────────────────────────────────────────────

/** Last frame as a JPEG data URI (continuity anchor for the next scene); null on failure. */
async function lastFrame(clip: string, dir: string): Promise<string | null> {
  const out = join(dir, `_lastframe_${Date.now()}.jpg`);
  try {
    await run('ffmpeg', ['-y', '-sseof', '-1', '-i', clip, '-vframes', '1', '-q:v', '3', out], { timeout: 30_000 });
    return `data:image/jpeg;base64,${(await readFile(out)).toString('base64')}`;
  } catch (e) {
    console.warn(`[video] last-frame extraction failed: ${e}`);
    return null;
  } finally { await rm(out, { force: true }); }
}

async function duration(clip: string): Promise<number | null> {
  try {
    const { stdout } = await run('ffprobe', ['-v', 'quiet', '-show_entries', 'format=duration', '-of', 'csv=p=0', clip], { timeout: 15_000 });
    const v = parseFloat(stdout);
    return Number.isFinite(v) ? v : null;
  } catch { return null; }
}

/** Cross-fade concat (re-encode); falls back to lossless stream-copy concat. */
export async function concat(clips: string[], out: string) {
  const durs = await Promise.all(clips.map(duration));
  if (durs.every((v) => v !== null)) {
    let prev = '0:v', offset = 0;
    const filters = clips.slice(1).map((_, k) => {
      const i = k + 1, label = `v${i}`;
      offset += durs[i - 1]! - XFADE;
      const f = `[${prev}][${i}:v]xfade=transition=fade:duration=${XFADE}:offset=${offset.toFixed(4)}[${label}]`;
      prev = label;
      return f;
    });
    try {
      await run('ffmpeg', ['-y', ...clips.flatMap((c) => ['-i', c]), '-filter_complex', filters.join(';'), '-map', `[${prev}]`,
        '-an', '-c:v', 'libx264', '-crf', '18', '-preset', 'fast', '-movflags', '+faststart', out], { timeout: 600_000, maxBuffer: 1 << 26 });
      return;
    } catch (e) { console.warn(`[video] xfade concat failed, falling back to stream copy: ${String(e).slice(-500)}`); }
  }
  const list = `${out}.txt`;
  await writeFile(list, clips.map((c) => `file '${c.replace(/'/g, "'\\''")}'`).join('\n'));
  try {
    await run('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', out], { timeout: 600_000, maxBuffer: 1 << 26 });
  } finally { await rm(list, { force: true }); }
}
