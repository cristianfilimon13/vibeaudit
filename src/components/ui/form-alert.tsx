import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

/**
 * A persistent, announced form error. A toast disappears and sits away from
 * the field, so every form shows its error here too; the toast stays as a
 * second channel. Link the field to it with `aria-describedby={id}`.
 *
 * Light text is `red-700`: the destructive token on its 10% tint is 4.16:1
 * in light mode, `red-700` is 5.61:1.
 */
export function FormAlert({
  id,
  children,
  className,
}: {
  id: string;
  children: ReactNode;
  className?: string;
}) {
  if (children == null || children === false || children === "") return null;
  return (
    <div
      id={id}
      role="alert"
      className={cn(
        "rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-red-700 dark:text-destructive",
        className
      )}
    >
      {children}
    </div>
  );
}
