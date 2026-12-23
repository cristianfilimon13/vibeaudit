import { cn } from "@/lib/utils";

export function LogoMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 28 28"
      aria-hidden="true"
      className={cn("h-7 w-7", className)}
    >
      <rect x="2.5" y="10" width="3.2" height="13" rx="1.6" fill="var(--amber-500)" />
      <rect x="7.8" y="6" width="3.2" height="17" rx="1.6" fill="var(--amber-400)" />
      <rect x="13.1" y="3" width="3.2" height="20" rx="1.6" fill="var(--ink-900)" />
      <rect x="18.4" y="7" width="3.2" height="16" rx="1.6" fill="var(--ink-700)" />
      <rect x="23.7" y="12" width="3.2" height="11" rx="1.6" fill="var(--ink-500)" />
    </svg>
  );
}
