import AnthropicBedrock from '@anthropic-ai/bedrock-sdk';
import { config } from '../core/config.ts';
import { limiter } from '../core/util.ts';

// bedrock-runtime client so the existing AWS_BEDROCK_* model IDs / IAM keys keep working.
// Blank keys → SDK falls back to the default AWS credential chain (instance role etc).
const { accessKey, secretKey, region } = config.bedrock;
const base = { awsRegion: region, timeout: 20 * 60_000, maxRetries: 3 };
const client = accessKey && secretKey
  ? new AnthropicBedrock({ ...base, awsAccessKey: accessKey, awsSecretKey: secretKey })
  : new AnthropicBedrock(base);

// ponytail: per-process cap on in-flight Bedrock calls; move to a shared limiter
// if several worker processes start hitting account-level throttling.
const llmSlot = limiter(config.llmConcurrency);

export type Msg = { role: 'user' | 'assistant'; content: string };
export interface Usage { input_tokens: number; output_tokens: number }
export const newUsage = (): Usage => ({ input_tokens: 0, output_tokens: 0 });

export interface LlmCall {
  system: string;
  messages: Msg[];
  model?: string;
  temperature?: number;
  maxTokens?: number;
  usage?: Usage; // accumulated into when given
}

/** Streamed call (64k outputs would hit HTTP timeouts otherwise); returns the joined text. */
export async function complete(c: LlmCall): Promise<{ text: string; stopReason: string | null }> {
  const msg = await llmSlot(() => client.messages.stream({
    model: c.model ?? config.bedrock.model,
    max_tokens: c.maxTokens ?? 64_000,
    temperature: c.temperature ?? 0.3,
    system: c.system,
    messages: c.messages,
  }).finalMessage());
  if (c.usage) {
    c.usage.input_tokens += msg.usage.input_tokens;
    c.usage.output_tokens += msg.usage.output_tokens;
  }
  const text = msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
  if (!text) throw new Error(`Empty LLM response (stop_reason=${msg.stop_reason}).`);
  return { text, stopReason: msg.stop_reason };
}

/** Best-effort repair of LLM JSON, including mid-stream truncation: close open strings/brackets, drop trailing commas. */
export function repairJson(raw: string): string {
  const stack: string[] = [];
  let inString = false, escaped = false;
  for (const ch of raw) {
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && inString) { escaped = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if ((ch === '}' || ch === ']') && stack.at(-1) === ch) stack.pop();
  }
  if (inString) raw += '"';
  raw = raw.trimEnd().replace(/,\s*$/, '') + stack.reverse().join('');
  return raw.replace(/,\s*([}\]])/g, '$1');
}

/** Extract the JSON object from an LLM reply (strips fences; repairs truncation). */
export function parseJsonObject(rawText: string): any {
  let raw = rawText.trim();
  if (raw.startsWith('```')) {
    raw = raw.split('```')[1] ?? '';
    if (raw.startsWith('json')) raw = raw.slice(4);
  }
  raw = raw.trim();
  const start = raw.indexOf('{');
  if (start === -1) throw new Error('No JSON object found in LLM response.');
  const end = raw.lastIndexOf('}') + 1;
  // Fast path: nothing trails the last "}" → almost certainly complete.
  if (end > start && !raw.slice(end).trim()) {
    try { return JSON.parse(raw.slice(start, end)); } catch { /* fall through to repair */ }
  }
  // Truncated: repair the whole tail so partial trailing content is kept, not dropped.
  return JSON.parse(repairJson(raw.slice(start)));
}

/**
 * Ask for JSON, validate it, and on failure re-ask with the error and the bad
 * output appended (self-correction) — up to `attempts` times.
 */
export async function completeJson<T>(
  c: LlmCall & { label: string; attempts?: number; validate: (data: any) => T },
): Promise<T> {
  const attempts = c.attempts ?? 3;
  let lastError = '', lastRaw = '';
  for (let i = 1; i <= attempts; i++) {
    const messages = [...c.messages];
    if (i > 1 && lastError) {
      messages.push({ role: 'user', content:
        `Your previous response caused a validation error:\n${lastError}\n\n` +
        `The raw response that failed (first 2000 chars):\n${lastRaw.slice(0, 2000)}\n\n` +
        'Return ONLY a complete, valid JSON object. Do not truncate.' });
    }
    try {
      const { text } = await complete({ ...c, messages });
      lastRaw = text;
      return c.validate(parseJsonObject(text));
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
      console.warn(`[${c.label}] attempt ${i}/${attempts} failed: ${lastError.slice(0, 500)}`);
    }
  }
  throw new Error(`${c.label} failed after ${attempts} attempts: ${lastError.slice(0, 1000)}`);
}
