import Link from "next/link";
import { ArrowUpRight, Database } from "lucide-react";
import { NAV } from "@/components/nav";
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
    <footer className="mt-20 border-t border-border/60">
      <div className="mx-auto grid w-full max-w-7xl gap-8 px-4 py-10 md:grid-cols-[1.2fr_2fr] md:px-6">
        <div className="space-y-3">
          <Link href="/" className="inline-flex items-center gap-2.5 rounded-xl" aria-label="Actuary home">
            <span className="flex size-7 items-center justify-center rounded-lg bg-primary text-primary-foreground">
              <svg viewBox="0 0 24 24" className="size-4" fill="none" aria-hidden>
                <path d="M3 5h5v4h4v4h4v4h5" stroke="currentColor" strokeWidth={2.6} strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
            <span className="font-display text-lg font-semibold">actuary</span>
          </Link>
          <p className="max-w-xs text-sm leading-relaxed text-muted-foreground">Life tables for Solana pools. Paper trading and Solana devnet only. Not financial advice.</p>
        </div>
        <div className="flex flex-col gap-6 sm:flex-row sm:items-start sm:justify-between">
          <nav aria-label="Footer" className="grid grid-cols-2 gap-x-8 gap-y-2 text-sm">
            {NAV.map(({ href, title }) => (
              <Link key={href} href={href} className="rounded text-muted-foreground transition-colors hover:text-foreground">{title}</Link>
            ))}
          </nav>
          <a
            href="https://www.coingecko.com"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex w-fit items-center gap-1.5 rounded-full border bg-card px-4 py-2 font-display text-sm font-medium text-foreground transition-colors hover:border-primary/50 hover:text-primary"
          >
            <Database className="size-4 text-primary" aria-hidden />
            Data by CoinGecko API
            <ArrowUpRight className="size-4" aria-hidden />
          </a>
        </div>
      </div>
      <div className="border-t border-border/60">
        <p className="mx-auto w-full max-w-7xl px-4 py-4 text-xs text-muted-foreground md:px-6">Powered by CoinGecko API · Built on Solana · Devnet and paper trading only.</p>
      </div>
    </footer>
  );
}

export function PlaceholderBadge({ show = true }: { show?: boolean }) {
  if (!show) return null;
  return (
    <Badge variant="outline" className="border-warning/40 bg-warning/10 text-[11px] text-warning">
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
    <Card className={cn("gap-4 py-0", className)}>
      <CardHeader className="gap-1 border-b border-border/70 px-5 py-4 [.border-b]:pb-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="font-display text-base font-semibold tracking-tight text-foreground">{title}</h2>
          <PlaceholderBadge show={badge === true} />
        </div>
        {description && <CardDescription className="text-[13px] leading-relaxed">{description}</CardDescription>}
        {actions && <CardAction className="self-center">{actions}</CardAction>}
      </CardHeader>
      <CardContent className={cn("px-5", attribution ? "pb-1" : "pb-5", contentClassName)}>{children}</CardContent>
      {attribution && (
        <CardFooter className="border-border/70 bg-transparent px-5 py-3">
          <Attribution />
        </CardFooter>
      )}
    </Card>
  );
}
