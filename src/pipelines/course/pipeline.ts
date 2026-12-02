// Course pipeline: parse PDF → plan → generate modules (parallel, pushed live) →
// validate → publish → complete. Progress is checkpointed into jobs.result so a
// retried attempt resumes instead of regenerating (and re-pushing) finished modules.
import { z } from 'zod';
import { config } from '../../core/config.ts';
import { getJob, setProgress, setStatus } from '../../core/db.ts';
import { complete, completeJson, newUsage, parseJsonObject, type Msg, type Usage } from '../../services/llm.ts';
import * as api from '../../services/learnhub.ts';
import { parsePdf } from '../../services/pdf.ts';
import * as P from './prompts.ts';
import { estimateTokens, extractRelevantText, fitTextToBudget, splitIntoSections } from '../../services/text.ts';
import { PermanentError, retry, validator, zodMessage } from '../../core/util.ts';
import { ContentItem, FlashcardItem, GeneratedCourse, Module, QuizItem, toSeconds, type CourseConfig } from './schema.ts';

export interface CourseJobData {
  jobId: string;
  pdf: { type: 'file' | 'url'; value: string };
  userInstructions?: string | null;
  webhookUrl?: string | null;
  requestId?: string;
  courseConfig?: CourseConfig | null;
}

type Obj = Record<string, any>;
interface Plan { course_outline: Obj; total_modules: number; modules: Obj[] }
interface Checkpoint { _checkpoint: true; plan?: Plan; modules: Record<number, Obj>; pushed: string[] }
interface Push { base: string; courseId: string; auth: api.Auth; authExpired: boolean }

export async function runCourse(d: CourseJobData): Promise<void> {
  const row = await getJob(d.jobId);
  if (!row) throw new PermanentError(`Job ${d.jobId} not found.`);
  if (row.status === 'completed' || row.status === 'failed') return;

  const id = d.jobId;
  const cfg = d.courseConfig ?? null;
  const usage = newUsage();
  const cp: Checkpoint = row.result?._checkpoint ? { modules: {}, pushed: [], ...row.result } : { _checkpoint: true, modules: {}, pushed: [] };
  const push: Push | null = config.mainApiBaseUrl && row.destination_course_id
    ? { base: config.mainApiBaseUrl, courseId: row.destination_course_id, auth: { access: row.access_token, refresh: row.refresh_token }, authExpired: false }
    : null;
  // Serialise checkpoint writes so a slower write never overwrites a newer snapshot.
  let saving = Promise.resolve();
  const save = (progress: string) => (saving = saving.then(() => setProgress(id, progress, cp)));

  // 1. Parse
  await setStatus(id, 'parsing_pdf', 'Extracting text from PDF…');
  const t0 = Date.now();
  const pdf = await parsePdf(d.pdf);
  const tokens = estimateTokens(pdf), sections = splitIntoSections(pdf).length;
  console.info(`[course ${id}] parsed in ${((Date.now() - t0) / 1000).toFixed(1)}s — ${pdf.length} chars, ~${tokens} tokens, ${sections} sections`);

  // 2. Plan
  await setStatus(id, 'planning', `Planning course structure with AI (~20-30 s)… [${pdf.length.toLocaleString('en-US')} chars, ~${tokens.toLocaleString('en-US')} tokens, ${sections} sections]`);
  if (!cp.plan) {
    cp.plan = await plan(id, pdf, d.userInstructions ?? '', cfg, usage);
    await save('Course plan ready.');
    if (push) await api.pushCourseOutline(push.base, push.courseId, cp.plan.course_outline, cfg ?? {}, push.auth).catch((e) => console.warn(`[course ${id}] outline push: ${e}`));
  }

  // 3. Generate modules
  const done = Object.keys(cp.modules).length, n = cp.plan.modules.length;
  await setStatus(id, 'generating', done ? `Retrying ${n - done}/${n} module(s) that failed previously…` : `Generating ${n} modules in parallel (~30-60 s)…`);
  const modules = await executeModules(cp, pdf, cfg, push, usage, save);

  // 4. Validate
  await setStatus(id, 'validating', 'Validating generated course structure…');
  const outline = cp.plan.course_outline;
  const parsed = GeneratedCourse.safeParse({
    cover_url: null,
    course_name: outline.course_name ?? 'Untitled Course',
    course_duration: totalDuration(modules),
    course_des: outline.course_description ?? '',
    course_code: outline.course_code ?? '',
    is_private: false,
    creator_name: outline.creator_name ?? cfg?.creator_name ?? null,
    creator_email: null,
    certificate_title: outline.certificate_title ?? cfg?.certificate_title ?? null,
    modules,
  });
  if (!parsed.success) throw new PermanentError(`Course validation failed: ${zodMessage(parsed.error)}`);
  const course = parsed.data;

  // 5. Publish (failure here doesn't fail the job — the course is in jobs.result)
  if (push) {
    await setStatus(id, 'publishing', 'Saving course to your library…');
    await api.pushFullCourse(push.base, push.courseId, course, push.auth, new Set(cp.pushed))
      .catch((e) => console.error(`[course ${id}] full course push failed: ${e}`));
  }

  // 6. Complete — Claude Sonnet pricing ($3 / $15 per 1M tokens), as before.
  const actual_cost = Math.round(((usage.input_tokens / 1e6) * 3 + (usage.output_tokens / 1e6) * 15) * 1e4) / 1e4;
  const completed = await setStatus(id, 'completed', 'Course created successfully.', { result: { ...course, ai_usage: { ...usage, actual_cost } } });
  // false → another path (DLQ / duplicate attempt) already failed + refunded this job; drop our result.
  if (completed && d.webhookUrl) await api.sendWebhook(d.webhookUrl, { job_id: id, status: 'completed', request_id: d.requestId, course });
}

// ── Planner ──────────────────────────────────────────────────────────────────

const titleCase = (s: string) => s.replace(/_/g, ' ').replace(/\w\S*/g, (w) => w[0].toUpperCase() + w.slice(1).toLowerCase());

export function buildConfigBlock(c: CourseConfig): string {
  const l = ['\n═══ COURSE CONFIGURATION (follow these exactly) ═══'];
  if (c.course_title) l.push(`COURSE TITLE: ${c.course_title}`);
  if (c.course_code) l.push(`COURSE CODE: ${c.course_code}`);
  if (c.creator_name) l.push(`CREATOR: ${c.creator_name}`);
  if (c.target_audience) l.push(`TARGET AUDIENCE: ${c.target_audience}`);
  if (c.audience_level) l.push(`AUDIENCE LEVEL: ${titleCase(c.audience_level)}`);
  l.push(`TONE: ${c.tone.toUpperCase()} — ${P.TONE_DESCRIPTIONS[c.tone] ?? ''}`);
  if (c.min_chapters) {
    l.push(`CHAPTER COUNT: plan exactly ${c.min_chapters} regular content modules PLUS one final quiz-only assessment module at the end.`);
  } else {
    l.push(`DEPTH: ${c.depth.replace(/_/g, ' ').toUpperCase()} — plan exactly ${P.DEPTH_CHAPTER_RANGES[c.depth] ?? '8–10'} regular modules ` +
      'PLUS one final quiz-only assessment module at the end.');
  }
  if (c.min_lessons_per_chapter) l.push(`LESSONS PER MODULE: ${c.min_lessons_per_chapter} content lessons per module (minimum)`);
  if (c.focus_areas.length) l.push(`FOCUS AREAS: ${c.focus_areas.map(titleCase).join(', ')}`);
  l.push(`QUIZZES PER MODULE: ${c.quizzes_per_module} questions`);
  l.push(`FLASHCARDS PER MODULE: ${c.flashcards_per_module} cards`);
  l.push(`FINAL EXAM QUESTIONS: ${c.final_exam_questions}`);
  if (c.certificate_title) l.push(`CERTIFICATE TITLE: ${c.certificate_title}`);
  if (c.course_description_spirit) {
    l.push('\nCOURSE DESCRIPTION SPIRIT (write the course_description in this voice — ' +
      'do not copy it verbatim, let it inspire the tone and framing):\n' + c.course_description_spirit);
  }
  if (c.user_instructions) {
    l.push('\nUSER INSTRUCTIONS (apply throughout the entire course — these are the requester\'s baseline requirements):\n' + c.user_instructions);
  }
  l.push('═══ END CONFIGURATION ═══\n');
  return l.join('\n');
}

const continuationPrompt = (start: number, end: number) =>
  `Your previous response was cut off after generating modules 1–${start - 1}. Do NOT regenerate those — they were saved.\n\n` +
  `Continue generating ONLY modules ${start} through ${end}, using the same module schema as before:\n\n` +
  '{\n  "modules": [\n    {\n      "module_number": <integer>,\n      "module_name": "string",\n' +
  '      "module_description": "string  (3-5 warm, contextual sentences)",\n' +
  '      "key_topics": ["string  (specific, detailed topic names)"],\n      "content_items": [\n        {\n' +
  '          "content_name": "string",\n          "content_description": "string  (2-3 sentences)",\n' +
  '          "duration": "HH:MM:SS  (must be <= 00:20:00)",\n          "reward_points": 1\n        }\n      ],\n' +
  '      "quiz_count": <integer>,\n      "flashcard_count": <integer>\n    }\n  ]\n}\n\n' +
  `Return ONLY that JSON with modules ${start}-${end} filled in — no markdown fences, no preamble. reward_points MUST always be 1.`;

async function plan(jobId: string, pdf: string, extra: string, cfg: CourseConfig | null, usage: Usage): Promise<Plan> {
  const budget = Math.max(2_000, config.plannerContextTokens - 800 - 4_000);
  const docTokens = estimateTokens(pdf);
  const summarise = docTokens > config.summariseThresholdTokens && docTokens > budget * 3;
  const pdfText = await fitTextToBudget(pdf, budget, { summarise, usage });

  let user = `Analyse the following PDF content and create a detailed course plan.\n${cfg ? buildConfigBlock(cfg) : ''}\nPDF CONTENT:\n${pdfText}`;
  if (extra) user += `\n\nAdditional instructions from the requester:\n${extra}`;
  const messages: Msg[] = [{ role: 'user', content: user }];
  const llm = { system: P.PLANNER_SYSTEM_PROMPT, temperature: 0.4, usage };

  return retry(3, 'planner', async () => {
    let { text: raw, stopReason } = await complete({ ...llm, messages });
    const data = parseJsonObject(raw);
    let modules: Obj[] = data.modules ?? [];
    // Target = what the model declared or what the requester asked for, whichever is bigger.
    const target = Math.max(Number(data.total_modules) || 0, cfg?.min_chapters ?? 0);

    // Big courses overrun max_tokens mid-array (or the model undershoots): ask for just the missing modules.
    for (let round = 0; data.course_outline && target && round < 6 && modules.length < target; round++) {
      const last = modules.at(-1);
      if (stopReason === 'max_tokens' && last && !(last.module_name && last.content_items?.length)) modules = modules.slice(0, -1);
      try {
        const cont = await complete({ ...llm, messages: [...messages, { role: 'assistant', content: raw }, { role: 'user', content: continuationPrompt(modules.length + 1, target) }] });
        raw = cont.text; stopReason = cont.stopReason;
        const more: Obj[] = parseJsonObject(raw).modules ?? [];
        if (!more.length) break;
        modules = [...modules, ...more];
      } catch (e) {
        console.warn(`[planner ${jobId}] continuation failed (${e}) — proceeding with ${modules.length}/${target} modules.`);
        break;
      }
    }

    const outline: Obj = data.course_outline ?? {};
    if (cfg?.course_title) outline.course_name = cfg.course_title;
    if (cfg?.course_code) outline.course_code = cfg.course_code;
    if (cfg?.creator_name) outline.creator_name = cfg.creator_name;
    if (cfg?.certificate_title) outline.certificate_title = cfg.certificate_title;
    // The main server rejects module pushes for a nameless course, so never leave it empty.
    if (!outline.course_name) outline.course_name = `Untitled Course ${jobId.slice(0, 8)}`;
    console.info(`[planner ${jobId}] plan has ${modules.length} module(s)`);
    return { course_outline: outline, total_modules: modules.length, modules };
  });
}

// ── Executor ─────────────────────────────────────────────────────────────────

function courseMap(specs: Obj[], current: unknown): string {
  const lines = [`COURSE MAP (you are generating ▶ Module ${current})`, '───────────────────────────────────────────'];
  for (const m of specs) {
    const num = m.module_number ?? '?';
    const topics: string[] = m.key_topics ?? [];
    const desc: string = m.module_description ?? '';
    lines.push(`${num === current ? '▶ ' : '  '}Module ${num}: ${m.module_name ?? 'Untitled'} — ${desc ? desc.split('.')[0] + '.' : ''}` +
      `\n    Key topics: ${topics.slice(0, 6).join(', ')}${topics.length > 6 ? ', …' : ''}`);
  }
  return lines.join('\n');
}

/** Move the correct answer to a random slot so it isn't always optionA. */
export function shuffleQuizOptions(quizzes: Obj[]) {
  const fields = ['option_a', 'option_b', 'option_c', 'option_d'];
  const key = (f: string) => `option${f.slice(-1).toUpperCase()}`;
  for (const q of quizzes) {
    const correctField = `option_${String(q.correct_option ?? '').slice(-1).toLowerCase()}`;
    if (!fields.includes(correctField)) continue;
    const present = fields.filter((f) => q[f]);
    if (present.length < 2) continue;
    const correct = q[correctField];
    const values = present.map((f) => q[f]);
    const slots = [...present];
    for (let i = slots.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [slots[i], slots[j]] = [slots[j], slots[i]];
    }
    slots.forEach((f, i) => { q[f] = values[i]; });
    q.correct_option = key(present.find((f) => q[f] === correct)!);
  }
}

const ContentPiece = z.object({ module_name: z.string().refine((s) => s.trim(), 'module_name is required.'), module_description: z.string().nullish(), content_items: z.array(ContentItem).min(1, 'Module has 0 content_items — LLM response was likely truncated.') });
const QuizPiece = z.object({ quizzes: z.array(QuizItem).min(1, 'Module has 0 quiz questions — LLM response was likely truncated. All quizzes must be present.') });
const FlashPiece = z.object({ flashcards: z.array(FlashcardItem).min(1, 'Module has 0 flashcards — LLM response was likely truncated. All flashcards must be present.') });
const FinalPiece = Module.extend({
  quizzes: z.array(QuizItem).min(1, 'Final module must have at least 1 quiz question.'),
  content_items: z.array(z.unknown()).max(0, 'Final module must not contain content_items — only quizzes allowed.').default([]),
  flashcards: z.array(z.unknown()).max(0, 'Final module must not contain flashcards — only quizzes allowed.').default([]),
});

async function pushShell(push: Push | null, mod: Obj): Promise<string | null> {
  if (!push || push.authExpired) return null;
  try { return await api.pushModule(push.base, push.courseId, mod, push.auth); } catch (e) {
    if (!(e instanceof api.AuthExpiredError)) throw e;
    console.warn('[executor] real-time push auth expired — disabling push for the rest of the job.');
    push.authExpired = true;
    return null;
  }
}
async function pushItems(push: Push | null, remoteId: string | null, kind: 'quizzes' | 'flashcards', items: Obj[]): Promise<boolean> {
  if (!push || !remoteId || push.authExpired) return false;
  try { return await api.pushModuleItems(push.base, remoteId, kind, items, push.auth); } catch (e) {
    if (!(e instanceof api.AuthExpiredError)) throw e;
    push.authExpired = true;
    return false;
  }
}

/** One module = content first, then quizzes + flashcards concurrently; each piece is pushed live the moment it's ready. */
async function generateModule(spec: Obj, idx: number, specs: Obj[], outline: Obj, pdf: string, cfg: CourseConfig | null,
  isFinal: boolean, push: Push | null, usage: Usage): Promise<{ module: Obj; pushedLive: boolean }> {
  const num = spec.module_number ?? idx + 1;
  const name = spec.module_name ?? `Module ${num}`;
  const map = courseMap(specs, num);
  const ask = <T>(system: string, user: string, label: string, validate: (d: unknown) => T) => completeJson({
    system, messages: [{ role: 'user', content: user }], model: config.bedrock.executorModel, temperature: 0.2, usage,
    label: `module ${num} ${label}`, validate,
  });
  const order = { modOrder: num, isFinal };

  if (isFinal) {
    const user = `Generate the FINAL ASSESSMENT MODULE for this course.\n\n${map}\n\nCOURSE OUTLINE:${JSON.stringify(outline)}\n` +
      `Write exactly ${cfg?.final_exam_questions ?? 25} quiz questions spanning ALL modules.\n` +
      'Return ONLY valid JSON with module_name, module_description, and quizzes.';
    const data = await ask(P.FINAL_MODULE_SYSTEM_PROMPT, user, 'final assessment', validator(FinalPiece));
    shuffleQuizOptions(data.quizzes);
    const shell = { module_name: data.module_name, module_description: data.module_description, content_items: [] };
    const remoteId = await pushShell(push, { ...shell, ...order });
    const quizPushed = await pushItems(push, remoteId, 'quizzes', data.quizzes);
    return { module: { ...shell, quizzes: data.quizzes, flashcards: [] }, pushedLive: !!remoteId && quizPushed };
  }

  const snippet = extractRelevantText(pdf, [name, ...(spec.key_topics ?? [])], config.executorModuleContextTokens);
  const nQuiz = cfg?.quizzes_per_module ?? 8, nFlash = cfg?.flashcards_per_module ?? 8;
  let targets = `\nMODULE TARGETS (follow exactly):\n  • Quiz questions: ${nQuiz}\n  • Flashcards: ${nFlash}\n`;
  if (cfg?.min_lessons_per_chapter) targets += `  • Content lessons: ${cfg.min_lessons_per_chapter} minimum\n`;
  if (cfg?.user_instructions) targets += `\nUSER INSTRUCTIONS (apply to this module):\n${cfg.user_instructions}\n`;
  if (cfg?.tone) targets += `  • Tone: ${cfg.tone.toUpperCase()} — ${P.TONE_DESCRIPTIONS[cfg.tone] ?? ''}\n`;
  const specJson = JSON.stringify(spec);

  const content = await ask(P.CONTENT_SYSTEM_PROMPT,
    `Generate content for MODULE ${num}: "${name}".\n\n${map}\n${targets}\nSPEC:${specJson}\nCOURSE:${JSON.stringify(outline)}\nSOURCE:\n${snippet}\nReturn ONLY valid JSON.`,
    'content', validator(ContentPiece));
  const remoteId = await pushShell(push, { ...content, ...order }); // learners see the lesson while assessments generate

  const shared = `MODULE ${num}: "${name}".\n\n${map}\n${targets}\nSPEC:${specJson}\nSOURCE:\n${snippet}\n` +
    `FINISHED LESSON CONTENT (for terminology/tone — do not repeat it):\n${JSON.stringify({ module_name: content.module_name, module_description: content.module_description, content_items: content.content_items })}\n`;
  const [quizPart, flashPart] = await Promise.all([
    ask(P.QUIZ_SYSTEM_PROMPT, shared + `Write exactly ${nQuiz} quiz questions. Return ONLY valid JSON.`, 'quizzes', validator(QuizPiece))
      .then(async (d) => { shuffleQuizOptions(d.quizzes); return { items: d.quizzes, pushed: await pushItems(push, remoteId, 'quizzes', d.quizzes) }; }),
    ask(P.FLASHCARD_SYSTEM_PROMPT, shared + `Write exactly ${nFlash} flashcards. Return ONLY valid JSON.`, 'flashcards', validator(FlashPiece))
      .then(async (d) => ({ items: d.flashcards, pushed: await pushItems(push, remoteId, 'flashcards', d.flashcards) })),
  ]);
  return {
    module: { ...content, quizzes: quizPart.items, flashcards: flashPart.items },
    pushedLive: !!remoteId && quizPart.pushed && flashPart.pushed,
  };
}

/** All modules in parallel (LLM calls capped globally); failed modules get two more rounds, finished ones are kept. */
async function executeModules(cp: Checkpoint, pdf: string, cfg: CourseConfig | null, push: Push | null, usage: Usage,
  save: (progress: string) => Promise<void>): Promise<Obj[]> {
  const { modules: specs, course_outline: outline } = cp.plan!;
  if (!specs.length) throw new PermanentError('Planner produced a course plan with zero modules.');
  const finalIdx = specs.length - 1; // last module is the quiz-only final assessment
  for (let round = 0; ; round++) {
    const pending = specs.map((_, i) => i).filter((i) => !cp.modules[i]);
    if (!pending.length) break;
    const errors: string[] = [];
    await Promise.all(pending.map(async (i) => {
      try {
        const { module, pushedLive } = await generateModule(specs[i], i, specs, outline, pdf, cfg, i === finalIdx, push, usage);
        cp.modules[i] = { ...module, modOrder: specs[i].module_number ?? i + 1, isFinal: i === finalIdx };
        if (pushedLive) cp.pushed.push(module.module_name); // fully live → skip in the final push
        await save(`Generated ${Object.keys(cp.modules).length}/${specs.length} module(s)…`);
      } catch (e) {
        errors.push(String(e instanceof Error ? e.message : e));
      }
    }));
    if (errors.length && round >= 2) throw new Error(`Executor failed for ${errors.length}/${specs.length} module(s): ${errors.join('; ')}`);
  }
  return specs.map((_, i) => cp.modules[i]);
}

function totalDuration(modules: Obj[]): string {
  const secs = modules.flatMap((m) => m.content_items ?? []).reduce((t: number, c: Obj) => {
    const v = toSeconds(c.content_duration ?? '00:00:00');
    return Number.isFinite(v) ? t + v : t;
  }, 0);
  const pad = (v: number) => String(Math.floor(v)).padStart(2, '0');
  return `${pad(secs / 3600)}:${pad((secs % 3600) / 60)}:${pad(secs % 60)}`;
}
