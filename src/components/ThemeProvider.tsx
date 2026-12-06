"use client";
import { ThemeProvider as NextThemesProvider } from "next-themes";
import type { ComponentProps } from "react";

/** next-themes: class on <html> ("dark" / "light"), default dark, follows the OS when set to System, saved in localStorage.
 *  Transitions stay on during a switch so the Fuji scene can cross-fade between DAY and NIGHT. */
export function ThemeProvider(props: ComponentProps<typeof NextThemesProvider>) {
  return <NextThemesProvider attribute="class" defaultTheme="dark" enableSystem storageKey="actuary-theme" {...props} />;
}
