"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, GitBranch } from "lucide-react";
import { Popover } from "radix-ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { projectBranchesResponseSchema } from "@/lib/schemas/project-branches";
import { cn } from "@/lib/utils";

// A long list is slow to render and to scan. The search narrows it.
const MAX_ROWS = 50;

type BranchList =
  | { status: "idle" | "loading" }
  | { status: "ready"; branches: string[]; currentBranch: string | null }
  | { status: "failed"; reason: string };

interface BranchPickerProps {
  projectId: string;
  mainBranch: string;
  value: string;
  onChange: (branch: string) => void;
}

/**
 * The branch of the next run. The list loads when the picker opens, so a project
 * page that only polls never asks the source for its branches. When the list does
 * not load, the main branch stays in it, with the reason: Run audit still works.
 */
export function BranchPicker({ projectId, mainBranch, value, onChange }: BranchPickerProps) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<BranchList>({ status: "idle" });
  const [search, setSearch] = useState("");
  // By name, not by index: the rows change when the list loads.
  const [activeBranch, setActiveBranch] = useState<string | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const activeRowRef = useRef<HTMLButtonElement>(null);
  const listId = useId();

  useEffect(() => () => requestRef.current?.abort(), []);

  const known =
    list.status === "ready" ? list.branches : [...new Set([mainBranch, value])];
  const needle = search.trim().toLowerCase();
  const matches = needle
    ? known.filter((branch) => branch.toLowerCase().includes(needle))
    : known;
  const rows = matches.slice(0, MAX_ROWS);
  const activeIndex = Math.max(0, rows.indexOf(activeBranch ?? value));
  const active = rows[activeIndex];

  useEffect(() => {
    if (open) activeRowRef.current?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  async function load() {
    requestRef.current?.abort();
    const request = new AbortController();
    requestRef.current = request;
    setList({ status: "loading" });
    const next = await fetchBranches(projectId, request.signal);
    if (!request.signal.aborted) setList(next);
  }

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (nextOpen) {
      setSearch("");
      setActiveBranch(null);
      void load();
    } else {
      requestRef.current?.abort();
    }
  }

  function choose(branch: string) {
    onChange(branch);
    handleOpenChange(false);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || rows.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActiveBranch(rows[(activeIndex + step + rows.length) % rows.length] ?? null);
    } else if (event.key === "Enter" && active !== undefined) {
      event.preventDefault();
      choose(active);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span className="font-mono text-[11px] uppercase tracking-[0.08em]">Branch</span>
      <Popover.Root open={open} onOpenChange={handleOpenChange}>
        <Popover.Trigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`Branch of the next run: ${value}`}
            className="max-w-64 bg-background font-mono text-xs font-normal text-foreground"
          >
            <GitBranch aria-hidden="true" className="size-3.5" />
            <span className="truncate" title={value}>
              {value}
            </span>
            <ChevronDown aria-hidden="true" className="size-3.5 text-muted-foreground" />
          </Button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            align="start"
            sideOffset={6}
            aria-label="Choose the branch of the next run"
            className="z-50 w-80 max-w-[calc(100vw-2rem)] rounded-lg border bg-popover p-2 text-popover-foreground shadow-md"
          >
            <Input
              role="combobox"
              aria-label="Search branches"
              aria-autocomplete="list"
              aria-expanded={rows.length > 0}
              aria-controls={listId}
              aria-activedescendant={
                active === undefined ? undefined : rowId(listId, activeIndex)
              }
              placeholder="Search branches"
              autoComplete="off"
              spellCheck={false}
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setActiveBranch(null);
              }}
              onKeyDown={handleKeyDown}
              className="h-8 text-sm"
            />
            <div
              id={listId}
              role="listbox"
              aria-label="Branches"
              className="mt-2 max-h-64 overflow-y-auto"
            >
              {rows.map((branch, index) => (
                <button
                  key={branch}
                  id={rowId(listId, index)}
                  ref={index === activeIndex ? activeRowRef : undefined}
                  type="button"
                  role="option"
                  // The arrow keys move through the options from the search field.
                  tabIndex={-1}
                  aria-selected={branch === value}
                  onMouseMove={() => setActiveBranch(branch)}
                  // Keeps the focus in the search field until the choice closes the popover.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(branch)}
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm",
                    index === activeIndex && "bg-accent text-accent-foreground"
                  )}
                >
                  <Check
                    aria-hidden="true"
                    className={cn("size-3.5 shrink-0", branch !== value && "invisible")}
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs" title={branch}>
                    {branch}
                  </span>{" "}
                  {branch === mainBranch ? (
                    <BranchTag>main branch</BranchTag>
                  ) : list.status === "ready" && branch === list.currentBranch ? (
                    <BranchTag>checked out</BranchTag>
                  ) : null}
                </button>
              ))}
            </div>
            {list.status === "failed" && (
              <div role="alert" className="mt-2 space-y-1 px-2 text-xs">
                <p>{list.reason}</p>
                <Button type="button" variant="link" size="xs" className="px-0" onClick={load}>
                  Try again
                </Button>
              </div>
            )}
            <p role="status" className="mt-2 px-2 text-xs text-muted-foreground empty:hidden">
              {listHint({ list, matchCount: matches.length, shownCount: rows.length, search })}
            </p>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      {value !== mainBranch && (
        <span className="text-sm">· Does not count in the project grade.</span>
      )}
    </div>
  );
}

function BranchTag({ children }: { children: string }) {
  return (
    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{children}</span>
  );
}

function rowId(listId: string, index: number): string {
  return `${listId}-${index}`;
}

function listHint({
  list,
  matchCount,
  shownCount,
  search,
}: {
  list: BranchList;
  matchCount: number;
  shownCount: number;
  search: string;
}): string | null {
  if (list.status === "loading") return "Loading branches…";
  if (list.status === "failed") return null;
  if (matchCount === 0) return `No branch matches "${search.trim()}".`;
  if (matchCount > shownCount) return `${shownCount} of ${matchCount} branches. Type to narrow the list.`;
  return null;
}

async function fetchBranches(projectId: string, signal: AbortSignal): Promise<BranchList> {
  try {
    const res = await fetch(`/api/projects/${projectId}/branches`, { signal });
    const data: unknown = await res.json();
    const list = res.ok ? projectBranchesResponseSchema.safeParse(data) : null;
    if (list?.success) return { status: "ready", ...list.data };
    return { status: "failed", reason: failureReason(data) };
  } catch {
    // Also the network and a response that is not JSON. An abort lands here too:
    // the caller drops it.
    return { status: "failed", reason: failureReason(null) };
  }
}

function failureReason(data: unknown): string {
  if (typeof data === "object" && data !== null && "error" in data) {
    if (typeof data.error === "string" && data.error) return data.error;
  }
  return "VibeAudit could not list the branches. The main branch still works.";
}
