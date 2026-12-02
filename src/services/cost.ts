// Pre-flight LLM token/USD estimate for POST /courses/cost-estimate (ported from the Python route).
import { z } from 'zod';
import { config } from '../core/config.ts';
import { CourseConfig } from '../pipelines/course/schema.ts';

const EST_TOKENS_PER_MB = 22_000;
const PLANNER_OVERHEAD = 1_200, EXECUTOR_OVERHEAD = 1_400, FINAL_OVERHEAD = 900;

const opt = (n: z.ZodNumber) => n.nullish();
export const CostEstimateRequest = z.object({
  pdf_size_mb: z.number().gt(0).max(500),
  input_token_cost_per_million: z.number().min(0),
  output_token_cost_per_million: z.number().min(0),
  estimated_pdf_tokens: opt(z.number().int().min(100)),
  risk_buffer_percent: z.number().min(0).max(200).default(20),
  course_config: CourseConfig.nullish(),
  regular_modules: opt(z.number().int().min(1).max(12)),
  lessons_per_module: opt(z.number().int().min(1).max(8)),
  quizzes_per_module: opt(z.number().int().min(1).max(80)),
  flashcards_per_module: opt(z.number().int().min(0).max(120)),
  final_exam_questions: opt(z.number().int().min(0).max(100)),
});
export type CostEstimateRequest = z.infer<typeof CostEstimateRequest>;

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

export function estimateCost(p: CostEstimateRequest) {
  const cfg = p.course_config ?? CourseConfig.parse({});
  const pdfTokens = p.estimated_pdf_tokens ?? Math.max(1_200, Math.trunc(p.pdf_size_mb * EST_TOKENS_PER_MB));

  const modules = p.regular_modules ?? (cfg.min_chapters != null ? Math.max(1, Math.min(cfg.min_chapters, 10)) : cfg.depth === 'in_depth' ? 9 : 7);
  const lessons = p.lessons_per_module ?? cfg.min_lessons_per_chapter ?? 3;
  const quizzes = p.quizzes_per_module ?? cfg.quizzes_per_module;
  const flashcards = p.flashcards_per_module ?? cfg.flashcards_per_module;
  const finalQs = p.final_exam_questions ?? cfg.final_exam_questions;

  const plannerIn = Math.min(pdfTokens, Math.max(2_000, config.plannerContextTokens - 800 - 4_000)) + PLANNER_OVERHEAD;
  const plannerOut = 1_500 + modules * 180;
  const moduleCtx = Math.min(pdfTokens, config.executorModuleContextTokens);
  const execIn = modules * (moduleCtx + EXECUTOR_OVERHEAD) + Math.min(Math.trunc(moduleCtx / 2), 3_000) + FINAL_OVERHEAD;
  const execOut = modules * (900 + lessons * 750 + quizzes * 45 + flashcards * 35) + 300 + finalQs * 45;

  const buffer = 1 + p.risk_buffer_percent / 100;
  const totalIn = Math.trunc((plannerIn + execIn) * buffer);
  const totalOut = Math.trunc((plannerOut + execOut) * buffer);
  const costIn = (totalIn / 1e6) * p.input_token_cost_per_million;
  const costOut = (totalOut / 1e6) * p.output_token_cost_per_million;
  const total = costIn + costOut;

  return {
    estimated_pdf_tokens: pdfTokens,
    breakdown: {
      planner_input_tokens: plannerIn, planner_output_tokens: plannerOut,
      executor_input_tokens: execIn, executor_output_tokens: execOut,
      total_input_tokens: totalIn, total_output_tokens: totalOut,
    },
    sizing: { regular_modules: modules, final_exam_questions: finalQs, lessons_per_module: lessons, quizzes_per_module: quizzes, flashcards_per_module: flashcards },
    cost_input_usd: r6(costIn), cost_output_usd: r6(costOut), estimated_total_cost_usd: r6(total),
    low_estimate_cost_usd: r6(total * 0.85), high_estimate_cost_usd: r6(total * 1.15),
    assumptions: [
      'Uses PDF-size-derived token estimate unless estimated_pdf_tokens is supplied.',
      'Direct sizing fields (modules/lessons/quizzes/flashcards/final questions) override course_config values.',
      'Assumes one planner call + per-module executor calls + one final assessment call.',
      'Includes configured risk buffer for retries/variance.',
      'Does not include non-LLM infra costs (storage, queue, bandwidth, worker runtime).',
    ],
    model_pricing: {
      input_token_cost_per_million: p.input_token_cost_per_million,
      output_token_cost_per_million: p.output_token_cost_per_million,
      risk_buffer_percent: p.risk_buffer_percent,
    },
  };
}
