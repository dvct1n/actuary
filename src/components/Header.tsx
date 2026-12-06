"use client";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useState } from "react";
import { usePathname } from "next/navigation";
import { Activity, Menu } from "lucide-react";
import { CLUSTER } from "@/lib/solana/config";
import { NAV, isActive } from "@/components/nav";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

const WalletMultiButton = dynamic(
  async () => (await import("@solana/wallet-adapter-react-ui")).WalletMultiButton,
  { ssr: false, loading: () => <div className="h-8 w-32 rounded-md bg-muted" aria-hidden /> },
);

function Brand() {
  return (
    <Link href="/" className="flex shrink-0 items-center gap-2 rounded-sm" aria-label="Actuary home">
      <span className="flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground">
        <Activity className="size-4" aria-hidden />
      </span>
      <span className="hidden font-mono text-sm font-semibold tracking-[0.18em] text-foreground min-[380px]:inline">ACTUARY</span>
    </Link>
  );
}

export default function Header() {
  const path = usePathname();
  const [open, setOpen] = useState(false);
  return (
    <header className="sticky top-0 z-40 border-b bg-background/90 backdrop-blur supports-[backdrop-filter]:bg-background/75">
      <div className="mx-auto flex h-14 w-full max-w-7xl items-center gap-2 px-4 md:px-6">
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetTrigger asChild>
            <Button variant="ghost" size="icon" className="-ml-2 size-9 lg:hidden" aria-label="Open navigation">
              <Menu className="size-5" aria-hidden />
            </Button>
          </SheetTrigger>
          <SheetContent side="left" className="w-72 gap-0 p-0">
            <SheetHeader className="border-b p-4">
              <SheetTitle className="flex items-center gap-2 font-mono text-sm tracking-[0.18em]">
                <Activity className="size-4 text-primary" aria-hidden /> ACTUARY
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
                    className={cn("flex items-start gap-3 rounded-md px-3 py-2.5 transition-colors hover:bg-muted", active && "bg-muted")}
                  >
                    <Icon className={cn("mt-0.5 size-4 shrink-0", active ? "text-primary" : "text-muted-foreground")} aria-hidden />
                    <span>
                      <span className="block text-sm font-medium">{title}</span>
                      <span className="block text-xs text-muted-foreground">{description}</span>
                    </span>
                  </Link>
                );
              })}
            </nav>
          </SheetContent>
        </Sheet>

        <Brand />

        <nav aria-label="Main" className="ml-4 hidden h-full items-center gap-0.5 lg:flex">
          {NAV.map(({ href, label }) => {
            const active = isActive(path, href);
            return (
              <Link
                key={href}
                href={href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "relative flex h-full items-center px-2.5 text-sm font-medium whitespace-nowrap transition-colors",
                  active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {label}
                <span className={cn("absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-primary transition-opacity", active ? "opacity-100" : "opacity-0")} aria-hidden />
              </Link>
            );
          })}
        </nav>

        <div className="ml-auto flex items-center gap-2">
          <Badge
            variant="outline"
            className="h-6 gap-1.5 rounded-md border-warning/40 bg-warning/10 px-2 font-mono text-[11px] tracking-wider text-warning uppercase"
            title={`Solana cluster: ${CLUSTER}`}
          >
            <span className="size-1.5 rounded-full bg-warning" aria-hidden />
            {CLUSTER}
          </Badge>
          <WalletMultiButton />
        </div>
      </div>
    </header>
  );
}
