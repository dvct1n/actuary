"use client";
import { cn } from "@/lib/utils";
import type { Example } from "@/lib/examples";
import { EXAMPLE_CHIP, EXAMPLE_DOT, TryLabel } from "./ExampleLinks";

/** "Try an example" buttons that fill the form and run it. The tone dot is paired with a text label, never color alone. */
export function ExampleChips({ examples, onPick, disabled, className }: {
  examples: Example[];
  onPick: (e: Example) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap items-center gap-2", className)} role="group" aria-label="Examples" data-testid="examples">
      <TryLabel />
      {examples.map((e) => (
        <button key={e.address + e.label} type="button" className={EXAMPLE_CHIP} title={e.note} disabled={disabled} onClick={() => onPick(e)}>
          <span className={cn("size-2 rounded-full", EXAMPLE_DOT[e.tone])} aria-hidden />
          {e.label}
        </button>
      ))}
    </div>
  );
}
