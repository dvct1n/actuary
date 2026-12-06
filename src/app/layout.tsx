import type { Metadata, Viewport } from "next";
import { Fira_Code, Fira_Sans } from "next/font/google";
import "./globals.css";
import WalletProviders from "@/components/WalletProviders";
import Header from "@/components/Header";
import { Footer } from "@/components/Attribution";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/sonner";
import { cn } from "@/lib/utils";

const firaSans = Fira_Sans({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--font-fira-sans", display: "swap" });
const firaCode = Fira_Code({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-fira-code", display: "swap" });

export const metadata: Metadata = {
  title: "Actuary — life tables for Solana pools",
  description: "Price the risk that a Solana pool dies, like an insurance life table. Data: CoinGecko.",
};

export const viewport: Viewport = { themeColor: "#0f172a", colorScheme: "dark" };

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={cn("dark", firaSans.variable, firaCode.variable)}>
      <body className="min-h-dvh bg-background font-sans text-foreground antialiased">
        <a
          href="#main"
          className="sr-only z-50 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
        >
          Skip to content
        </a>
        <WalletProviders>
          <TooltipProvider delayDuration={200}>
            <div className="flex min-h-dvh flex-col">
              <Header />
              <main id="main" className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 md:px-6 md:py-8">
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
