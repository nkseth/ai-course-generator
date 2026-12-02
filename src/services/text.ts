// Fitting arbitrarily large documents into a token budget: heading-aware
// sections, TF-IDF relevance scoring, and LLM summarisation for huge docs.
import { complete, type Usage } from './llm.ts';
import { limiter } from '../core/util.ts';

const CHARS_PER_TOKEN = 4;
const HEADING_RE = /^(#{1,6})\s+(.+)/gm;
const WORD_RE = /\b[a-zA-Z]{3,}\b/g;

export const estimateTokens = (t: string) => (t ? Math.max(1, Math.floor(t.length / CHARS_PER_TOKEN)) : 0);
const toChars = (tokens: number) => tokens * CHARS_PER_TOKEN;

export interface Section { heading: string; level: number; body: string; tokens: number }
const section = (heading: string, level: number, body: string): Section => ({ heading, level, body, tokens: estimateTokens(body) });
const render = (s: Section) => (s.level > 0 ? [`${'#'.repeat(s.level)} ${s.heading}`, s.body] : [s.body]);

export function splitIntoSections(text: string): Section[] {
  const heads = [...text.matchAll(HEADING_RE)];
  if (!heads.length) return paragraphGroups(text, 2000);
  const out: Section[] = [];
  const preamble = text.slice(0, heads[0].index).trim();
  if (preamble) out.push(section('(Preamble)', 0, preamble));
  heads.forEach((m, i) => {
    const end = i + 1 < heads.length ? heads[i + 1].index : text.length;
    out.push(section(m[2].trim(), m[1].length, text.slice(m.index + m[0].length, end).trim()));
  });
  return out;
}

function paragraphGroups(text: string, target: number): Section[] {
  const paras = text.split('\n\n').map((p) => p.trim()).filter(Boolean);
  if (!paras.length) return [section('(Full Document)', 0, text)];
  const out: Section[] = [];
  let cur: string[] = [], len = 0;
  for (const p of paras) {
    if (len + p.length > target && cur.length) {
      out.push(section(`(Section ${out.length + 1})`, 0, cur.join('\n\n')));
      cur = []; len = 0;
    }
    cur.push(p); len += p.length + 2;
  }
  if (cur.length) out.push(section(`(Section ${out.length + 1})`, 0, cur.join('\n\n')));
  return out;
}

/** Sections ranked by TF-IDF-ish relevance to `topics` (highest first, stable). */
export function scoreSections(sections: Section[], topics: string[]): [number, number][] {
  const keywords = [...new Set(topics.flatMap((t) => (t.match(WORD_RE) ?? []).map((w) => w.toLowerCase())))];
  if (!keywords.length) return sections.map((_, i) => [0, i]);
  const lowers = sections.map((s) => s.body.toLowerCase());
  const idf = new Map(keywords.map((kw) => {
    const df = lowers.filter((l) => l.includes(kw)).length;
    return [kw, Math.log((sections.length + 1) / (df + 1)) + 1];
  }));
  const scored = lowers.map((lower, i): [number, number] => {
    const counts = new Map<string, number>();
    let total = 0;
    for (const w of lower.match(WORD_RE) ?? []) { counts.set(w, (counts.get(w) ?? 0) + 1); total++; }
    total = Math.max(1, total);
    return [keywords.reduce((s, kw) => s + ((counts.get(kw) ?? 0) / total) * idf.get(kw)!, 0), i];
  });
  return scored.sort((a, b) => b[0] - a[0]);
}

/** Most relevant sections for `topics` within `maxTokens`, in document order (+ neighbours for coherence). */
export function extractRelevantText(fullText: string, topics: string[], maxTokens: number): string {
  const sections = splitIntoSections(fullText);
  if (!sections.length) return fullText.slice(0, toChars(maxTokens));
  const scored = scoreSections(sections, topics);
  if (!topics.length || scored.every(([s]) => s === 0)) return structuredPrefix(sections, maxTokens);

  const picked = new Set<number>();
  let budget = maxTokens;
  const take = (i: number) => {
    if (i < 0 || i >= sections.length || picked.has(i) || sections[i].tokens > budget) return false;
    picked.add(i); budget -= sections[i].tokens; return true;
  };
  for (const [, i] of scored) {
    if (budget <= 0) break;
    if (take(i)) { take(i - 1); take(i + 1); }
  }
  if (!picked.size) return fullText.slice(0, toChars(maxTokens));
  return [...picked].sort((a, b) => a - b).flatMap((i) => render(sections[i])).join('\n\n');
}

function structuredPrefix(sections: Section[], maxTokens: number): string {
  const parts: string[] = [];
  let budget = maxTokens;
  for (const s of sections) {
    if (s.tokens > budget) { parts.push(...render({ ...s, body: s.body.slice(0, toChars(budget)) })); break; }
    parts.push(...render(s)); budget -= s.tokens;
  }
  return parts.join('\n\n');
}

const SUMMARISE_SYSTEM =
  'You are a document summariser.  Given a section of a larger document, ' +
  'produce a CONCISE summary that preserves all key facts, concepts, ' +
  'definitions, and learning points.  Output plain text, no JSON.  ' +
  'Aim for roughly 1/4 the length of the input.';

/** Fit text into `budget` tokens: relevance extraction, or LLM summarisation first when `summarise`. */
export async function fitTextToBudget(text: string, budget: number, opts: { summarise?: boolean; usage?: Usage } = {}): Promise<string> {
  if (estimateTokens(text) <= budget) return text;
  if (!opts.summarise) return extractRelevantText(text, [], budget);
  const slot = limiter(4);
  const condensed = await Promise.all(splitIntoSections(text).map((s) => s.tokens <= 500 ? s : slot(async () => {
    try {
      const { text: summary } = await complete({
        system: SUMMARISE_SYSTEM, maxTokens: 4096, usage: opts.usage,
        messages: [{ role: 'user', content: `Summarise the following section titled '${s.heading}':\n\n${s.body.slice(0, toChars(8000))}` }],
      });
      return section(s.heading, s.level, summary.trim());
    } catch (e) {
      console.warn(`[text] summarise '${s.heading}' failed, truncating: ${e}`);
      return section(s.heading, s.level, s.body.slice(0, toChars(500)));
    }
  })));
  const joined = condensed.map((s) => (s.level > 0 ? `${'#'.repeat(s.level)} ${s.heading}\n${s.body}` : s.body)).join('\n\n');
  return estimateTokens(joined) <= budget ? joined : extractRelevantText(joined, [], budget);
}

/** Reject empty / scanned / binary-garbage extractions before spending LLM tokens on them. */
export function textQualityIssue(text: string): string | null {
  const t = text.trim();
  if (!t) return 'Extracted text is completely empty.';
  if (t.length < 200) return `Extracted text is only ${t.length} characters — likely a scanned/image PDF with no OCR layer.`;
  const junk = (t.match(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/gu) ?? []).filter((c) => !'\n\r\t'.includes(c)).length;
  if (junk / t.length > 0.15) {
    return `${Math.round((junk / t.length) * 100)}% of characters are non-printable — the PDF text layer is likely corrupted or contains embedded binary data.`;
  }
  return null;
}
