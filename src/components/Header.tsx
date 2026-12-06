"use client";
import Link from "next/link";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { useWallet } from "@solana/wallet-adapter-react";
import { CLUSTER } from "@/lib/solana/config";

const WalletMultiButton = dynamic(
  async () => (await import("@solana/wallet-adapter-react-ui")).WalletMultiButton,
  { ssr: false },
);

const NAV = [
  ["/backtest", "Graveyard Backtester"],
  ["/risk", "Risk Card"],
  ["/autopsy", "Wallet Autopsy"],
  ["/lp", "LP Lab"],
  ["/hedge", "Hedge & RWA"],
  ["/receipts", "Receipts"],
] as const;

export default function Header() {
  const path = usePathname();
  const { connected, publicKey } = useWallet();
  return (
    <header className="border-b border-zinc-800 bg-zinc-950">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-4 px-4 py-3">
        <Link href="/" className="font-mono text-lg font-bold tracking-tight text-emerald-400">ACTUARY</Link>
        <nav className="flex flex-wrap gap-4 text-sm">
          {NAV.map(([href, label]) => (
            <Link key={href} href={href} className={path === href ? "text-white underline underline-offset-4" : "text-zinc-400 hover:text-white"}>
              {label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-3 text-xs">
          <span className="rounded border border-amber-700 px-2 py-0.5 font-mono uppercase text-amber-400">{CLUSTER}</span>
          <span className="font-mono text-zinc-500">
            {connected && publicKey ? `connected ${publicKey.toBase58().slice(0, 4)}…${publicKey.toBase58().slice(-4)}` : "not connected"}
          </span>
          <WalletMultiButton style={{ height: 34, fontSize: 13 }} />
        </div>
      </div>
    </header>
  );
}
