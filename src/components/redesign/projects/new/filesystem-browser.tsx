"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ChevronRight, FolderClosed, GitBranch } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useFocusOnChange } from "@/hooks/use-focus-on-change";
import { cn } from "@/lib/utils";

/** Mirrors FsBrowseListing in src/lib/repo/fs-browse.ts (a server module). */
interface FolderListing {
  root: string;
  path: string;
  parent: string | null;
  entries: Array<{ name: string; path: string; isGitRepo: boolean }>;
  truncated: boolean;
}

const ERROR_MESSAGES: Record<string, string> = {
  filesystem_disabled: "Filesystem projects are off on this instance.",
  no_root: "Set FS_PROJECT_ROOT, then restart VibeAudit.",
  root_missing: "FS_PROJECT_ROOT points to a folder that does not exist.",
  outside_root: "That folder is outside FS_PROJECT_ROOT.",
  not_found: "That folder does not exist anymore.",
  not_a_directory: "That path is a file, not a folder.",
  not_readable: "VibeAudit cannot read that folder. Check its permissions.",
};

const LOAD_FAILED_MESSAGE = "Could not load folders.";
const SESSION_ENDED_MESSAGE = "Your session has ended. Sign in again to browse folders.";

/**
 * HTML collapses whitespace and accessible names are trimmed, so "shop" and
 * "shop " would look and read the same while they bind different paths.
 * Leading, trailing and repeated whitespace shows as ␣; one inner space stays.
 */
function visibleName(name: string): string {
  return name.replace(/^\s+|\s+$|\s{2,}/g, (match) => "␣".repeat(match.length));
}

/** True when the listing, its path or one of its entries shows a ␣. */
function showsSpaceMark(listing: FolderListing): boolean {
  const segments = listing.path.slice(listing.root.length).split("/").filter(Boolean);
  return [listing.root, ...segments, ...listing.entries.map((entry) => entry.name)].some(
    (name) => visibleName(name) !== name,
  );
}

/** The folder the list shows, as the list's accessible name says it. */
function folderNameOf(path: string | null): string {
  const last = path?.split("/").filter(Boolean).at(-1);
  return last === undefined ? "the root folder" : visibleName(last);
}

function errorCodeOf(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null || !("code" in data)) return undefined;
  return typeof data.code === "string" ? data.code : undefined;
}

function isFolderListing(data: unknown): data is FolderListing {
  if (typeof data !== "object" || data === null) return false;
  const listing = data as Partial<FolderListing>;
  return (
    typeof listing.root === "string" &&
    typeof listing.path === "string" &&
    Array.isArray(listing.entries)
  );
}

type LoadState =
  | { status: "loading" }
  | { status: "ready"; listing: FolderListing }
  | { status: "error"; message: string };

/**
 * Folder browser for the Filesystem source. It lists the folders inside
 * FS_PROJECT_ROOT through GET /api/projects/discover/filesystem. Clicking a
 * folder opens it; "Select" hands its path to the form.
 */
export function FilesystemBrowser({
  selectedPath,
  onSelect,
}: {
  selectedPath: string;
  onSelect: (path: string) => void;
}) {
  // null = FS_PROJECT_ROOT. The server resolves it, so the client never builds it.
  const [path, setPath] = useState<string | null>(null);
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const spaceNoteId = useId();
  // Opening a folder unmounts the button that held focus. The list stays
  // mounted through loading, error and ready, so it can take focus at once and
  // keep it while the new listing swaps in. The first load does not count.
  const listRef = useRef<HTMLDivElement>(null);
  useFocusOnChange(listRef, path);

  useEffect(() => {
    // The previous listing stays on screen until the next one arrives: a local
    // listing takes milliseconds, and a loading state would flash on every click.
    const controller = new AbortController();
    const query = path === null ? "" : `?path=${encodeURIComponent(path)}`;

    fetch(`/api/projects/discover/filesystem${query}`, { signal: controller.signal })
      .then(async (res) => {
        // Without a session the proxy redirects /api/* to /auth/login, and
        // fetch follows it: the reply is the sign-in page, with a 200.
        if (res.redirected) {
          setState({ status: "error", message: SESSION_ENDED_MESSAGE });
          return;
        }
        // A reply that is not JSON rejects here and lands in the catch below.
        const data: unknown = await res.json();
        if (controller.signal.aborted) return;
        // A cookie that is present but no longer valid passes the proxy, and
        // the route answers 401 itself.
        if (res.status === 401) {
          setState({ status: "error", message: SESSION_ENDED_MESSAGE });
          return;
        }
        if (!res.ok) {
          const code = errorCodeOf(data);
          setState({
            status: "error",
            message: (code && ERROR_MESSAGES[code]) || LOAD_FAILED_MESSAGE,
          });
          return;
        }
        if (!isFolderListing(data)) {
          setState({ status: "error", message: LOAD_FAILED_MESSAGE });
          return;
        }
        setState({ status: "ready", listing: data });
      })
      .catch(() => {
        // An abort means the user opened another folder: that request owns the state.
        if (controller.signal.aborted) return;
        setState({ status: "error", message: LOAD_FAILED_MESSAGE });
      });

    return () => controller.abort();
  }, [path]);

  return (
    <div className="overflow-hidden rounded-[10px] border">
      {state.status === "ready" && (
        <Breadcrumbs listing={state.listing} onOpen={setPath} />
      )}

      <div
        ref={listRef}
        tabIndex={-1}
        role="group"
        aria-label={`Folders in ${folderNameOf(path)}`}
        className="max-h-80 overflow-y-auto outline-none"
      >
        {state.status === "loading" && (
          <p role="status" className="px-4 py-6 text-sm text-muted-foreground">
            Loading folders…
          </p>
        )}

        {state.status === "error" && (
          <div className="grid justify-items-start gap-3 px-4 py-5 text-sm">
            <p role="alert" className="text-muted-foreground">
              {state.message}
            </p>
            {path !== null && (
              <Button type="button" size="sm" variant="outline" onClick={() => setPath(null)}>
                Back to the root folder
              </Button>
            )}
          </div>
        )}

        {state.status === "ready" && state.listing.entries.length === 0 && (
          <p role="status" className="px-4 py-6 text-sm text-muted-foreground">
            No folders here. Dot folders and node_modules are hidden.
          </p>
        )}

        {state.status === "ready" && state.listing.entries.length > 0 && (
          <ul className="divide-y">
            {state.listing.entries.map((entry) => {
              const selected = entry.path === selectedPath;
              const label = visibleName(entry.name);
              // Only a name that shows a ␣ needs the note to be read with it.
              const noteId = label === entry.name ? undefined : spaceNoteId;
              const Icon = entry.isGitRepo ? GitBranch : FolderClosed;
              return (
                <li
                  key={entry.path}
                  className={cn(
                    "flex items-center gap-2 px-4 py-2",
                    selected && "bg-amber-500/5",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => setPath(entry.path)}
                    aria-label={`Open ${label}`}
                    aria-describedby={noteId}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md py-1 text-left transition-colors hover:text-amber-600 dark:hover:text-amber-400"
                  >
                    <Icon className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
                    <span className="truncate text-[13px] font-semibold">{label}</span>
                    {entry.isGitRepo && (
                      <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
                        git
                      </span>
                    )}
                    <ChevronRight className="ml-auto h-3 w-3 flex-shrink-0 text-muted-foreground" />
                  </button>
                  <Button
                    type="button"
                    size="xs"
                    variant={selected ? "default" : "outline"}
                    aria-pressed={selected}
                    aria-label={`Select ${label}`}
                    aria-describedby={noteId}
                    onClick={() => onSelect(entry.path)}
                  >
                    {selected ? "Selected" : "Select"}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {state.status === "ready" && showsSpaceMark(state.listing) && (
        <p id={spaceNoteId} className="border-t px-4 py-2 text-xs text-muted-foreground">
          ␣ marks a space at the start or end of a folder name, or in a run of spaces.
        </p>
      )}

      {state.status === "ready" && state.listing.truncated && (
        <p className="border-t px-4 py-2 text-xs text-muted-foreground">
          Showing the first {state.listing.entries.length} folders. Type the path below to
          reach the others.
        </p>
      )}
    </div>
  );
}

function Breadcrumbs({
  listing,
  onOpen,
}: {
  listing: FolderListing;
  onOpen: (path: string | null) => void;
}) {
  const crumbs = crumbsOf(listing);
  return (
    <nav
      aria-label="Folder path"
      className="flex flex-wrap items-center gap-1 border-b bg-muted/30 px-4 py-2 font-mono text-[11px]"
    >
      {crumbs.map((crumb, index) => {
        const last = index === crumbs.length - 1;
        return (
          <span key={crumb.path ?? "root"} className="flex items-center gap-1">
            {index > 0 && <ChevronRight className="h-3 w-3 text-muted-foreground" />}
            {last ? (
              <span aria-current="page" className="font-medium text-foreground">
                {crumb.label}
              </span>
            ) : (
              <button
                type="button"
                onClick={() => onOpen(crumb.path)}
                className="cursor-pointer text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
              >
                {crumb.label}
              </button>
            )}
          </span>
        );
      })}
    </nav>
  );
}

/** The root shows in full, so the user sees where the browser stops. */
function crumbsOf(listing: FolderListing): Array<{ label: string; path: string | null }> {
  const crumbs: Array<{ label: string; path: string | null }> = [
    { label: visibleName(listing.root), path: null },
  ];
  const rest = listing.path.slice(listing.root.length).split("/").filter(Boolean);
  let current = listing.root.replace(/\/+$/, "");
  for (const segment of rest) {
    current = `${current}/${segment}`;
    crumbs.push({ label: visibleName(segment), path: current });
  }
  return crumbs;
}
