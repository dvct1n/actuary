import type { LucideIcon } from "lucide-react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { cn } from "@/lib/utils";

/** Page title + one-line description, the same on every page. */
export function PageHeader({ title, description, icon: Icon, actions }: { title: string; description?: React.ReactNode; icon?: LucideIcon; actions?: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-3 border-b pb-5 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        <h1 className="flex items-center gap-2.5 text-xl font-semibold tracking-tight sm:text-2xl">
          {Icon && (
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-card text-primary">
              <Icon className="size-4" aria-hidden />
            </span>
          )}
          {title}
        </h1>
        {description && <p className="mt-2 max-w-3xl text-sm leading-relaxed text-muted-foreground">{description}</p>}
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

/** KPI tile: small label, big mono number, optional hint line. */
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
    <div className={cn("min-w-0 rounded-md border bg-background/40 p-3", emphasis && "border-primary/50 bg-primary/5", className)}>
      <div className="flex items-start gap-1.5 text-xs font-medium text-muted-foreground">
        {Icon && <Icon className="size-3.5 shrink-0" aria-hidden />}
        <span className="leading-tight">{label}</span>
      </div>
      <div className={cn("num mt-1.5 text-lg leading-tight font-semibold break-words", TONE[tone])}>{value}</div>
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
