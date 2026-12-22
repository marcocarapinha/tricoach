import { cn } from "@/lib/utils";

/** Bloco cinzento com brilho a passar (skeleton / shimmer) enquanto o conteúdo carrega. */
export function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div aria-hidden="true" className={cn("skeleton rounded-md", className)} {...props} />;
}
