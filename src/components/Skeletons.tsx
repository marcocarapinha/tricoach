// Esqueletos de carregamento (skeleton screens): a forma do ecrã aparece logo, a cinzento,
// e o conteúdo real substitui-a quando os dados chegam.
import { Skeleton } from "@/components/ui/skeleton";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { cn } from "@/lib/utils";

/** Linhas de texto com larguras variadas. */
export function TextSkeleton({ lines = 3, className }: { lines?: number; className?: string }) {
  const widths = ["w-full", "w-11/12", "w-4/5", "w-2/3", "w-3/4"];
  return (
    <div className={cn("space-y-2", className)}>
      {Array.from({ length: lines }, (_, i) => <Skeleton key={i} className={cn("h-3.5", i === lines - 1 ? "w-1/2" : widths[i % widths.length])} />)}
    </div>
  );
}

/** Área de gráfico: eixo e barras de alturas diferentes. */
export function ChartSkeleton({ className }: { className?: string }) {
  const bars = [45, 70, 55, 85, 40, 65, 90, 60, 75, 50, 80, 58];
  return (
    <div className={cn("flex h-72 items-end gap-2 border-b border-l border-border/60 px-2 pb-0", className)} role="status" aria-label="A carregar gráfico">
      {bars.map((h, i) => <Skeleton key={i} className="flex-1 rounded-b-none" style={{ height: `${h}%` }} />)}
    </div>
  );
}

/** Cartão com título, valor e linha de texto. */
export function StatCardSkeleton() {
  return (
    <Card>
      <CardHeader className="space-y-2 pb-2"><Skeleton className="h-3.5 w-24" /></CardHeader>
      <CardContent className="space-y-2"><Skeleton className="h-8 w-20" /><Skeleton className="h-3 w-32" /></CardContent>
    </Card>
  );
}

/** Conteúdo típico de uma página: título, fila de indicadores, gráfico e lista. */
export function PageSkeleton() {
  return (
    <div className="space-y-6" role="status" aria-label="A carregar">
      <div className="space-y-2"><Skeleton className="h-8 w-56" /><Skeleton className="h-4 w-80 max-w-full" /></div>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">{Array.from({ length: 4 }, (_, i) => <StatCardSkeleton key={i} />)}</div>
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader className="space-y-2"><Skeleton className="h-5 w-40" /><Skeleton className="h-3.5 w-64 max-w-full" /></CardHeader>
          <CardContent><ChartSkeleton /></CardContent>
        </Card>
        <Card>
          <CardHeader><Skeleton className="h-5 w-32" /></CardHeader>
          <CardContent className="space-y-4">
            {Array.from({ length: 5 }, (_, i) => (
              <div key={i} className="flex items-center gap-3"><Skeleton className="h-9 w-9 shrink-0 rounded-full" /><div className="flex-1 space-y-1.5"><Skeleton className="h-3.5 w-3/4" /><Skeleton className="h-3 w-1/2" /></div></div>
            ))}
          </CardContent>
        </Card>
      </div>
      <span className="sr-only">A carregar…</span>
    </div>
  );
}

/** Grelha de widgets do dashboard. */
export function DashboardSkeleton() {
  return (
    <div className="space-y-6" role="status" aria-label="A carregar dashboard">
      <div className="flex items-center justify-between"><Skeleton className="h-8 w-48" /><Skeleton className="h-9 w-32" /></div>
      <div className="grid gap-4 md:grid-cols-6 lg:grid-cols-12">
        {["lg:col-span-3", "lg:col-span-3", "lg:col-span-3", "lg:col-span-3", "lg:col-span-8", "lg:col-span-4", "lg:col-span-6", "lg:col-span-6"].map((c, i) => (
          <Card key={i} className={cn("md:col-span-3", c)}>
            <CardHeader className="pb-2"><Skeleton className="h-4 w-28" /></CardHeader>
            <CardContent>{i < 4 ? <Skeleton className="h-10 w-24" /> : <ChartSkeleton className="h-48" />}</CardContent>
          </Card>
        ))}
      </div>
    </div>
  );
}

/** Ecrã inteiro (barra lateral + página) enquanto a app arranca. */
export function AppSkeleton() {
  return (
    <div className="min-h-screen">
      <aside className="fixed inset-y-0 left-0 hidden w-60 flex-col border-r bg-card/40 px-4 py-6 md:flex">
        <Skeleton className="mx-2 h-6 w-32" />
        <div className="mt-10 space-y-3 px-3">
          {Array.from({ length: 10 }, (_, i) => <div key={i} className="flex items-center gap-3"><Skeleton className="h-4 w-4" /><Skeleton className={cn("h-3.5", i % 3 === 0 ? "w-24" : i % 3 === 1 ? "w-32" : "w-20")} /></div>)}
        </div>
      </aside>
      <main className="px-5 pb-28 pt-6 md:ml-60 md:px-10 md:pt-10">
        <div className="mx-auto max-w-[1400px]">
          <div className="mb-6 flex items-center justify-between md:hidden"><Skeleton className="h-6 w-28" /><Skeleton className="h-8 w-8 rounded-full" /></div>
          <PageSkeleton />
        </div>
      </main>
    </div>
  );
}
