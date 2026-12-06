import type { LucideIcon } from "lucide-react";
import { Loader2 } from "lucide-react";
import { NAV, TINT_TILE } from "@/components/nav";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { cn } from "@/lib/utils";
import { FujiScene } from "@/components/scene/FujiScene";

/** Page title + one-line description, the same on every page. */
export function PageHeader({ title, description, icon: Icon, actions }: { title: string; description?: React.ReactNode; icon?: LucideIcon; actions?: React.ReactNode }) {
  const tint = NAV.find((n) => n.title === title || n.icon === Icon)?.tint ?? "violet";
  return (
    <div className="relative flex flex-col gap-4 pb-2 sm:flex-row sm:items-end sm:justify-between">
      {/* Slim Fuji horizon from the very top of the page (under the translucent header) behind the title. */}
      <FujiScene variant="band" className="absolute -top-24 left-1/2 -z-10 h-[260px] w-screen -translate-x-1/2 sm:h-[300px] md:-top-26" />
      <div className="min-w-0">
        <div className="flex items-center gap-4">
          {Icon && (
            <span className={cn("flex size-11 shrink-0 items-center justify-center rounded-xl border sm:size-12", TINT_TILE[tint])}>
              <Icon className="size-5 sm:size-6" aria-hidden />
            </span>
          )}
          <h1 className="text-3xl font-bold tracking-tight text-balance sm:text-[2.5rem] sm:leading-tight">{title}</h1>
        </div>
        {description && <p className="mt-4 max-w-3xl text-[15px] leading-relaxed text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

export type Tone = "default" | "positive" | "negative" | "warning" | "muted";
export const TONE: Record<Tone, string> = {
  default: "text-foreground",
  positive: "text-success",
  negative: "text-danger",
  warning: "text-warning",
  muted: "text-muted-foreground",
};
/** Tone for a signed number: negative red, positive green, zero/missing neutral. */
export const signTone = (x: number | null | undefined): Tone => (x == null || x === 0 ? "default" : x < 0 ? "negative" : "positive");

/** Tinted surface per tone: green for good, red for bad, amber for caution. */
export const TILE: Record<Tone, string> = {
  default: "border-border bg-surface",
  positive: "border-success/25 bg-success/[0.06]",
  negative: "border-danger/25 bg-danger/[0.06]",
  warning: "border-warning/30 bg-warning/[0.06]",
  muted: "border-border bg-surface",
};

/** KPI tile: small label, big mono number, optional hint line. Tinted by tone. */
export function Stat({
  label,
  value,
  hint,
  tone = "default",
  icon: Icon,
  emphasis = false,
  className,
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  hint?: React.ReactNode;
  tone?: Tone;
  icon?: LucideIcon;
  emphasis?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0 rounded-2xl border p-4", emphasis && tone === "default" ? "border-brand/30 bg-brand/[0.06]" : TILE[tone], className)}>
      <div className="flex items-start gap-1.5 text-xs font-medium text-muted-foreground">
        {Icon && <Icon className="size-3.5 shrink-0" aria-hidden />}
        <span className="leading-tight">{label}</span>
      </div>
      <div className={cn("num mt-2 leading-tight font-semibold tracking-tight break-words", emphasis ? "text-2xl" : "text-xl", TONE[tone])}>{value}</div>
      {hint && <div className="mt-1 text-xs leading-snug text-muted-foreground">{hint}</div>}
    </div>
  );
}

/** Labelled form control with optional helper text and inline error. */
export function FormField({
  id,
  label,
  hint,
  error,
  className,
  children,
}: {
  id: string;
  label: React.ReactNode;
  hint?: React.ReactNode;
  error?: string | null;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <Field data-invalid={error ? true : undefined} className={cn("gap-1.5", className)}>
      <FieldLabel htmlFor={id} className="text-xs font-medium text-foreground/90">{label}</FieldLabel>
      {children}
      {hint && !error && <FieldDescription id={`${id}-hint`} className="text-xs">{hint}</FieldDescription>}
      {error && <FieldError id={`${id}-error`} className="text-xs text-danger">{error}</FieldError>}
    </Field>
  );
}

/** Primary action with a loading state: spinner, disabled, aria-busy; the label stays the accessible name. */
export function ActionButton({
  busy = false,
  busyLabel,
  icon: Icon,
  children,
  disabled,
  ...props
}: React.ComponentProps<typeof Button> & { busy?: boolean; busyLabel?: string; icon?: LucideIcon }) {
  return (
    <Button disabled={disabled || busy} aria-busy={busy || undefined} {...props}>
      {busy ? <Loader2 className="animate-spin" aria-hidden /> : Icon ? <Icon aria-hidden /> : null}
      {busy && busyLabel ? busyLabel : children}
    </Button>
  );
}

/** Small mono metadata line (data/model version etc.). */
export function MetaLine({ children, className }: { children: React.ReactNode; className?: string }) {
  return <p className={cn("num text-[11px] leading-relaxed break-all text-muted-foreground", className)}>{children}</p>;
}

/** Pill chip for verdicts and states, tinted by tone. */
export function Pill({ tone = "default", icon: Icon, children, className }: { tone?: Tone; icon?: LucideIcon; children: React.ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex h-7 w-fit items-center gap-1.5 rounded-full border px-3 text-xs font-semibold", TILE[tone], TONE[tone], className)}>
      {Icon && <Icon className="size-3.5" aria-hidden />}
      {children}
    </span>
  );
}
