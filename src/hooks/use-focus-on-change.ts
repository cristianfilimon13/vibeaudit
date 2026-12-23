"use client";

import { useEffect, useRef, type RefObject } from "react";

/**
 * Moves focus to `target` each time `key` changes, but not on the first
 * render: a page load must not steal focus. Use it when new content replaces
 * the content that held focus (a wizard step, a folder listing), so keyboard
 * and screen reader users do not drop back to the top of the document.
 *
 * It compares against the previous key, not a first-render flag: StrictMode
 * runs each effect twice on mount with the same refs, and a flag would read
 * the second run as a change.
 *
 * The target needs to be focusable: give a heading `tabIndex={-1}`.
 */
export function useFocusOnChange(target: RefObject<HTMLElement | null>, key: unknown) {
  const previousKey = useRef(key);
  useEffect(() => {
    if (Object.is(previousKey.current, key)) return;
    previousKey.current = key;
    target.current?.focus({ preventScroll: true });
  }, [key, target]);
}
