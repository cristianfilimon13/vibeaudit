"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  SidebarContext,
  SidebarContextValue,
} from "@/lib/redesign/sidebar-types";

const storageKey = "vibeaudit:sidebar:open";
const storageEvent = "vibeaudit:sidebar:open:change";
const searchInputId = "redesign-sidebar-search";

type SidebarChromeValue = Pick<SidebarContextValue, "open" | "toggle" | "setOpen">;
type SidebarSlotValue = Pick<SidebarContextValue, "context" | "setContext">;

const ChromeContext = createContext<SidebarChromeValue | null>(null);
const SlotContext = createContext<SidebarSlotValue | null>(null);

function subscribeToOpenStore(callback: () => void) {
  window.addEventListener(storageEvent, callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener(storageEvent, callback);
    window.removeEventListener("storage", callback);
  };
}

function getOpenSnapshot(): boolean {
  const stored = window.localStorage.getItem(storageKey);
  return stored === null ? true : stored === "true";
}

function getOpenServerSnapshot(): boolean {
  return true;
}

// The panel animates its width from 0, and its content sits in an
// overflow-hidden box: a scrolling focus would shift that content sideways.
function focusSearchInput() {
  document.getElementById(searchInputId)?.focus({ preventScroll: true });
}

export function SidebarProvider({ children }: { children: React.ReactNode }) {
  const open = useSyncExternalStore(
    subscribeToOpenStore,
    getOpenSnapshot,
    getOpenServerSnapshot
  );
  const [context, setContext] = useState<SidebarContext>({ kind: null });
  const focusSearchOnOpen = useRef(false);

  const setOpen = useCallback((next: boolean) => {
    window.localStorage.setItem(storageKey, String(next));
    window.dispatchEvent(new Event(storageEvent));
  }, []);

  const toggle = useCallback(() => {
    setOpen(!getOpenSnapshot());
  }, [setOpen]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (getOpenSnapshot()) {
          focusSearchInput();
          return;
        }
        // A collapsed panel is 0 px wide and aria-hidden, so focus would land
        // in a hidden input. Open it first; the effect below focuses the input
        // once the open panel has rendered.
        focusSearchOnOpen.current = true;
        setOpen(true);
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setOpen]);

  useEffect(() => {
    if (open && focusSearchOnOpen.current) {
      focusSearchOnOpen.current = false;
      focusSearchInput();
    }
  }, [open]);

  const chromeValue = useMemo(
    () => ({ open, toggle, setOpen }),
    [open, setOpen, toggle]
  );
  const slotValue = useMemo(() => ({ context, setContext }), [context]);

  return (
    <ChromeContext.Provider value={chromeValue}>
      <SlotContext.Provider value={slotValue}>{children}</SlotContext.Provider>
    </ChromeContext.Provider>
  );
}

export function useSidebarChrome() {
  const value = useContext(ChromeContext);
  if (!value) {
    throw new Error("useSidebarChrome must be used within SidebarProvider");
  }
  return value;
}

export function useSidebar() {
  const chrome = useContext(ChromeContext);
  const slot = useContext(SlotContext);
  if (!chrome || !slot) {
    throw new Error("useSidebar must be used within SidebarProvider");
  }
  return { ...chrome, ...slot };
}
