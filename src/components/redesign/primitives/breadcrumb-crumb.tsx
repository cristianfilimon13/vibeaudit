import { cn } from "@/lib/utils";

export function BreadcrumbCrumb({
  children,
  variant = "default",
}: {
  children: React.ReactNode;
  variant?: "default" | "branch" | "new" | "pulse" | "active";
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-[6px] border px-[11px] py-[6px] font-mono text-[11px] font-medium",
        variant === "default" &&
          "border-ink-200 bg-ink-100/60 text-ink-700 dark:border-white/[0.06] dark:bg-white/[0.04] dark:text-ink-300",
        variant === "active" &&
          "border-amber-600 bg-amber-500 text-ink-1000 dark:border-amber-700 dark:bg-amber-500 dark:text-ink-1000",
        variant === "branch" &&
          "border-ink-200 bg-ink-100 text-ink-700 dark:border-ink-700 dark:bg-ink-900 dark:text-ink-200",
        variant === "new" &&
          "border-amber-600 bg-amber-500 text-ink-1000 dark:border-amber-700 dark:bg-amber-500 dark:text-ink-1000",
        variant === "pulse" &&
          "border-ink-200 bg-ink-100/60 text-ink-700 dark:border-white/[0.06] dark:bg-white/[0.04] dark:text-ink-300"
      )}
    >
      {variant === "pulse" && (
        <span className="h-1.5 w-1.5 rounded-full bg-amber-500 [animation:va-live-dot_1.2s_ease-in-out_infinite]" />
      )}
      {children}
    </span>
  );
}
