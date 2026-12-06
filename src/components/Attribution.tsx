export function Attribution({ className = "" }: { className?: string }) {
  return (
    <p className={`text-xs text-zinc-500 ${className}`}>
      Data:{" "}
      <a className="underline hover:text-zinc-300" href="https://www.coingecko.com" target="_blank" rel="noopener noreferrer">CoinGecko</a>
      {" · "}Powered by CoinGecko API
    </p>
  );
}

export function Footer() {
  return (
    <footer className="mt-16 border-t border-zinc-800 py-6 text-center">
      <Attribution />
      <p className="mt-1 text-xs text-zinc-600">Paper trading and Solana devnet only. Not financial advice.</p>
    </footer>
  );
}

export function PlaceholderBadge({ show = true }: { show?: boolean }) {
  if (!show) return null;
  return (
    <span className="rounded border border-fuchsia-700 bg-fuchsia-950 px-2 py-0.5 font-mono text-[10px] uppercase text-fuchsia-300">
      placeholder data
    </span>
  );
}

export function Panel({ title, badge, children }: { title: string; badge?: boolean; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-4">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-300">{title}</h2>
        <PlaceholderBadge show={badge === true} />
      </div>
      {children}
      <Attribution className="mt-3 border-t border-zinc-800 pt-2" />
    </section>
  );
}
