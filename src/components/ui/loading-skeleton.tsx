import type { ReactNode } from "react";

/**
 * A loading placeholder that a screen reader can read. The pulse blocks are
 * empty, so they say nothing; the sr-only label says what is loading, inside
 * a `role="status"` region.
 *
 * Without children, `className` styles the element as the single pulse block
 * (`h-80 animate-pulse rounded-[12px] bg-muted`). With children, it lays out
 * the blocks (`grid gap-4`, `space-y-4`); the label is `position: absolute`,
 * so it takes no grid cell and no space.
 */
export function LoadingSkeleton({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div role="status" className={className}>
      <span className="sr-only">{label}</span>
      {children}
    </div>
  );
}
