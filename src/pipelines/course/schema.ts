import { z } from 'zod';

const required = (msg: string) => z.string().refine((v) => v.trim().length > 0, msg);
const optStr = z.string().nullable().default(null);
const points = z.coerce.number().int().min(1, 'Reward points must be at least 1');
const hhmmss = (label: string) => z.string().regex(/^\d+:\d+:\d+$/, `${label} must be in HH:MM:SS format`);
export const toSeconds = (d: string) => d.split(':').reduce((acc, p) => acc * 60 + Number(p), 0);

export const ContentItem = z.object({
  cover_url: optStr,
  video_url: optStr,
  content_name: required('Content name is required.'),
  content_des: optStr,
  reward_points: points,
  content_duration: hhmmss('Content Duration').refine((d) => toSeconds(d) <= 20 * 60, 'Video duration cannot exceed 20 minutes.'),
});

export const FlashcardItem = z.object({
  flash_question: required('Question is required'),
  flash_answer: required('Answer is required'),
  reward_points: points,
  cover_url: optStr,
});

const OPTION_FIELD = { optionA: 'option_a', optionB: 'option_b', optionC: 'option_c', optionD: 'option_d' } as const;
export const QuizItem = z.object({
  quiz_question: required('Question is required'),
  option_a: optStr, option_b: optStr, option_c: optStr, option_d: optStr,
  correct_option: z.enum(['optionA', 'optionB', 'optionC', 'optionD'], 'Correct option is required'),
  reward_points: points,
}).superRefine((q, ctx) => {
  const filled = [q.option_a, q.option_b, q.option_c, q.option_d].filter((o) => o?.trim());
  if (filled.length < 2) ctx.addIssue({ code: 'custom', message: 'At least two options are required' });
  if (!q[OPTION_FIELD[q.correct_option]]?.trim()) ctx.addIssue({ code: 'custom', message: 'Selected correct option must have content' });
});

export const Module = z.object({
  modOrder: z.number().int().nullable().default(null),
  isFinal: z.boolean().default(false),
  module_name: z.string(),
  module_description: optStr,
  content_items: z.array(ContentItem).default([]),
  quizzes: z.array(QuizItem).default([]),
  flashcards: z.array(FlashcardItem).default([]),
});

export const GeneratedCourse = z.object({
  cover_url: optStr,
  course_name: required('Course name is required'),
  course_duration: hhmmss('Course Duration').nullable().default(null),
  course_des: optStr,
  course_code: optStr,
  is_private: z.boolean().default(false),
  creator_name: optStr,
  creator_email: z.email('Invalid email format').or(z.literal('')).nullable().default(null),
  certificate_title: optStr,
  modules: z.array(Module).default([]),
});
export type GeneratedCourse = z.infer<typeof GeneratedCourse>;

/**
 * Optional generation config from the `course_config` form field. Style fields
 * stay free-text (the prompts handle unknown values); counts are clamped to the
 * documented hard limits and per-lesson targets derive the per-module totals.
 */
export const CourseConfig = z.object({
  course_title: z.string().nullish(),
  course_code: z.string().nullish(),
  creator_name: z.string().nullish(),
  target_audience: z.string().nullish(),
  tone: z.string().default('conversational'),
  depth: z.string().default('in_depth'),
  audience_level: z.string().default('intermediate'),
  focus_areas: z.array(z.string()).default(['product_knowledge']),
  quizzes_per_module: z.number().int().default(8),
  flashcards_per_module: z.number().int().default(8),
  final_exam_questions: z.number().int().default(25),
  certificate_title: z.string().nullish(),
  course_description_spirit: z.string().nullish(),
  min_chapters: z.number().int().nullish(),
  min_lessons_per_chapter: z.number().int().nullish(),
  min_quizzes_per_lesson: z.number().int().nullish(),
  flashcards_per_lesson: z.number().int().nullish(),
  user_instructions: z.string().nullish(),
}).transform((c) => {
  const clamp = (v: number | null | undefined, lo: number, hi = Infinity) => (v == null ? v : Math.max(lo, Math.min(v, hi)));
  const out = {
    ...c,
    min_chapters: clamp(c.min_chapters, 4),
    min_lessons_per_chapter: clamp(c.min_lessons_per_chapter, 1, 6),
    min_quizzes_per_lesson: clamp(c.min_quizzes_per_lesson, 1, 10),
    flashcards_per_lesson: clamp(c.flashcards_per_lesson, 1, 15),
  };
  const lessons = out.min_lessons_per_chapter ?? 3;
  if (out.min_quizzes_per_lesson != null) out.quizzes_per_module = Math.min(out.min_quizzes_per_lesson * lessons, 60);
  if (out.flashcards_per_lesson != null) out.flashcards_per_module = Math.min(out.flashcards_per_lesson * lessons, 90);
  return out;
});
export type CourseConfig = z.infer<typeof CourseConfig>;

