import { describe, it, expect } from "vitest";
import {
  mapMcpActivity, mapMcpHrv, mapMcpSleep, mapMcpSteps, mergePatches, parseRpcBody, parseSecret, pkceChallenge, toolJson, zonesFrom,
} from "../../../supabase/functions/_shared/missingmcp-map.ts";

// Formatos tirados do código do garmin_mcp (commit a2ca5fc, o que o MissingMCP usa)
const listItem = { id: 1234567890, name: "Lisboa Corrida", type: "running", event_type: "uncategorized", start_time: "2026-12-20 08:05:11", distance_meters: 10012.3, duration_seconds: 2700.4, calories: 640, avg_hr_bpm: 152, max_hr_bpm: 171, elevation_gain_meters: 55 };
const detail = { id: 1234567890, name: "Lisboa Corrida", type: "running", event_type: "race", start_time_local: "2026-12-20 08:05:11", start_time_gmt: "2026-12-20 08:05:11", duration_seconds: 2700.4, distance_meters: 10012.3, avg_hr_bpm: 152, max_hr_bpm: 171, avg_power_watts: 281, normalized_power_watts: 290, calories: 640, elevation_gain_meters: 55 };

describe("MissingMCP · atividades", () => {
  it("resumo da lista: marca a linha para completar", () => {
    const r = mapMcpActivity(listItem, "u1");
    expect(r).toMatchObject({ garmin_id: "1234567890", sport: "run", sub_sport: "road", activity_date: "2026-12-20", duration_s: 2700, distance_m: 10012.3, avg_hr: 152, avg_power: null, tss: null, session_type: null });
    expect(r.raw).toMatchObject({ source: "missingmcp", enriched: false });
  });
  it("com detalhe: potência, hora GMT, prova e zonas", () => {
    const zones = zonesFrom([{ zoneNumber: 1, secsInZone: 60.5 }, { zoneNumber: 2, secsInZone: 600 }, { zoneNumber: 4, secsInZone: 1200 }]);
    const r = mapMcpActivity(listItem, "u1", detail, zones);
    expect(r).toMatchObject({ avg_power: 281, norm_power: 290, start_time: "2026-12-20T08:05:11.000Z", session_type: "race", zone_seconds: [61, 600, 0, 1200, 0] });
    expect(r.raw).toMatchObject({ enriched: true });
  });
  it("zonas vazias ou inválidas → null", () => {
    expect(zonesFrom([])).toBeNull();
    expect(zonesFrom("x")).toBeNull();
  });
});

describe("MissingMCP · saúde", () => {
  it("sono, HRV e passos juntam-se por dia", () => {
    const sleep = mapMcpSleep({ nights: [{ date: "2026-12-20", sleep_seconds: 27000, sleep_score: 81, deep_sleep_seconds: 5400, light_sleep_seconds: 15000, rem_sleep_seconds: 6600, awake_seconds: 600, resting_heart_rate_bpm: 44 }, { date: "2026-12-21", sleep_seconds: 0 }] });
    const hrv = mapMcpHrv({ trend: [{ date: "2026-12-20", last_night_avg_hrv_ms: 61.4 }] });
    const steps = mapMcpSteps({ days: [{ date: "2026-12-20", steps: 12034, has_data: true }, { date: "2026-12-21", steps: null, has_data: false }] });
    const m = mergePatches(steps, sleep, hrv);
    expect(Object.keys(m)).toEqual(["2026-12-20"]);
    expect(m["2026-12-20"]).toMatchObject({ sleep_s: 27000, sleep_score: 81, rhr: 44, hrv: 61.4, steps: 12034 });
    expect(Object.keys(m["2026-12-20"].raw)).toEqual(["mcpStats", "mcpSleep", "mcpHrv"]);
  });
  it("respostas sem dados (null) não dão erro", () => {
    expect(mapMcpSleep(null)).toEqual({});
    expect(mapMcpHrv(null)).toEqual({});
    expect(mapMcpSteps(null)).toEqual({});
  });
});

describe("MissingMCP · protocolo", () => {
  it("lê respostas JSON e SSE", () => {
    expect(parseRpcBody('{"jsonrpc":"2.0","id":2,"result":{"ok":1}}', 2).result).toEqual({ ok: 1 });
    const sse = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":3,"result":{"content":[]}}\n\n';
    expect(parseRpcBody(sse, 3).result).toEqual({ content: [] });
  });
  it("texto das ferramentas: JSON, sem dados, erro", () => {
    expect(toolJson({ content: [{ type: "text", text: '{"a":1}' }] }, "t")).toEqual({ a: 1 });
    expect(toolJson({ content: [{ type: "text", text: "No sleep data found between 2026-01-01 and 2026-01-02." }] }, "t")).toBeNull();
    expect(() => toolJson({ content: [{ type: "text", text: "Error retrieving activity: boom" }] }, "get_activity")).toThrow(/get_activity: Error/);
    expect(() => toolJson({ isError: true, content: [{ type: "text", text: "bad" }] }, "t")).toThrow(/bad/);
  });
  it("segredo do Vault: JSON do MissingMCP vs chave Personal API", () => {
    expect(parseSecret('{"type":"missingmcp","token":"abc","expiresAt":null}')).toMatchObject({ token: "abc" });
    expect(parseSecret("abcdef1234567890")).toBeNull();
    expect(parseSecret('{"type":"caldav"}')).toBeNull();
  });
  it("PKCE S256 (igual ao hashlib do Python)", async () => {
    expect(await pkceChallenge("dBjftJeZ4CVP-mJ92K9KX3X7l8T7Z6wQfI0dI1A_LnU")).toBe("5Q7SM5pHv4kDXM3gd_LC9KyaEUeLeJurM_DuoHzcnNw");
  });
});
