"use client";

import { useCallback, useEffect, type RefObject } from "react";

// The one status change the user asked for and has not seen land yet. Module
// state, not component state: a status change often moves the row to another
// tier section, so React unmounts the row and mounts a new one. The new row
// shares nothing with the old one except the finding id.
// `origin` is the element that had focus when the user asked.
let pending: { id: string; status: string; origin: Element | null } | null = null;

// The user has not moved focus since the request: it is still on the control
// they pressed, or it dropped to the body because that control went away. A
// dialog that confirms the action also counts: the status can land before the
// dialog closes and hands focus back.
function focusStayedPut(origin: Element | null): boolean {
  const active = document.activeElement;
  if (!active || active === document.body || active === origin) return true;
  return active.closest('[role="dialog"], [role="alertdialog"]') !== null;
}

/**
 * A status change takes the control the user just pressed away: the action
 * disappears, or the row moves to another section. Focus then drops to the
 * body, and a keyboard or screen reader user starts again from the top of the
 * page. This hook moves focus to `target` (the row's own toggle) once the
 * status changes, in the new place the row ends up in.
 *
 * Call the returned `expectStatusChange` in the click handler of every control
 * that starts a status change. Only a change the user started moves focus: a
 * status that changes on its own (a refresh) never does, and neither does the
 * first render. Focus moves only if the user has not moved it since: a
 * request whose action failed cannot pull focus from another control later.
 *
 * It works when the row stays mounted and when it remounts under another
 * parent. If the row goes away and nothing takes its place in the same commit,
 * the request is dropped, so it cannot move focus to a row that mounts later.
 */
export function useFocusAfterStatusChange(
  id: string,
  status: string,
  target: RefObject<HTMLElement | null>
): () => void {
  useEffect(() => {
    if (!pending || pending.id !== id || pending.status === status) return;
    const { origin } = pending;
    pending = null;
    // The action may have failed and the status changed later on its own: if
    // the user went on to another control, focus stays there.
    if (!focusStayedPut(origin)) return;
    // No `preventScroll`: the row may have moved to a section far from where
    // the user pressed the button, and the focused element has to be visible.
    target.current?.focus();
  }, [id, status, target]);

  useEffect(
    () => () => {
      // A replacement row mounts in the same commit and takes the request in
      // its own effect, which runs before this microtask.
      queueMicrotask(() => {
        if (pending?.id === id) pending = null;
      });
    },
    [id]
  );

  return useCallback(() => {
    pending = { id, status, origin: document.activeElement };
  }, [id, status]);
}
