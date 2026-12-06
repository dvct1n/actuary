"use client";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useState } from "react";
import { usePathname } from "next/navigation";
import { Menu } from "lucide-react";
import { CLUSTER } from "@/lib/solana/config";
import { NAV, isActive } from "@/components/nav";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

const WalletMultiButton = dynamic(
  async () => (await import("@solana/wallet-adapter-react-ui")).WalletMultiButton,
  { ssr: false, loading: () => <div className="h-9 w-36 rounded-full bg-muted" aria-hidden /> },
);

/** Logo mark: a Kaplan-Meier step curve falling toward a coral "death" dot, on a green tile. */
export function LogoMark({ className }: { className?: string }) {
  return (
    <span className={cn("relative flex size-8 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-[0_0_24px_-6px_var(--primary)]", className)}>
      <svg viewBox="0 0 24 24" className="size-5" fill="none" aria-hidden>
        <path d="M3 5h5v4h4v4h4v4h5" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="20.5" cy="17" r="2.2" fill="#ff5c7a" stroke="currentColor" strokeWidth={1.2} />
      </svg>
    </span>
  );
}

function Brand() {
  return (
    <Link href="/" className="flex shrink-0 items-center gap-2.5 rounded-xl" aria-label="Actuary home">
      <LogoMark />
      <span className="hidden font-display text-xl font-semibold tracking-tight text-foreground min-[380px]:inline">actuary</span>
    </Link>
  );
}

export default function Header() {
  const path = usePathname();
  const [open, setOpen] = useState(false);
  return (
    <header className="sticky top-0 z-40 border-b border-border/60 bg-background/85 backdrop-blur-xl supports-[backdrop-filter]:bg-background/70">
      <div className="mx-auto flex h-16 w-full max-w-7xl items-center gap-2 px-4 md:px-6">
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetTrigger asChild>
            <Button variant="ghost" size="icon" className="-ml-2 size-9 lg:hidden" aria-label="Open navigation">
              <Menu className="size-5" aria-hidden />
            </Button>
          </SheetTrigger>
          <SheetContent side="left" className="w-76 gap-0 p-0">
            <SheetHeader className="border-b p-4">
              <SheetTitle className="flex items-center gap-2.5 font-display text-lg font-semibold">
                <LogoMark className="size-7" /> actuary
              </SheetTitle>
              <SheetDescription className="text-xs">Life tables for Solana pools</SheetDescription>
            </SheetHeader>
            <nav aria-label="Main" className="flex flex-col gap-0.5 p-2">
              {NAV.map(({ href, title, description, icon: Icon }) => {
                const active = isActive(path, href);
                return (
                  <Link
                    key={href}
                    href={href}
                    onClick={() => setOpen(false)}
                    aria-current={active ? "page" : undefined}
                    className={cn("flex items-start gap-3 rounded-2xl px-3 py-2.5 transition-colors hover:bg-muted", active && "bg-muted")}
                  >
                    <Icon className={cn("mt-0.5 size-4 shrink-0", active ? "text-primary" : "text-muted-foreground")} aria-hidden />
                    <span>
                      <span className="block font-display text-sm font-medium">{title}</span>
                      <span className="block text-xs text-muted-foreground">{description}</span>
                    </span>
                  </Link>
                );
              })}
            </nav>
          </SheetContent>
        </Sheet>

        <Brand />

        <nav aria-label="Main" className="ml-6 hidden items-center gap-1 rounded-full border border-border/70 bg-card/60 p-1 lg:flex">
          {NAV.map(({ href, label }) => {
            const active = isActive(path, href);
            return (
              <Link
                key={href}
                href={href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex h-8 items-center rounded-full px-3.5 font-display text-sm font-medium whitespace-nowrap transition-colors",
                  active ? "bg-muted text-foreground shadow-[inset_0_0_0_1px_var(--border)]" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                )}
              >
                {active && <span className="mr-1.5 size-1.5 rounded-full bg-primary" aria-hidden />}
                {label}
              </Link>
            );
          })}
        </nav>

        <div className="ml-auto flex items-center gap-2">
          <Badge
            variant="outline"
            className="hidden h-7 gap-1.5 border-primary/30 bg-primary/10 px-3 text-xs text-primary sm:inline-flex"
            title={`Solana cluster: ${CLUSTER}`}
          >
            <span className="animate-pulse-dot size-1.5 rounded-full bg-primary" aria-hidden />
            {CLUSTER}
          </Badge>
          <WalletMultiButton />
        </div>
      </div>
    </header>
  );
}
