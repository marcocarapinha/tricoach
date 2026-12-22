// Cliente MCP (Streamable HTTP, JSON-RPC 2.0) mínimo para o MissingMCP.
// Uma sessão por sincronização: initialize → notifications/initialized → tools/call…
// O MissingMCP limita a 60 pedidos/minuto por token: o cliente espaça as chamadas abaixo disso.
import { MISSINGMCP_MCP, parseRpcBody, toolJson } from "./missingmcp-map.ts";

export class McpAuthError extends Error {}

const MIN_GAP_MS = 1100; // ≈ 54 pedidos/minuto

export class McpClient {
  private sid: string | null = null;
  private nextId = 1;
  private last = 0;
  calls = 0;
  constructor(private token: string, private url = MISSINGMCP_MCP) {}

  private async post(msg: Record<string, unknown>, expectReply: boolean): Promise<any> {
    const wait = this.last + MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    for (let attempt = 0; attempt < 3; attempt++) {
      this.last = Date.now();
      this.calls++;
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 90_000); // o primeiro pedido pode esperar pelo arranque do worker
      let r: Response;
      try {
        r = await fetch(this.url, {
          method: "POST", signal: ctrl.signal, body: JSON.stringify({ jsonrpc: "2.0", ...msg }),
          headers: {
            Authorization: `Bearer ${this.token}`, "Content-Type": "application/json",
            Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18",
            ...(this.sid ? { "Mcp-Session-Id": this.sid } : {}),
          },
        });
      } catch (e) {
        throw new Error(`Não foi possível contactar o MissingMCP: ${e instanceof Error ? e.message : e}`);
      } finally { clearTimeout(t); }
      if (r.status === 401 || r.status === 403) {
        throw new McpAuthError("O MissingMCP recusou o acesso (ligação expirada ou revogada). Volte a ligar o Garmin em Definições.");
      }
      if (r.status === 429 || r.status >= 500) {
        await r.body?.cancel();
        if (attempt === 2) throw new Error(`MissingMCP: HTTP ${r.status}`);
        await new Promise((res) => setTimeout(res, 5000 * (attempt + 1)));
        continue;
      }
      const sid = r.headers.get("mcp-session-id");
      if (sid) this.sid = sid;
      if (!expectReply) { await r.body?.cancel(); return null; }
      const text = await r.text();
      if (!r.ok) throw new Error(`MissingMCP: HTTP ${r.status} ${text.slice(0, 200)}`);
      const m = parseRpcBody(text, msg.id as number);
      if (m?.error) throw new Error(`MissingMCP: ${m.error.message ?? JSON.stringify(m.error).slice(0, 200)}`);
      return m?.result;
    }
  }

  async init() {
    await this.post({ id: this.nextId++, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "TriCoach", version: "1.0" } } }, true);
    await this.post({ method: "notifications/initialized" }, false);
    return this;
  }

  /** Chama uma ferramenta e devolve o JSON da resposta (null quando a ferramenta diz que não há dados). */
  async tool(name: string, args: Record<string, unknown>): Promise<any> {
    const result = await this.post({ id: this.nextId++, method: "tools/call", params: { name, arguments: args } }, true);
    return toolJson(result, name);
  }

  async close() {
    if (!this.sid) return;
    try { await fetch(this.url, { method: "DELETE", headers: { Authorization: `Bearer ${this.token}`, "Mcp-Session-Id": this.sid } }); } catch { /* sem importância */ }
  }
}
