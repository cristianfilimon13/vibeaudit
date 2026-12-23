"use client";

import { useId, type ReactElement } from "react";
import { Tooltip } from "radix-ui";

/**
 * A disabled control that says why. The child must be disabled with
 * `aria-disabled="true"`, not `disabled`: a `disabled` button gets no pointer
 * or focus events, so the tooltip could never open. The reason opens in a
 * tooltip on hover and on keyboard focus, and it is the control's accessible
 * description, so a screen reader reads it without the tooltip.
 */
export function DisabledReason({ reason, children }: { reason: string; children: ReactElement }) {
  const descriptionId = useId();

  return (
    <Tooltip.Provider delayDuration={150}>
      <Tooltip.Root>
        <Tooltip.Trigger asChild aria-describedby={descriptionId}>
          {children}
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            side="top"
            sideOffset={6}
            className="z-50 max-w-[260px] rounded-md bg-ink-900 px-2.5 py-1.5 text-xs leading-snug text-ink-0 dark:bg-ink-100 dark:text-ink-1000"
          >
            {reason}
            <Tooltip.Arrow className="fill-ink-900 dark:fill-ink-100" />
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
      <span id={descriptionId} className="sr-only">
        {reason}
      </span>
    </Tooltip.Provider>
  );
}
