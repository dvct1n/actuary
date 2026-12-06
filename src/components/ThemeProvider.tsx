"use client";
import { ThemeProvider as NextThemesProvider } from "next-themes";
import type { ComponentProps } from "react";

/** next-themes: class on <html> ("dark" / "light"), default dark, follows the OS when set to System, saved in localStorage. */
export function ThemeProvider(props: ComponentProps<typeof NextThemesProvider>) {
  return <NextThemesProvider attribute="class" defaultTheme="dark" enableSystem disableTransitionOnChange storageKey="actuary-theme" {...props} />;
}
