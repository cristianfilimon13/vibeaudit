"use client";

import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";

import type { ActiveAuditStatus } from "@/lib/audit/run-statuses";

export type ActiveRunStatus = ActiveAuditStatus;

export interface ActiveRun {
  id: string;
  slug: string;
  projectId: string;
  projectSlug: string;
  projectName: string;
  status: ActiveRunStatus;
  createdAt: string;
}

interface ActiveRunsContextValue {
  runs: ActiveRun[];
  byProjectId: Map<string, ActiveRun>;
  isLoading: boolean;
}

const ActiveRunsContext = createContext<ActiveRunsContextValue | null>(null);

const ACTIVE_INTERVAL_MS = 5000;
const IDLE_INTERVAL_MS = 30000;

export function ActiveRunsProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  // The poll below reads the current router through an Effect Event, so a new
  // router object does not restart the poll.
  const refreshShell = useEffectEvent(() => router.refresh());
  const [runs, setRuns] = useState<ActiveRun[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const runsLengthRef = useRef(0);
  const activeIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    // The state updates sit in promise callbacks, not after an `await`: the
    // effect calls this, and the react-hooks lint counts a setState after an
    // `await` as synchronous.
    function fetchActive() {
      fetch("/api/audit-runs/active", { cache: "no-store" })
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return (await res.json()) as { runs: ActiveRun[] };
        })
        .then((body) => {
          if (cancelled) return;
          setRuns(body.runs);
          runsLengthRef.current = body.runs.length;

          // When a previously-active run drops off the list it has finished. The
          // server-rendered shell (sidebar finding counts/grades in the dashboard
          // layout) does not re-render on client navigation, so refresh it once so
          // the just-completed run's results show up without a manual reload.
          const currentIds = new Set(body.runs.map((run) => run.id));
          let aRunFinished = false;
          for (const id of activeIdsRef.current) {
            if (!currentIds.has(id)) {
              aRunFinished = true;
              break;
            }
          }
          activeIdsRef.current = currentIds;
          if (aRunFinished) refreshShell();
        })
        .catch(() => {
          // Ambient background poll: intentionally swallow transient errors and
          // keep the last-known runs. No console (forbidden in client code) and no
          // toast — this is a passive sidebar refresh, not a user action. The next
          // scheduled tick recovers on its own.
        })
        .finally(() => {
          if (!cancelled) {
            setIsLoading(false);
            schedule();
          }
        });
    }

    function schedule() {
      const interval =
        runsLengthRef.current > 0 ? ACTIVE_INTERVAL_MS : IDLE_INTERVAL_MS;
      timer = setTimeout(fetchActive, interval);
    }

    fetchActive();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  const value = useMemo<ActiveRunsContextValue>(() => {
    const byProjectId = new Map<string, ActiveRun>();
    for (const run of runs) byProjectId.set(run.projectId, run);
    return { runs, byProjectId, isLoading };
  }, [runs, isLoading]);

  return (
    <ActiveRunsContext.Provider value={value}>
      {children}
    </ActiveRunsContext.Provider>
  );
}

export function useActiveRuns(): ActiveRunsContextValue {
  const ctx = useContext(ActiveRunsContext);
  if (!ctx) {
    throw new Error("useActiveRuns must be used within ActiveRunsProvider");
  }
  return ctx;
}
