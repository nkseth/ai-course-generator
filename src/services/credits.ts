// AI credits: reserve on accept, refund on definitive failure. The balance lives on
// the main API (GET + PATCH {aiCredits}); a Postgres advisory lock per account
// serialises the read-modify-write so concurrent submissions can't both pass the check.
import { config } from '../core/config.ts';
import { inTx } from '../core/db.ts';
import type { Auth } from './learnhub.ts';

export class InsufficientCreditsError extends Error {}
export class CreditBusyError extends Error {}

// dashboard_type → [api prefix, JWT claim holding the entity id]. Add a row for a new dashboard.
export const DASHBOARD_PREFIX_MAP: Record<string, [string, string]> = {
  corporate: ['corporates', 'corpID'],
  manager: ['managers', 'managerID'],
  brand: ['brands', 'brandID'],
  property: ['properties', 'hotelID'],
  hotel: ['properties', 'hotelID'], // legacy accessRole for property users
  admin: ['admins', 'adminID'],
  outlet: ['outlets', 'outletID'],
  'bev-partner': ['bev-partners', 'partnerID'],
  'bev-manager': ['bev-managers', 'managerID'],
};

export interface CreditTarget {
  tokenPayload: Record<string, any>;
  dashboardType?: string | null;
  creditApiPath?: string | null;
  creditApiUrl?: string | null;
}

/** `<prefix>/<entity id>` for the account to bill. Explicit path/url wins, then dashboard_type, then JWT accessRole. */
export function resolveCreditPath(t: CreditTarget, baseUrl = config.mainApiBaseUrl): string {
  const path = (t.creditApiPath ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (path) return path;

  const url = (t.creditApiUrl ?? '').trim().replace(/\/+$/, '');
  const prefix = `${baseUrl.replace(/\/+$/, '')}/`;
  if (url) {
    const rest = url.startsWith(prefix) ? url.slice(prefix.length).replace(/^\/+|\/+$/g, '') : '';
    if (rest) return rest;
    console.warn(`[credits] ignoring credit_api_url=${url}: must be an entity URL under MAIN_API_BASE_URL`);
  }

  const claims = t.tokenPayload ?? {};
  const fromMap = (key: string) => {
    const row = DASHBOARD_PREFIX_MAP[key];
    const id = row ? String(claims[row[1]] ?? '').trim() : '';
    return row && id ? `${row[0]}/${id}` : null;
  };
  const role = String(claims.accessRole ?? '');
  const hit = fromMap((t.dashboardType ?? '').trim().toLowerCase()) ?? fromMap(role);
  if (hit) return hit;

  const [pfx, field] = role === 'bev-partner' ? ['bev-partners', 'partnerID'] : ['bev-managers', 'managerID'];
  const id = String(claims[field] ?? '').trim();
  if (!id) throw new Error(`Cannot resolve entity_id for accessRole='${role}': JWT claim '${field}' is missing or empty.`);
  return `${pfx}/${id}`;
}

/** aiCredits from flat, {result: …}, or {limit: {aiCredits}} bodies. */
export function extractCredits(data: any): number | null {
  for (const c of [data, data?.result]) {
    if (!c || typeof c !== 'object') continue;
    const raw = c.aiCredits ?? c.limit?.aiCredits;
    if (raw != null) { const n = Number(raw); return Number.isFinite(n) ? n : null; }
  }
  return null;
}

const authHeaders = (a: Auth) => ({
  'Content-Type': 'application/json',
  ...(a.access ? { Authorization: `Bearer ${a.access}` } : {}),
  ...(a.refresh ? { 'x-learnhub-refresher': a.refresh } : {}),
});

async function getBalance(url: string, auth: Auth): Promise<number | null> {
  try {
    const r = await fetch(url, { headers: authHeaders(auth), signal: AbortSignal.timeout(15_000) });
    if (!r.ok) { console.warn(`[credits] GET ${url} → HTTP ${r.status}`); return null; }
    return extractCredits(await r.json());
  } catch (e) { console.warn(`[credits] GET ${url} failed: ${e}`); return null; }
}

async function patchBalance(url: string, balance: number, auth: Auth): Promise<boolean> {
  try {
    const r = await fetch(url, { method: 'PATCH', headers: authHeaders(auth), body: JSON.stringify({ aiCredits: balance }), signal: AbortSignal.timeout(15_000) });
    if (!r.ok) console.warn(`[credits] PATCH ${url} → HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r.ok;
  } catch (e) { console.warn(`[credits] PATCH ${url} failed: ${e}`); return false; }
}

/** Run fn holding a per-account advisory lock (waits up to 8s, then CreditBusyError). */
async function withAccountLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  return inTx(async (tx) => { // xact lock is released when the transaction ends
    await tx.query("SET LOCAL lock_timeout = '8s'");
    try {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`credit_lock:${path.toLowerCase()}`]);
    } catch (e: any) {
      if (e.code === '55P03') throw new CreditBusyError(`Could not acquire credit lock for ${path}`);
      throw e;
    }
    return fn();
  });
}

export const creditsEnabled = () => !!config.mainApiBaseUrl && config.checkCredits;

/** Deduct `cost`. Throws InsufficientCreditsError (402), CreditBusyError / Error (503). */
export async function reserveCredits(t: CreditTarget, cost: number, auth: Auth): Promise<void> {
  const path = resolveCreditPath(t);
  const url = `${config.mainApiBaseUrl}/${path}`;
  await withAccountLock(path, async () => {
    const current = await getBalance(url, auth);
    if (current === null) throw new Error(`Credit API unreachable for ${path}`);
    console.info(`[credits] ${path}: balance=${current} cost=${cost}`);
    if (current < cost) throw new InsufficientCreditsError(`Insufficient AI credits. Required: ${cost}, available: ${current.toFixed(0)}.`);
    if (!(await patchBalance(url, current - cost, auth))) throw new Error(`Failed to write new balance for ${path}`);
    console.info(`[credits] reserved ${cost} for ${path} (${current} → ${current - cost})`);
  });
}

/** Give `cost` back. Never throws; returns false on failure. */
export async function refundCredits(t: CreditTarget, cost: number, auth: Auth): Promise<boolean> {
  try {
    const path = resolveCreditPath(t);
    const url = `${config.mainApiBaseUrl}/${path}`;
    return await withAccountLock(path, async () => {
      const current = await getBalance(url, auth);
      if (current === null) return false;
      const ok = await patchBalance(url, current + cost, auth);
      if (ok) console.info(`[credits] refunded ${cost} to ${path} (${current} → ${current + cost})`);
      return ok;
    });
  } catch (e) {
    console.warn(`[credits] refund failed: ${e}`);
    return false;
  }
}
