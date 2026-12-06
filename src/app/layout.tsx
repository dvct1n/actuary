import type { Metadata } from "next";
import "./globals.css";
import WalletProviders from "@/components/WalletProviders";
import Header from "@/components/Header";
import { Footer } from "@/components/Attribution";

export const metadata: Metadata = {
  title: "Actuary — life tables for Solana pools",
  description: "Price the risk that a Solana pool dies, like an insurance life table. Data: CoinGecko.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body className="bg-zinc-950 text-zinc-100 antialiased">
        <WalletProviders>
          <Header />
          <main className="mx-auto max-w-6xl px-4 py-8">{children}</main>
          <Footer />
        </WalletProviders>
      </body>
    </html>
  );
}
