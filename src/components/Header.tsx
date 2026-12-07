"use client";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { WalletReadyState } from "@solana/wallet-adapter-base";
import { usePathname } from "next/navigation";
import { Menu } from "lucide-react";
import { CLUSTER } from "@/lib/solana/config";
import { NAV, NAV_BADGE, isActive } from "@/components/nav";
import { LogoMark } from "@/components/LogoMark";
import { ThemeToggle } from "@/components/ThemeToggle";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

const WalletMultiButton = dynamic(
  async () => (await import("@solana/wallet-adapter-react-ui")).WalletMultiButton,
  { ssr: false, loading: () => <div className="h-9 w-36 rounded-(--radius-btn) bg-muted" aria-hidden /> },
);

/** Without any installed Solana wallet the adapter modal has nothing to offer: link to an installer instead. */
function NoWalletHint() {
  const { wallets } = useWallet();
  const [settled, setSettled] = useState(false);
  // Wallet-standard wallets register shortly after load; wait a moment so installed wallets do not see a flash.
  useEffect(() => {
    const t = setTimeout(() => setSettled(true), 1500);
    return () => clearTimeout(t);
  }, []);
  const installed = wallets.some((w) => w.readyState === WalletReadyState.Installed || w.readyState === WalletReadyState.Loadable);
  if (!settled || installed) return null;
  return (
    <a
      href="https://phantom.app/download"
      target="_blank"
      rel="noopener noreferrer"
      className="hidden text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground md:inline"
      title="No Solana wallet detected in this browser"
    >
      No wallet? Get Phantom
    </a>
  );
}

function Brand() {
  return (
    <Link href="/" className="flex shrink-0 items-center gap-2.5 rounded-lg" aria-label="Actuary home">
      <LogoMark />
      <span className="hidden font-display text-[17px] font-bold tracking-tight text-foreground min-[380px]:inline">actuary</span>
    </Link>
  );
}

export default function Header() {
  const path = usePathname();
  const [open, setOpen] = useState(false);
  return (
    <header className="sticky top-0 z-40 border-b bg-background/75 backdrop-blur-xl backdrop-saturate-150">
      <div className="mx-auto flex h-16 w-full max-w-7xl items-center gap-2 px-4 md:px-6">
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetTrigger asChild>
            <Button variant="ghost" size="icon" className="-ml-2 size-9 lg:hidden" aria-label="Open navigation">
              <Menu className="size-5" aria-hidden />
            </Button>
          </SheetTrigger>
          <SheetContent side="left" className="w-76 gap-0 p-0">
            <SheetHeader className="border-b p-4">
              <SheetTitle className="flex items-center gap-2.5 font-display text-lg font-bold">
                <LogoMark className="size-7" /> actuary
              </SheetTitle>
              <SheetDescription className="text-xs">Life tables for Solana pools</SheetDescription>
            </SheetHeader>
            <nav aria-label="Main" className="flex flex-col gap-0.5 p-2">
              {NAV.map(({ href, title, description, icon: Icon, badge }) => {
                const active = isActive(path, href);
                return (
                  <Link
                    key={href}
                    href={href}
                    onClick={() => setOpen(false)}
                    aria-current={active ? "page" : undefined}
                    className={cn("flex items-start gap-3 rounded-xl px-3 py-2.5 transition-colors hover:bg-muted", active && "bg-accent")}
                  >
                    <Icon className={cn("mt-0.5 size-4 shrink-0", active ? "text-brand" : "text-muted-foreground")} aria-hidden />
                    <span>
                      <span className="flex items-center gap-2 text-sm font-medium">
                        {title}
                        {badge && <span className={cn("rounded-full px-1.5 py-px text-[10px] leading-4 font-bold tracking-wide uppercase", NAV_BADGE[badge])}>{badge}</span>}
                      </span>
                      <span className="block text-xs text-muted-foreground">{description}</span>
                    </span>
                  </Link>
                );
              })}
            </nav>
          </SheetContent>
        </Sheet>

        <Brand />

        <nav aria-label="Main" className="ml-8 hidden items-center gap-0.5 lg:flex">
          {NAV.map(({ href, label, badge }) => {
            const active = isActive(path, href);
            return (
              <Link
                key={href}
                href={href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "relative flex h-8 items-center rounded-md px-3 text-[13.5px] font-medium whitespace-nowrap transition-colors duration-200",
                  active
                    ? "text-foreground after:absolute after:inset-x-3 after:-bottom-[17px] after:h-px after:bg-brand"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                {label}
                {badge && <span className={cn("ml-1.5 rounded-full px-1.5 py-px text-[10px] leading-4 font-bold tracking-wide uppercase", NAV_BADGE[badge])}>{badge}</span>}
              </Link>
            );
          })}
        </nav>

        <div className="ml-auto flex items-center gap-1.5 sm:gap-2">
          <Badge
            variant="outline"
            className="hidden h-7 gap-1.5 border-success/30 bg-success/10 px-2.5 text-xs text-success sm:inline-flex"
            title={`Solana cluster: ${CLUSTER}`}
          >
            <span className="animate-pulse-dot size-1.5 rounded-full bg-success" aria-hidden />
            {CLUSTER}
          </Badge>
          <ThemeToggle />
          <NoWalletHint />
          <WalletMultiButton />
        </div>
      </div>
    </header>
  );
}
