import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ExternalLink, Info, Loader2, LogIn } from "lucide-react";
import { toast } from "sonner";
import { useLoaded } from "@/lib/data/DataProvider";
import { Button } from "@/components/ui/button";

/** Ligação ao Garmin pelo MissingMCP: a pessoa entra com a conta Garmin no site do MissingMCP e volta à app. */
export function MissingMcpConnect({ returnPath = "/definicoes", compact = false }: { returnPath?: "/definicoes" | "/boas-vindas"; compact?: boolean }) {
  const { store } = useLoaded();
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true);
    try { window.location.assign(await store.garminStartMissingMcp(returnPath)); }
    catch (e) { toast.error(e instanceof Error ? e.message : String(e)); setBusy(false); }
  };
  return (
    <div className="space-y-3">
      {!compact && (
        <ol className="list-decimal space-y-1 pl-5 text-sm">
          <li>Carregue em <b>Entrar com a conta Garmin</b>: abre a página do <b>MissingMCP</b>.</li>
          <li>Indique o email e a palavra-passe do Garmin Connect (e o código, se tiver verificação em dois passos).</li>
          <li>Volta automaticamente para aqui, já ligado.</li>
        </ol>
      )}
      <Button onClick={start} disabled={busy}>{busy ? <Loader2 className="animate-spin" /> : <LogIn />}Entrar com a conta Garmin</Button>
      <div className="flex gap-2 rounded-lg bg-muted/40 p-3 text-xs text-muted-foreground">
        <Info className="mt-0.5 h-4 w-4 shrink-0" />
        <p>
          O <a className="inline-flex items-center gap-0.5 underline" href="https://missingmcp.com/garmin" target="_blank" rel="noreferrer">MissingMCP<ExternalLink className="h-3 w-3" /></a> é
          um serviço gratuito e de código aberto, independente da Garmin e do TriCoach. Usa a palavra-passe uma vez para entrar e guarda apenas a sessão, encriptada;
          o TriCoach nunca vê a palavra-passe e recebe só um acesso válido por 90 dias, que pode revogar quando quiser.
        </p>
      </div>
    </div>
  );
}

/** Lê o resultado do regresso do MissingMCP (?garmin=ligado|erro&msg=…), mostra-o e limpa o endereço. */
export function useGarminReturn(onOk?: () => void) {
  const [params, setParams] = useSearchParams();
  const { reload } = useLoaded();
  const result = params.get("garmin");
  useEffect(() => {
    if (!result) return;
    if (result === "ligado") {
      toast.success("Garmin ligado. A importar os dados recentes…");
      onOk?.();
      reload();
    } else toast.error(params.get("msg") || "Não foi possível ligar o Garmin.");
    const next = new URLSearchParams(params);
    next.delete("garmin"); next.delete("msg");
    setParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result]);
  return result;
}
