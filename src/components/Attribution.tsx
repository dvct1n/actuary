import { Database } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader } from "@/components/ui/card";
import { cn } from "@/lib/utils";

/** CoinGecko attribution (required by the data terms and the contest): link + "Powered by CoinGecko API". */
export function Attribution({ className = "" }: { className?: string }) {
  return (
    <p className={cn("flex items-center gap-1.5 text-xs text-muted-foreground", className)}>
      <Database className="size-3.5 shrink-0" aria-hidden />
      <span>
        Data:{" "}
        <a
          className="font-medium text-foreground/90 underline decoration-border underline-offset-2 transition-colors hover:text-primary hover:decoration-primary"
          href="https://www.coingecko.com"
          target="_blank"
          rel="noopener noreferrer"
        >
          CoinGecko
        </a>
        {" · "}Powered by CoinGecko API
      </span>
    </p>
  );
}

export function Footer() {
  return (
    <footer className="mt-12 border-t">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-1 px-4 py-5 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between md:px-6">
        <Attribution />
        <p>Paper trading and Solana devnet only. Not financial advice.</p>
      </div>
    </footer>
  );
}

export function PlaceholderBadge({ show = true }: { show?: boolean }) {
  if (!show) return null;
  return (
    <Badge variant="outline" className="rounded-md border-warning/40 bg-warning/10 font-mono text-[10px] tracking-wide text-warning uppercase">
      placeholder data
    </Badge>
  );
}

/**
 * A titled card. Data panels carry the CoinGecko attribution in their footer; pass attribution={false} only for
 * panels that show no CoinGecko data (forms, local-only state).
 */
export function Panel({
  title,
  description,
  badge,
  actions,
  attribution = true,
  className,
  contentClassName,
  children,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  badge?: boolean;
  actions?: React.ReactNode;
  attribution?: boolean;
  className?: string;
  contentClassName?: string;
  children: React.ReactNode;
}) {
  return (
    <Card className={cn("gap-3 py-0", className)}>
      <CardHeader className="gap-0.5 border-b px-4 py-3 [.border-b]:pb-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold tracking-tight text-foreground">{title}</h2>
          <PlaceholderBadge show={badge === true} />
        </div>
        {description && <CardDescription className="text-xs">{description}</CardDescription>}
        {actions && <CardAction className="self-center">{actions}</CardAction>}
      </CardHeader>
      <CardContent className={cn("px-4", attribution ? "pb-1" : "pb-4", contentClassName)}>{children}</CardContent>
      {attribution && (
        <CardFooter className="bg-transparent px-4 py-2.5">
          <Attribution />
        </CardFooter>
      )}
    </Card>
  );
}
