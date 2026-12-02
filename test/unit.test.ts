import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildConfigBlock, shuffleQuizOptions } from '../src/pipelines/course/pipeline.ts';
import { CourseConfig, GeneratedCourse, QuizItem } from '../src/pipelines/course/schema.ts';
import { extractCredits, resolveCreditPath } from '../src/services/credits.ts';
import { parseJsonObject, repairJson } from '../src/services/llm.ts';
import { uniqueCourseCode } from '../src/services/learnhub.ts';
import { fmt } from '../src/pipelines/video/prompts.ts';
import { extractRelevantText, textQualityIssue } from '../src/services/text.ts';
import { limiter } from '../src/core/util.ts';
import { seedFor } from '../src/pipelines/video/pipeline.ts';

test('parseJsonObject: fences, trailing prose, truncation', () => {
  assert.deepEqual(parseJsonObject('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJsonObject('Sure! {"a":[1,2]}'), { a: [1, 2] });
  // cut off mid-array, mid-string: everything complete is kept, the partial tail closed
  const cut = parseJsonObject('{"modules":[{"n":1},{"n":2,"name":"Wi');
  assert.equal(cut.modules.length, 2);
  assert.equal(cut.modules[1].name, 'Wi');
  assert.equal(repairJson('{"a":[1,2,'), '{"a":[1,2]}');
  assert.throws(() => parseJsonObject('no json here'));
});

test('credit target resolution order', () => {
  const base = 'https://api.example.com';
  assert.equal(resolveCreditPath({ tokenPayload: {}, creditApiPath: '/bev-managers/1/' }, base), 'bev-managers/1');
  assert.equal(resolveCreditPath({ tokenPayload: {}, creditApiUrl: `${base}/corporates/9` }, base), 'corporates/9');
  // foreign URL is ignored → falls through to dashboard_type
  assert.equal(resolveCreditPath({ tokenPayload: { corpID: 20 }, creditApiUrl: 'https://evil.com/x/1', dashboardType: 'corporate' }, base), 'corporates/20');
  // dashboard claim missing → accessRole
  assert.equal(resolveCreditPath({ tokenPayload: { accessRole: 'hotel', hotelID: 5 }, dashboardType: 'brand' }, base), 'properties/5');
  assert.equal(resolveCreditPath({ tokenPayload: { managerID: 3 } }, base), 'bev-managers/3');
  assert.throws(() => resolveCreditPath({ tokenPayload: {} }, base));
  assert.equal(extractCredits({ result: { limit: { aiCredits: '12' } } }), 12);
  assert.equal(extractCredits({ aiCredits: 0 }), 0);
  assert.equal(extractCredits({}), null);
});

test('CourseConfig clamps and derives per-module totals', () => {
  const c = CourseConfig.parse({ min_chapters: 2, min_lessons_per_chapter: 9, min_quizzes_per_lesson: 20, flashcards_per_lesson: 4 });
  assert.equal(c.min_chapters, 4);
  assert.equal(c.min_lessons_per_chapter, 6);
  assert.equal(c.quizzes_per_module, 60); // 10 × 6
  assert.equal(c.flashcards_per_module, 24); // 4 × 6
  assert.equal(c.tone, 'conversational');
  assert.match(buildConfigBlock(c), /CHAPTER COUNT: plan exactly 4 regular content modules/);
  assert.match(buildConfigBlock(CourseConfig.parse({ audience_level: 'beginner_intermediate' })), /AUDIENCE LEVEL: Beginner Intermediate/);
});

test('quiz validation + shuffle keeps the right answer', () => {
  const ok = { quiz_question: 'Q?', option_a: 'right', option_b: 'w1', option_c: 'w2', option_d: null, correct_option: 'optionA', reward_points: '1' };
  assert.equal(QuizItem.parse(ok).reward_points, 1);
  assert.equal(QuizItem.safeParse({ ...ok, option_b: '', option_c: null }).success, false);
  assert.equal(QuizItem.safeParse({ ...ok, correct_option: 'optionD' }).success, false);
  for (let i = 0; i < 50; i++) {
    const q = { ...ok };
    shuffleQuizOptions([q]);
    const field = `option_${q.correct_option.slice(-1).toLowerCase()}` as 'option_a';
    assert.equal(q[field], 'right');
  }
});

test('GeneratedCourse enforces 20-minute lessons and fills nulls', () => {
  const item = { content_name: 'L', content_duration: '00:20:01', reward_points: 1 };
  assert.equal(GeneratedCourse.safeParse({ course_name: 'C', modules: [{ module_name: 'M', content_items: [item] }] }).success, false);
  const c = GeneratedCourse.parse({ course_name: 'C', modules: [{ module_name: 'M', content_items: [{ ...item, content_duration: '00:19:00' }] }] });
  assert.equal(c.cover_url, null);
  assert.equal(c.modules[0].content_items[0].video_url, null);
});

test('extractRelevantText prefers matching sections', () => {
  const doc = ['# Intro', 'general words here', '# Champagne', 'champagne bubbles champagne region', '# Beer', 'hops malt'].join('\n');
  const out = extractRelevantText(doc, ['Champagne'], 8);
  assert.match(out, /champagne bubbles/);
  assert.doesNotMatch(out, /hops/);
  assert.match(textQualityIssue('short') ?? '', /only 5 characters/);
  assert.equal(textQualityIssue('word '.repeat(100)), null);
});

test('small helpers', async () => {
  assert.equal(uniqueCourseCode('ntc srv 001', null, 'abcd-1234-efgh-5678'), 'NTC-SRV-001-FGH-5678'); // same as Python's _make_unique_course_code
  assert.match(uniqueCourseCode(null, 'Wine & Spirits Basics', 'x'), /^WINE-SPIRITS-X$/);
  assert.equal(fmt('{{"n": {n}}}', { n: 3 }), '{"n": 3}');
  assert.equal(seedFor('job-1'), seedFor('job-1'));
  assert.ok(seedFor('job-1') < 2 ** 31);

  const slot = limiter(2);
  let active = 0, peak = 0;
  await Promise.all(Array.from({ length: 6 }, () => slot(async () => {
    peak = Math.max(peak, ++active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
  })));
  assert.equal(peak, 2);
});

test('cost estimate: sizing overrides and token math', async () => {
  const { CostEstimateRequest, estimateCost } = await import('../src/services/cost.ts');
  const e = estimateCost(CostEstimateRequest.parse({
    pdf_size_mb: 1, input_token_cost_per_million: 3, output_token_cost_per_million: 15,
    regular_modules: 5, lessons_per_module: 2, quizzes_per_module: 4, flashcards_per_module: 3, final_exam_questions: 10,
  }));
  assert.equal(e.estimated_pdf_tokens, 22_000);
  assert.equal(e.sizing.regular_modules, 5);
  assert.equal(e.breakdown.executor_output_tokens, 5 * (900 + 1500 + 180 + 105) + 300 + 450);
  assert.ok(e.estimated_total_cost_usd > 0 && e.low_estimate_cost_usd < e.high_estimate_cost_usd);
});
