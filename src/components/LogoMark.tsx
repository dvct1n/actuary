import { cn } from "@/lib/utils";

/** Logo mark: a Kaplan-Meier step curve falling to a final "death" point, on a violet gradient tile. */
export function LogoMark({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "relative flex size-8 items-center justify-center rounded-[9px] bg-primary bg-primary-gradient text-primary-foreground shadow-[inset_0_1px_0_rgb(255_255_255/0.22),0_6px_20px_-6px_var(--primary)]",
        className,
      )}
    >
      <svg viewBox="0 0 24 24" className="size-[62%]" fill="none" aria-hidden>
        <path d="M3 5h5v4h4v4h4v4h3" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="20.5" cy="17" r="2.1" fill="currentColor" />
      </svg>
    </span>
  );
}
