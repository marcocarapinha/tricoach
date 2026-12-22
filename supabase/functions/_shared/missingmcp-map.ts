// Ligação Garmin através do MissingMCP (https://missingmcp.com): servidor MCP alojado que usa o garmin_mcp
// (github.com/Taxuspt/garmin_mcp) por utilizador. O TriCoach é um cliente OAuth 2.1 (PKCE + registo dinâmico)
// e chama as ferramentas MCP por JSON-RPC. Este módulo é puro (sem APIs Deno) para ser testado com Vitest.
import { mapSport } from "./garmin-map.ts";

export const MISSINGMCP_BASE = "https://missingmcp.com/garmin";
export const MISSINGMCP_MCP = `${MISSINGMCP_BASE}/mcp`;
export const MISSINGMCP_AUTHORIZE = `${MISSINGMCP_BASE}/oauth/authorize`;
export const MISSINGMCP_TOKEN = `${MISSINGMCP_BASE}/oauth/token`;
export const MISSINGMCP_REGISTER = `${MISSINGMCP_BASE}/oauth/register`;

/** Segredo guardado no Vault quando a ligação é pelo MissingMCP (a chave Personal API é guardada como texto simples). */
export interface MissingMcpSecret { type: "missingmcp"; token: string; expiresAt: string | null }

export function parseSecret(s: string): MissingMcpSecret | null {
  if (!s.startsWith("{")) return null;
  try { const j = JSON.parse(s); return j?.type === "missingmcp" && typeof j.token === "string" ? j : null; } catch { return null; }
}

// ───────────── PKCE ─────────────
export function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function randomToken(n = 32): string { return base64url(crypto.getRandomValues(new Uint8Array(n))); }
export async function pkceChallenge(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

// ───────────── Respostas MCP ─────────────

/** Corpo de uma resposta Streamable HTTP: JSON simples ou SSE (`data: {...}`). Devolve a mensagem JSON-RPC com `id`. */
export function parseRpcBody(text: string, id: number): any {
  const t = text.trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    const j = JSON.parse(t);
    return Array.isArray(j) ? j.find((m) => m?.id === id) ?? j[0] : j;
  }
  let found: any = null;
  for (const block of t.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
    if (!data) continue;
    try { const m = JSON.parse(data); if (m?.id === id) found = m; else if (!found && (m?.result || m?.error)) found = m; } catch { /* bloco sem JSON */ }
  }
  if (!found) throw new Error("Resposta MCP sem dados");
  return found;
}

export class ToolEmpty extends Error {}

/**
 * Resultado de tools/call → JSON. As ferramentas do garmin_mcp devolvem texto: JSON quando há dados,
 * "No … found …" quando não há (→ null) e "Error …" quando falham (→ exceção).
 */
export function toolJson(result: any, tool: string): any {
  const text = (result?.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n").trim();
  if (result?.isError) throw new Error(`${tool}: ${text.slice(0, 200) || "erro"}`);
  if (!text) return null;
  if (text.startsWith("{") || text.startsWith("[")) return JSON.parse(text);
  if (/^no\b/i.test(text) || /not found|no data/i.test(text)) return null;
  throw new Error(`${tool}: ${text.slice(0, 200)}`);
}

// ───────────── Atividades ─────────────

const num = (v: unknown): number | null => (v == null || v === "" || Number.isNaN(Number(v)) ? null : Number(v));
const int = (v: unknown): number | null => { const n = num(v); return n == null ? null : Math.round(n); };
/** "yyyy-MM-dd HH:mm:ss" (ou ISO) → ISO 8601 UTC, assumindo UTC. */
function asUtc(s: unknown): string | null {
  if (typeof s !== "string" || !s) return null;
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(" ", "T") + "Z");
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Zonas de FC (garminconnect get_activity_hr_in_timezones: [{zoneNumber, secsInZone}]) → Z1..Z5 em segundos. */
export function zonesFrom(hrZones: any): number[] | null {
  if (!Array.isArray(hrZones)) return null;
  const z = [0, 0, 0, 0, 0];
  for (const it of hrZones) {
    const n = int(it?.zoneNumber), s = num(it?.secsInZone);
    if (n != null && n >= 1 && n <= 5 && s != null) z[n - 1] += Math.round(s);
  }
  return z.some((x) => x > 0) ? z : null;
}

/**
 * Atividade do MissingMCP → linha de `activities`.
 * `item` vem de get_activities_by_date (resumo); `detail` de get_activity (potência, hora GMT, carga);
 * `zones` de get_activity_hr_in_timezones. Sem detalhe a linha fica marcada para ser completada mais tarde.
 */
export function mapMcpActivity(item: any, userId: string, detail?: any, zones?: number[] | null) {
  const d = detail ?? {};
  const { sport, sub } = mapSport(d.type ?? item?.type);
  const local = String(d.start_time_local ?? item?.start_time ?? "");
  const startIso = asUtc(d.start_time_gmt) ?? asUtc(local) ?? new Date().toISOString();
  return {
    user_id: userId,
    garmin_id: String(item?.id ?? d.id),
    start_time: startIso,
    activity_date: /^\d{4}-\d{2}-\d{2}/.test(local) ? local.slice(0, 10) : startIso.slice(0, 10),
    sport,
    sub_sport: sub,
    name: String(d.name ?? item?.name ?? ""),
    duration_s: int(d.duration_seconds ?? item?.duration_seconds) ?? 0,
    distance_m: num(d.distance_meters ?? item?.distance_meters) ?? 0,
    elevation_m: num(d.elevation_gain_meters ?? item?.elevation_gain_meters) ?? 0,
    avg_hr: int(d.avg_hr_bpm ?? item?.avg_hr_bpm),
    max_hr: int(d.max_hr_bpm ?? item?.max_hr_bpm),
    avg_power: int(d.avg_power_watts),
    norm_power: int(d.normalized_power_watts),
    calories: int(d.calories ?? item?.calories),
    tss: null, // o garmin_mcp não expõe o TSS; a app estima-o a partir da potência/FC
    zone_seconds: zones ?? null,
    gear: null,
    session_type: (d.event_type ?? item?.event_type) === "race" ? "race" : null,
    bests: null,
    raw: { source: "missingmcp", enriched: !!detail, summary: item, ...(detail ? { detail } : {}) },
  };
}

// ───────────── Saúde diária ─────────────

export type DayPatch = Record<string, Record<string, any>>;

function put(out: DayPatch, day: unknown, p: Record<string, any>, rawKey: string, raw: unknown) {
  const d = String(day ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
  for (const k of Object.keys(p)) if (p[k] == null) delete p[k];
  if (!Object.keys(p).length) return;
  out[d] = { ...(out[d] ?? {}), ...p, raw: { ...(out[d]?.raw ?? {}), [rawKey]: raw } };
}

/** get_sleep_summary_range → sono (duração, pontuação, fases) e FC de repouso. */
export function mapMcpSleep(body: any): DayPatch {
  const out: DayPatch = {};
  for (const n of body?.nights ?? []) {
    if (!num(n?.sleep_seconds)) continue;
    put(out, n.date, {
      sleep_s: int(n.sleep_seconds), sleep_score: int(n.sleep_score), deep_s: int(n.deep_sleep_seconds),
      light_s: int(n.light_sleep_seconds), rem_s: int(n.rem_sleep_seconds), awake_s: int(n.awake_seconds),
      rhr: int(n.resting_heart_rate_bpm),
    }, "mcpSleep", n);
  }
  return out;
}

/** get_hrv_trend → HRV da noite. */
export function mapMcpHrv(body: any): DayPatch {
  const out: DayPatch = {};
  for (const t of body?.trend ?? []) put(out, t.date, { hrv: num(t.last_night_avg_hrv_ms) }, "mcpHrv", t);
  return out;
}

/** get_stats_range → passos (dias sem dados ficam de fora). */
export function mapMcpSteps(body: any): DayPatch {
  const out: DayPatch = {};
  const days = body?.daily ?? body?.days ?? [];
  for (const d of days) if (d?.has_data !== false) put(out, d.date, { steps: int(d.steps ?? d.total_steps) }, "mcpStats", d);
  return out;
}

export function mergePatches(...ps: DayPatch[]): DayPatch {
  const out: DayPatch = {};
  for (const p of ps) for (const [day, v] of Object.entries(p)) out[day] = { ...(out[day] ?? {}), ...v, raw: { ...(out[day]?.raw ?? {}), ...(v.raw ?? {}) } };
  return out;
}
