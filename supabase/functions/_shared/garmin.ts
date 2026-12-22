// Cliente HTTP da Garmin Connect Personal API (Deno / Edge Functions).
// Endpoints, janelas e mapeamentos em ./garmin-map.ts, de acordo com o Swagger oficial:
// https://developer.garmin.com/gc-developer-program/personal/swagger-docs/
import { ACTIVITY_PAGE_SIZE, type DataType, ENDPOINTS, buildUrl, parseTokenResponse } from "./garmin-map.ts";

export * from "./garmin-map.ts";

export const GARMIN_BASE = Deno.env.get("GARMIN_BASE_URL") ?? "https://personal.connectapi.garmin.com";
export const TOKEN_URL = `${GARMIN_BASE}/personalapitoken-service/personal-api/personal-api-key/token`;

/** Falha passageira do lado da Garmin (5xx, 429, rede): não invalida a ligação, tenta-se de novo mais tarde. */
export class GarminTransientError extends Error {}

export async function getAccessToken(apiKey: string): Promise<{ token: string; expiresAt: string }> {
  // Igual ao exemplo oficial: só o cabeçalho Authorization. Um "Accept: application/json" dá 406 Not Acceptable.
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((res) => setTimeout(res, 2000 * 2 ** attempt));
    let r: Response;
    try { r = await fetch(TOKEN_URL, { method: "POST", headers: { Authorization: `ApiKey ${apiKey}`, Accept: "*/*" } }); }
    catch (e) { last = `rede: ${e instanceof Error ? e.message : e}`; continue; }
    const body = await r.text();
    if (r.ok) return parseTokenResponse(body);
    if (r.status === 429 || r.status >= 500) { last = `HTTP ${r.status}`; continue; }
    throw new Error(`A Garmin recusou a chave (${r.status}). Confirme se a chave Personal API ainda é válida ou crie uma nova. ${body.slice(0, 150)}`.trim());
  }
  throw new GarminTransientError(`A Garmin está temporariamente indisponível (${last}). A app volta a tentar na próxima sincronização.`);
}

async function getJson(url: string, token: string, label: string): Promise<any> {
  let accept = "application/json";
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: accept } });
    if (r.status === 406 && accept !== "*/*") { accept = "*/*"; continue; }
    if (r.status === 429 || r.status >= 500) { await new Promise((res) => setTimeout(res, 1000 * 2 ** attempt)); continue; }
    if (r.status === 204 || r.status === 404) return null; // sem dados nesse intervalo
    if (!r.ok) throw new Error(`${label}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    const text = await r.text();
    return text ? JSON.parse(text) : null;
  }
  throw new Error(`${label}: demasiados pedidos (429)`);
}

/** Lê uma janela (≤ maxDays do tipo). As atividades são paginadas e incluem as pernas dos multidesportos. */
export async function fetchRange(token: string, type: DataType, from: string, to: string): Promise<any[]> {
  const ep = ENDPOINTS[type];
  const label = `${type} ${from}..${to}`;
  if (type !== "activities") return ep.unwrap(await getJson(buildUrl(GARMIN_BASE, type, from, to), token, label));
  const all: any[] = [];
  for (let start = 0; ; start += ACTIVITY_PAGE_SIZE) {
    const page = ep.unwrap(await getJson(buildUrl(GARMIN_BASE, type, from, to, { start, limit: ACTIVITY_PAGE_SIZE, excludeChildren: false, sortOrder: "asc" }), token, label));
    all.push(...page);
    if (page.length < ACTIVITY_PAGE_SIZE || start > 5000) break;
  }
  return all;
}
