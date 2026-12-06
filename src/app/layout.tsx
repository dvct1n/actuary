import type { Metadata, Viewport } from "next";
import { Fredoka, JetBrains_Mono, Nunito } from "next/font/google";
import "./globals.css";
import WalletProviders from "@/components/WalletProviders";
import Header from "@/components/Header";
import { Footer } from "@/components/Attribution";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/sonner";
import { cn } from "@/lib/utils";

// Fredoka: rounded display face for headings and UI. Nunito: rounded, readable body. JetBrains Mono: tabular numbers.
const fredoka = Fredoka({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--font-fredoka", display: "swap" });
const nunito = Nunito({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--font-nunito", display: "swap" });
const mono = JetBrains_Mono({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-jetbrains", display: "swap" });

export const metadata: Metadata = {
  title: "Actuary — life tables for Solana pools",
  description: "Price the risk that a Solana pool dies, like an insurance life table. Data: CoinGecko.",
};

export const viewport: Viewport = { themeColor: "#050705", colorScheme: "dark" };

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={cn("dark", fredoka.variable, nunito.variable, mono.variable)} suppressHydrationWarning>
      <head>
        {/* Marks JS as available so scroll-reveal may hide content until it enters the viewport (no JS: nothing hidden). */}
        <script dangerouslySetInnerHTML={{ __html: "document.documentElement.classList.add('js')" }} />
      </head>
      <body className="min-h-dvh bg-background font-sans text-foreground antialiased">
        <a
          href="#main"
          className="sr-only z-50 rounded-full bg-primary px-3 py-2 text-sm font-medium text-primary-foreground focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
        >
          Skip to content
        </a>
        <WalletProviders>
          <TooltipProvider delayDuration={200}>
            <div className="flex min-h-dvh flex-col overflow-x-clip">
              <Header />
              <main id="main" className="mx-auto w-full max-w-7xl flex-1 px-4 py-8 md:px-6 md:py-10">
                {children}
              </main>
              <Footer />
            </div>
            <Toaster position="bottom-right" />
          </TooltipProvider>
        </WalletProviders>
      </body>
    </html>
  );
}
