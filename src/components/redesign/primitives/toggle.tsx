"use client";

import { cn } from "@/lib/utils";

// The switch holds only its thumb, so every call site must name it.
type ToggleName =
  | { "aria-label": string; "aria-labelledby"?: never }
  | { "aria-labelledby": string; "aria-label"?: never };

export function Toggle({
  checked,
  onChange,
  className,
  disabled = false,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  className?: string;
  disabled?: boolean;
} & ToggleName) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      onKeyDown={(event) => {
        if (disabled) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onChange(!checked);
        }
      }}
      className={cn(
        "relative h-6 w-11 rounded-[999px] transition-colors duration-[180ms]",
        checked ? "bg-amber-500" : "bg-ink-300 dark:bg-ink-700",
        disabled && "cursor-not-allowed opacity-60",
        className
      )}
    >
      <span
        className={cn(
          "absolute left-0 top-1 h-4 w-4 rounded-full bg-white shadow-[var(--e-toggle-thumb)] transition-transform duration-[180ms]",
          checked ? "translate-x-6" : "translate-x-1"
        )}
      />
    </button>
  );
}
