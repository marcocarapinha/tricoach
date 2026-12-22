// Edge Function: garmin-sync
// Duas formas de ligar o Garmin (a escolha fica em garmin_connection.provider):
//   · personal_api — chave Garmin Connect Personal API (como até aqui)
//   · missingmcp   — login Garmin no MissingMCP (OAuth 2.1 + PKCE); a app lê os dados pelas ferramentas MCP
// Ações (POST JSON { action, ... }):
//   save-key      { apiKey, expiresAt }  → valida a chave, guarda-a no Vault e prepara a importação de 4 anos
//   mcp-start                             → regista a app no MissingMCP e devolve o endereço de autorização
//   sync          { days? }              → importação incremental (últimos dias)
//   backfill-step                         → importa o bloco seguinte do histórico; o frontend repete até done
//   status                                → estado da ligação
//   cron                                  → (pg_cron) sync + histórico para todos os utilizadores ligados
// GET ?state=…&code=…                     → regresso do MissingMCP (troca o código pelo token e volta à app)
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { authenticate, isCronCall } from "../_shared/auth.ts";
import { SECRET_KEY, SUPABASE_URL } from "../_shared/env.ts";
import { type DataType, ENDPOINTS, fetchRange, GarminTransientError, getAccessToken, mapWellness, prepareActivities, windows } from "../_shared/garmin.ts";
import { McpAuthError, McpClient } from "../_shared/mcp-client.ts";
import {
  type DayPatch, mapMcpActivity, mapMcpHrv, mapMcpSleep, mapMcpSteps, mergePatches, MISSINGMCP_AUTHORIZE, MISSINGMCP_REGISTER,
  MISSINGMCP_TOKEN, parseSecret, pkceChallenge, randomToken, zonesFrom,
} from "../_shared/missingmcp-map.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

const SYNC_MIN_INTERVAL_S = 60;
const HISTORY_YEARS = 4;
const TYPES: DataType[] = ["activities", "dailySummaries", "sleep", "hrv"];
/** Bloco de histórico por chamada. Personal API: 90 dias. MissingMCP: 30 dias (sono e HRV são lidos noite a noite). */
const CHUNK = { personal_api: 90, missingmcp: 30 } as const;
/** MissingMCP: o sono e a HRV custam um pedido à Garmin por noite, por isso o histórico de saúde fica por 1 ano. */
const MCP_WELLNESS_DAYS = 365;
/** Tempo máximo de uma invocação a completar atividades (detalhe + zonas) antes de parar e continuar na seguinte. */
const MCP_ENRICH_BUDGET_MS = 55_000;
const CALLBACK_URL = `${SUPABASE_URL}/functions/v1/garmin-sync`;
const APP_ORIGINS = (Deno.env.get("APP_ORIGINS") ?? "https://tricoach-ashy.vercel.app,http://localhost:8080,http://localhost:5173")
  .split(",").map((s) => s.trim()).filter(Boolean);

type Provider = "personal_api" | "missingmcp";
type Source = { kind: "personal_api"; token: string } | { kind: "missingmcp"; mcp: McpClient };

const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: string, n: number) => { const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return iso(x); };
const today = () => iso(new Date());
const now = () => new Date().toISOString();

async function logSync(db: SupabaseClient, userId: string, kind: string, type: string, a: string, b: string, started: string, n: number, error?: string) {
  await db.from("sync_log").insert({ user_id: userId, kind, data_type: type, range_from: a, range_to: b, records: error ? 0 : n, error: error ?? null, started_at: started, finished_at: now() });
}

/** Junta os novos valores de saúde aos que já existem em cada dia (cada fonte preenche colunas diferentes). */
async function upsertWellness(db: SupabaseClient, userId: string, byDay: DayPatch) {
  const days = Object.keys(byDay);
  if (!days.length) return 0;
  const { data: existing } = await db.from("daily_wellness").select("day, raw").eq("user_id", userId).in("day", days);
  const rawOf = new Map((existing ?? []).map((e: any) => [e.day, e.raw ?? {}]));
  const rows = days.map((day) => ({ user_id: userId, day, ...byDay[day], raw: { ...(rawOf.get(day) ?? {}), ...byDay[day].raw }, updated_at: now() }));
  const { error } = await db.from("daily_wellness").upsert(rows, { onConflict: "user_id,day" });
  if (error) throw error;
  return days.length;
}

// ───────────── Personal API ─────────────
async function importRangeApi(db: SupabaseClient, userId: string, token: string, from: string, to: string, kind: string) {
  let total = 0;
  const errors: string[] = [];
  for (const type of TYPES) {
    for (const [a, b] of windows(from, to, ENDPOINTS[type].maxDays)) {
      const started = now();
      try {
        const items = await fetchRange(token, type, a, b);
        let n = 0;
        if (type === "activities") {
          const rows = prepareActivities(items, userId);
          if (rows.length) {
            const { error } = await db.from("activities").upsert(rows, { onConflict: "user_id,garmin_id" });
            if (error) throw error;
          }
          n = rows.length;
        } else {
          n = await upsertWellness(db, userId, mapWellness(type as Exclude<DataType, "activities">, items));
        }
        total += n;
        await logSync(db, userId, kind, type, a, b, started, n);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        errors.push(msg);
        await logSync(db, userId, kind, type, a, b, started, 0, msg);
      }
    }
  }
  return { total, errors };
}

// ───────────── MissingMCP ─────────────
async function importRangeMcp(db: SupabaseClient, userId: string, mcp: McpClient, from: string, to: string, kind: string) {
  let total = 0;
  const errors: string[] = [];
  const step = async (type: string, a: string, b: string, fn: () => Promise<number>) => {
    const started = now();
    try { const n = await fn(); total += n; await logSync(db, userId, kind, type, a, b, started, n); }
    catch (e) {
      if (e instanceof McpAuthError) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      errors.push(msg); await logSync(db, userId, kind, type, a, b, started, 0, msg);
    }
  };

  // atividades: lista (resumo) por páginas; as que já estão completas não são reescritas
  await step("activities", from, to, async () => {
    const items: any[] = [];
    for (let page = 0; page < 50; page++) {
      const r = await mcp.tool("get_activities_by_date", { start_date: from, end_date: to, page, page_size: 200 });
      items.push(...(r?.activities ?? []));
      if (!r?.has_more) break;
    }
    if (!items.length) return 0;
    const ids = items.map((a) => String(a.id));
    const { data: existing } = await db.from("activities").select("garmin_id, source:raw->>source, enriched:raw->>enriched").eq("user_id", userId).in("garmin_id", ids);
    const keep = new Set((existing ?? []).filter((e: any) => e.source !== "missingmcp" || e.enriched === "true").map((e: any) => e.garmin_id));
    const rows = items.filter((a) => !keep.has(String(a.id))).map((a) => mapMcpActivity(a, userId));
    if (rows.length) {
      const { error } = await db.from("activities").upsert(rows, { onConflict: "user_id,garmin_id" });
      if (error) throw error;
    }
    return rows.length;
  });

  // saúde: só dentro da janela de histórico de saúde
  const floor = addDays(today(), -MCP_WELLNESS_DAYS);
  const wFrom = from < floor ? floor : from;
  if (wFrom <= to) {
    for (const [a, b] of windows(wFrom, to, 28)) {
      await step("wellness", a, b, async () => {
        const sleep = mapMcpSleep(await mcp.tool("get_sleep_summary_range", { start_date: a, end_date: b }));
        const hrv = mapMcpHrv(await mcp.tool("get_hrv_trend", { start_date: a, end_date: b }));
        const steps = mapMcpSteps(await mcp.tool("get_stats_range", { start_date: a, end_date: b }));
        return upsertWellness(db, userId, mergePatches(steps, sleep, hrv));
      });
    }
  }
  return { total, errors };
}

/** Completa atividades importadas só com o resumo: potência, hora exata e tempo em cada zona de FC. */
async function enrichMcp(db: SupabaseClient, userId: string, mcp: McpClient, budgetMs = MCP_ENRICH_BUDGET_MS) {
  const t0 = Date.now();
  const { data: rows } = await db.from("activities").select("garmin_id, raw").eq("user_id", userId)
    .eq("raw->>source", "missingmcp").eq("raw->>enriched", "false").order("start_time", { ascending: false }).limit(60);
  let n = 0;
  for (const r of rows ?? []) {
    if (Date.now() - t0 > budgetMs) break;
    try {
      const detail = await mcp.tool("get_activity", { activity_id: r.garmin_id });
      let zones: number[] | null = null;
      try { zones = zonesFrom(await mcp.tool("get_activity_hr_in_timezones", { activity_id: r.garmin_id })); } catch { /* sem FC */ }
      const row = mapMcpActivity(r.raw?.summary ?? { id: r.garmin_id }, userId, detail ?? {}, zones);
      const { error } = await db.from("activities").upsert(row, { onConflict: "user_id,garmin_id" });
      if (error) throw error;
      n++;
    } catch (e) {
      if (e instanceof McpAuthError) throw e;
      // marca como completa para não bloquear a fila numa atividade problemática
      await db.from("activities").update({ raw: { ...(r.raw ?? {}), enriched: true, enrichError: String(e).slice(0, 200) } }).eq("user_id", userId).eq("garmin_id", r.garmin_id);
    }
  }
  return n;
}

// ───────────── Comum ─────────────
async function sourceFor(db: SupabaseClient, userId: string): Promise<Source> {
  const { data: secret, error } = await db.rpc("garmin_get_key", { p_user: userId });
  if (error || !secret) throw new Error("Ligação Garmin não configurada");
  const s = String(secret);
  const mcpSecret = parseSecret(s);
  try {
    if (mcpSecret) return { kind: "missingmcp", mcp: await new McpClient(mcpSecret.token).init() };
    return { kind: "personal_api", token: (await getAccessToken(s)).token };
  } catch (e) {
    // falhas passageiras (Garmin em baixo) ficam registadas mas não desligam a ligação
    const status = e instanceof McpAuthError ? "expired" : e instanceof GarminTransientError ? undefined : "error";
    await db.from("garmin_connection").update({ ...(status ? { status } : {}), last_error: e instanceof Error ? e.message : String(e), updated_at: now() }).eq("user_id", userId);
    throw e;
  }
}

async function importRange(db: SupabaseClient, userId: string, src: Source, from: string, to: string, kind: string) {
  if (src.kind === "personal_api") return importRangeApi(db, userId, src.token, from, to, kind);
  try {
    const res = await importRangeMcp(db, userId, src.mcp, from, to, kind);
    await enrichMcp(db, userId, src.mcp);
    return res;
  } catch (e) {
    if (e instanceof McpAuthError) await db.from("garmin_connection").update({ status: "expired", last_error: e.message, updated_at: now() }).eq("user_id", userId);
    throw e;
  }
}

async function incremental(db: SupabaseClient, userId: string, days?: number, src?: Source) {
  const { data: conn } = await db.from("garmin_connection").select("*").eq("user_id", userId).single();
  const since = days ? addDays(today(), -days) : conn?.last_sync_at ? addDays(String(conn.last_sync_at).slice(0, 10), -2) : addDays(today(), -7);
  const source = src ?? (await sourceFor(db, userId));
  const res = await importRange(db, userId, source, since, today(), "incremental");
  await db.from("garmin_connection").update({ last_sync_at: now(), status: "connected", last_error: res.errors[0] ?? null, updated_at: now() }).eq("user_id", userId);
  await db.rpc("refresh_stats");
  return res;
}

async function backfillStep(db: SupabaseClient, userId: string, src?: Source) {
  const { data: conn } = await db.from("garmin_connection").select("*").eq("user_id", userId).single();
  if (!conn || conn.backfill_done) return { done: true, progress: 1 };
  const chunk = CHUNK[(conn.provider as Provider) ?? "personal_api"] ?? 90;
  const floor = conn.backfill_from ?? addDays(today(), -365 * HISTORY_YEARS);
  const cursor = conn.backfill_cursor ?? today();
  const from = addDays(cursor, -(chunk - 1)) < floor ? floor : addDays(cursor, -(chunk - 1));
  const res = await importRange(db, userId, src ?? (await sourceFor(db, userId)), from, cursor, "backfill");
  const next = addDays(from, -1);
  const done = next < floor;
  const span = (Date.parse(today()) - Date.parse(floor)) / 864e5;
  const progress = Math.min(1, (Date.parse(today()) - Date.parse(from)) / 864e5 / span);
  await db.from("garmin_connection").update({ backfill_cursor: next, backfill_done: done, updated_at: now(), last_error: res.errors[0] ?? null }).eq("user_id", userId);
  if (done) await db.rpc("refresh_stats");
  return { done, progress, from, to: cursor, records: res.total, errors: res.errors, chunkDays: chunk };
}

async function resetHistory(db: SupabaseClient, userId: string, provider: Provider) {
  await db.from("garmin_connection").update({ provider, backfill_from: addDays(today(), -365 * HISTORY_YEARS), backfill_cursor: today(), backfill_done: false }).eq("user_id", userId);
}

// ───────────── OAuth MissingMCP ─────────────
function appOrigin(req: Request): string {
  const o = req.headers.get("origin") ?? "";
  return APP_ORIGINS.includes(o) ? o : APP_ORIGINS[0];
}

const RETURN_PATHS = ["/definicoes", "/boas-vindas"];
function backToApp(returnTo: string, params: Record<string, string>) {
  const u = new URL(returnTo);
  if (!RETURN_PATHS.includes(u.pathname)) u.pathname = "/definicoes";
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return new Response(null, { status: 303, headers: { Location: u.toString(), "Cache-Control": "no-store" } });
}

async function mcpStart(db: SupabaseClient, userId: string, req: Request, returnPath: unknown) {
  // registo dinâmico (RFC 7591): um cliente por pedido de ligação; o MissingMCP limpa os que não chegam a ter token
  const reg = await fetch(MISSINGMCP_REGISTER, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "TriCoach", redirect_uris: [CALLBACK_URL], grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "client_secret_post" }),
  });
  if (!reg.ok) throw new Error(`MissingMCP: registo recusado (${reg.status})`);
  const client = await reg.json();
  const state = randomToken(24);
  const verifier = randomToken(48);
  await db.from("garmin_oauth_pending").delete().lt("created_at", new Date(Date.now() - 3600_000).toISOString());
  const { error } = await db.from("garmin_oauth_pending").insert({
    state, user_id: userId, code_verifier: verifier, client_id: client.client_id, client_secret: client.client_secret,
    redirect_uri: CALLBACK_URL, return_to: appOrigin(req) + (RETURN_PATHS.includes(String(returnPath)) ? String(returnPath) : "/definicoes"),
  });
  if (error) throw error;
  const u = new URL(MISSINGMCP_AUTHORIZE);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", client.client_id);
  u.searchParams.set("redirect_uri", CALLBACK_URL);
  u.searchParams.set("state", state);
  u.searchParams.set("code_challenge", await pkceChallenge(verifier));
  u.searchParams.set("code_challenge_method", "S256");
  return u.toString();
}

async function mcpCallback(db: SupabaseClient, url: URL) {
  const state = url.searchParams.get("state") ?? "";
  const { data: p } = state ? await db.from("garmin_oauth_pending").select("*").eq("state", state).maybeSingle() : { data: null };
  if (!p) return backToApp(APP_ORIGINS[0] + "/definicoes", { garmin: "erro", msg: "O pedido de ligação expirou. Tente de novo." });
  await db.from("garmin_oauth_pending").delete().eq("state", state);
  if (Date.now() - Date.parse(p.created_at) > 15 * 60_000) return backToApp(p.return_to, { garmin: "erro", msg: "O pedido de ligação expirou. Tente de novo." });
  const code = url.searchParams.get("code");
  if (!code) return backToApp(p.return_to, { garmin: "erro", msg: url.searchParams.get("error") === "access_denied" ? "Ligação cancelada." : "O MissingMCP não devolveu autorização." });

  const r = await fetch(MISSINGMCP_TOKEN, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: p.redirect_uri, client_id: p.client_id, client_secret: p.client_secret, code_verifier: p.code_verifier }),
  });
  if (!r.ok) return backToApp(p.return_to, { garmin: "erro", msg: `O MissingMCP recusou a troca do código (${r.status}).` });
  const tok = await r.json();
  if (!tok?.access_token) return backToApp(p.return_to, { garmin: "erro", msg: "Resposta do MissingMCP sem token." });
  const expiresAt = tok.expires_in ? new Date(Date.now() + Number(tok.expires_in) * 1000).toISOString() : null;

  const { error } = await db.rpc("garmin_set_key", {
    p_user: p.user_id, p_key: JSON.stringify({ type: "missingmcp", token: tok.access_token, expiresAt }), p_expires: expiresAt ? expiresAt.slice(0, 10) : null,
  });
  if (error) return backToApp(p.return_to, { garmin: "erro", msg: "Não foi possível guardar a ligação." });
  await resetHistory(db, p.user_id, "missingmcp");
  await db.from("sync_log").insert({ user_id: p.user_id, kind: "key", data_type: "missingmcp", records: 0, finished_at: now() });
  return backToApp(p.return_to, { garmin: "ligado" });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  const db = createClient(SUPABASE_URL, SECRET_KEY, { auth: { persistSession: false } });

  if (req.method === "GET") {
    const url = new URL(req.url);
    if (!url.searchParams.has("state")) return json({ error: "not found" }, 404);
    try { return await mcpCallback(db, url); }
    catch (e) { console.error("mcp-callback", e instanceof Error ? e.message : e); return backToApp(APP_ORIGINS[0] + "/definicoes", { garmin: "erro", msg: "Erro inesperado ao ligar o Garmin." }); }
  }

  try {
    const body = await req.json().catch(() => ({}));

    if (body.action === "cron") {
      if (!(await isCronCall(req, db))) return json({ error: "forbidden" }, 403);
      const { data: users } = await db.from("garmin_connection").select("user_id, provider").in("status", ["connected", "error"]);
      const out: Record<string, unknown> = {};
      for (const u of users ?? []) {
        let src: Source | undefined;
        try {
          src = await sourceFor(db, u.user_id);
          out[u.user_id] = await incremental(db, u.user_id, undefined, src);
          const steps = src.kind === "missingmcp" ? 1 : 3;
          for (let i = 0; i < steps; i++) { const r = await backfillStep(db, u.user_id, src); if (r.done) break; }
        } catch (e) { out[u.user_id] = { error: String(e) }; }
        finally { if (src?.kind === "missingmcp") await src.mcp.close(); }
      }
      return json({ ok: true, users: out });
    }

    // restantes ações: utilizador autenticado
    const a = await authenticate(req);
    if (!a.user) return json({ error: a.error }, a.status);
    const user = a.user;

    switch (body.action) {
      case "save-key": {
        const apiKey = String(body.apiKey ?? "").trim();
        if (apiKey.length < 10) return json({ error: "Chave inválida" }, 400);
        await getAccessToken(apiKey); // valida antes de guardar
        const { error } = await db.rpc("garmin_set_key", { p_user: user.id, p_key: apiKey, p_expires: body.expiresAt ?? null });
        if (error) throw error;
        await resetHistory(db, user.id, "personal_api");
        await db.from("sync_log").insert({ user_id: user.id, kind: "key", records: 0, finished_at: now() });
        return json({ ok: true });
      }
      case "mcp-start":
        return json({ ok: true, url: await mcpStart(db, user.id, req, body.returnPath) });
      case "sync": {
        // limite: uma sincronização manual por minuto (protege a quota da Garmin)
        const { data: c } = await db.from("garmin_connection").select("last_sync_at").eq("user_id", user.id).maybeSingle();
        const ago = c?.last_sync_at ? (Date.now() - Date.parse(c.last_sync_at)) / 1000 : Infinity;
        if (ago < SYNC_MIN_INTERVAL_S) {
          const wait = Math.ceil(SYNC_MIN_INTERVAL_S - ago);
          return new Response(JSON.stringify({ error: `Sincronizou há pouco. Tente de novo dentro de ${wait} s.` }), { status: 429, headers: { ...cors, "Content-Type": "application/json", "Retry-After": String(wait) } });
        }
        const src = await sourceFor(db, user.id);
        try { return json({ ok: true, ...(await incremental(db, user.id, body.days, src)) }); }
        finally { if (src.kind === "missingmcp") await src.mcp.close(); }
      }
      case "backfill-step": {
        const src = await sourceFor(db, user.id);
        try { return json({ ok: true, ...(await backfillStep(db, user.id, src)) }); }
        finally { if (src.kind === "missingmcp") await src.mcp.close(); }
      }
      case "status": {
        const { data } = await db.from("garmin_connection").select("*").eq("user_id", user.id).single();
        return json({ ok: true, connection: data });
      }
      default:
        return json({ error: "Ação desconhecida" }, 400);
    }
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, e instanceof McpAuthError ? 401 : 500);
  }
});
