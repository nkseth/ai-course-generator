// PDF → Markdown via the LlamaParse REST API (what production already used:
// PDF_PARSER=llamaparse; the Docling sidecar was never deployed).
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { config } from '../core/config.ts';
import { textQualityIssue } from './text.ts';
import { PermanentError, retry, sleep } from '../core/util.ts';

const BASE = 'https://api.cloud.llamaindex.ai/api/v2/parse';
const POLL_TIMEOUT_MS = 15 * 60_000;

async function llamaParse(bytes: Uint8Array, filename: string): Promise<string> {
  if (!config.llamaCloudApiKey) throw new PermanentError('LLAMA_CLOUD_API_KEY is not set — cannot parse PDFs.');
  const auth = { Authorization: `Bearer ${config.llamaCloudApiKey}` };
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), filename);
  form.append('configuration', JSON.stringify({ tier: 'cost_effective', version: 'latest' }));
  const up = await fetch(`${BASE}/upload`, { method: 'POST', headers: auth, body: form, signal: AbortSignal.timeout(120_000) });
  if (!up.ok) throw new Error(`LlamaParse upload HTTP ${up.status}: ${(await up.text()).slice(0, 300)}`);
  const { id } = await up.json() as { id: string };

  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const r = await fetch(`${BASE}/${id}?expand=markdown_full`, { headers: auth, signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`LlamaParse status HTTP ${r.status}`);
    const { job, markdown_full } = await r.json() as { job: { status: string; error_message?: string }; markdown_full?: string };
    if (job.status === 'COMPLETED') return markdown_full ?? '';
    if (job.status === 'FAILED' || job.status === 'CANCELLED') {
      throw new PermanentError(`LlamaParse job ${id} ended with status ${job.status}: ${job.error_message ?? ''}`);
    }
    await sleep(2000);
  }
  throw new Error(`LlamaParse job ${id} did not finish within ${POLL_TIMEOUT_MS / 60_000} minutes.`);
}

async function download(url: string): Promise<Uint8Array> {
  const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new PermanentError(`Could not download PDF (HTTP ${r.status}) from ${url}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (bytes.length > config.maxPdfBytes) throw new PermanentError('Remote PDF exceeds the upload size limit.');
  return bytes;
}

/** Parse an uploaded file path or a remote URL into quality-checked Markdown. */
export async function parsePdf(source: { type: 'file' | 'url'; value: string }): Promise<string> {
  const bytes = source.type === 'file' ? await readFile(source.value) : await download(source.value);
  const name = source.type === 'file' ? basename(source.value) : new URL(source.value).pathname.split('/').pop() || 'remote.pdf';
  const text = await retry(3, 'llamaparse', () => llamaParse(bytes, name));
  const issue = textQualityIssue(text);
  if (issue) throw new PermanentError(`Parsed text failed quality check: ${issue}`);
  return text;
}
