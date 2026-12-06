import type { Metadata, Viewport } from "next";
import { Inter, JetBrains_Mono, Plus_Jakarta_Sans } from "next/font/google";
import "./globals.css";
import WalletProviders from "@/components/WalletProviders";
import Header from "@/components/Header";
import { Footer } from "@/components/Attribution";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/sonner";
import { cn } from "@/lib/utils";
import { ThemeProvider } from "@/components/ThemeProvider";
import { metadataBase, pageMetadata } from "@/lib/site-metadata";

// Inter: precise UI and body text. Plus Jakarta Sans: headings and display labels. JetBrains Mono: tabular numbers.
const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });
const jakarta = Plus_Jakarta_Sans({ subsets: ["latin"], weight: ["500", "600", "700", "800"], variable: "--font-jakarta", display: "swap" });
const mono = JetBrains_Mono({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-jetbrains", display: "swap" });

const home = pageMetadata("Life tables for Solana pools", "Price the risk that a Solana pool dies, like an insurance life table. Data: CoinGecko.", "/");
export const metadata: Metadata = {
  ...home,
  metadataBase: metadataBase(),
  // Pages set their own title ("Risk Card"); the template adds the site name. The home page uses the default.
  title: { default: "Actuary — life tables for Solana pools", template: "%s — Actuary" },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#09090b" },
    { media: "(prefers-color-scheme: light)", color: "#faf5ff" },
  ],
  colorScheme: "dark light",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={cn(inter.variable, jakarta.variable, mono.variable)} suppressHydrationWarning>
      <head>
        {/* Marks JS as available so scroll-reveal may hide content until it enters the viewport (no JS: nothing hidden). */}
        <script dangerouslySetInnerHTML={{ __html: "document.documentElement.classList.add('js')" }} />
      </head>
      <body className="min-h-dvh bg-background font-sans text-foreground antialiased">
        <a
          href="#main"
          className="sr-only z-50 rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
        >
          Skip to content
        </a>
        <ThemeProvider>
          <WalletProviders>
            <TooltipProvider delayDuration={200}>
              <div className="relative isolate flex min-h-dvh flex-col overflow-x-clip">
                <Header />
                <main id="main" className="mx-auto w-full max-w-7xl flex-1 px-4 py-8 md:px-6 md:py-10">
                  {children}
                </main>
                <Footer />
              </div>
              <Toaster position="bottom-right" />
            </TooltipProvider>
          </WalletProviders>
        </ThemeProvider>
      </body>
    </html>
  );
}
