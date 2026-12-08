import Link from "next/link";
import { Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import type { Example, ExampleTone } from "@/lib/examples";

export const EXAMPLE_DOT: Record<ExampleTone, string> = {
  danger: "bg-danger",
  warning: "bg-warning",
  success: "bg-success",
  neutral: "bg-brand",
};

export const EXAMPLE_CHIP =
  "inline-flex items-center gap-2 rounded-full border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-brand/50 hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50";

export function TryLabel() {
  return <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Sparkles className="size-3.5 text-brand" aria-hidden />Try:</span>;
}

/** Example links (server-safe). The tone dot is paired with a text label, never color alone. */
export function ExampleLinks({ examples, hrefs, className }: { examples: Example[]; hrefs: string[]; className?: string }) {
  return (
    <div className={cn("flex flex-wrap items-center gap-2", className)} role="group" aria-label="Examples" data-testid="examples">
      <TryLabel />
      {examples.map((e, i) => (
        <Link key={e.address + e.label} href={hrefs[i]} className={EXAMPLE_CHIP} title={e.note}>
          <span className={cn("size-2 rounded-full", EXAMPLE_DOT[e.tone])} aria-hidden />
          {e.label}
        </Link>
      ))}
    </div>
  );
}
