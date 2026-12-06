"use client";
import { useSyncExternalStore } from "react";
import { useTheme } from "next-themes";
import { Check, Monitor, Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** Day = the light theme, Night = the dark theme (the values stay "light" / "dark" for next-themes and localStorage). */
const OPTIONS = [
  { value: "light", label: "Day", icon: Sun },
  { value: "dark", label: "Night", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
] as const;
const LABEL: Record<string, string> = { light: "Day", dark: "Night", system: "System" };

const noop = () => () => {};
/** True after hydration: the stored choice is only known on the client, so the check mark renders after mount. */
const useMounted = () => useSyncExternalStore(noop, () => true, () => false);

/**
 * Theme menu in the header: Day / Night / System. Keyboard: Enter/Space opens, arrows move, Enter picks.
 * The button shows a sun by day and a moon by night; both icons are always rendered and swapped with CSS on the .dark class
 * (rotate + scale), so there is no hydration mismatch and the morph is skipped under prefers-reduced-motion.
 */
export function ThemeToggle() {
  const { theme, setTheme } = useTheme();
  const mounted = useMounted();
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="relative size-9 overflow-hidden text-muted-foreground hover:text-foreground" aria-label="Change color theme" data-testid="theme-toggle">
              <Sun className="size-[18px] rotate-0 scale-100 opacity-100 transition-[rotate,scale,opacity] duration-500 ease-(--ease-out) dark:-rotate-90 dark:scale-0 dark:opacity-0" aria-hidden />
              <Moon className="absolute size-[18px] rotate-90 scale-0 opacity-0 transition-[rotate,scale,opacity] duration-500 ease-(--ease-out) dark:rotate-0 dark:scale-100 dark:opacity-100" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">{mounted && theme ? `Theme: ${LABEL[theme] ?? theme}` : "Theme"}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="min-w-36">
        {OPTIONS.map(({ value, label, icon: I }) => (
          <DropdownMenuItem key={value} onSelect={() => setTheme(value)} data-testid={`theme-${value}`}>
            <I aria-hidden />
            {label}
            {mounted && theme === value && <Check className="ml-auto" aria-label="selected" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
