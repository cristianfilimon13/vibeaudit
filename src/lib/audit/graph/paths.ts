import path from "node:path";
import { promises as fs } from "node:fs";

import { getCloneBaseDir, PROJECT_ID_PATTERN } from "@/lib/repo/base-dir";

export const GRAPH_DB_FILENAME = "graph.sqlite";
// Reserved under the clone base dir, like `fs` and `checklist-trials`.
export const GRAPH_STORE_DIR_NAME = "graphs";
const CRG_DIR_NAME = "crg";

/**
 * A project's graph store: `<CLONE_BASE_DIR>/graphs/<projectId>/`. The path is
 * built from the project id only, never from the repository path, so no file
 * in the audited repository (a committed symlink, say) can move a graph write
 * onto another project's store.
 */
export function getGraphStoreDir(projectId: string): string {
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    throw new Error("Invalid project id for graph store");
  }
  return path.join(getCloneBaseDir(), GRAPH_STORE_DIR_NAME, projectId);
}

export function getGraphStoreDbPath(projectId: string): string {
  return path.join(getGraphStoreDir(projectId), GRAPH_DB_FILENAME);
}

/** The code-review-graph data dir (`CRG_DATA_DIR`) inside the store. */
export function getGraphStoreCrgDir(projectId: string): string {
  return path.join(getGraphStoreDir(projectId), CRG_DIR_NAME);
}

/** Removes the project's whole store: the database, its WAL files and the CRG data dir. */
export async function removeGraphStoreDir(projectId: string): Promise<void> {
  await fs.rm(getGraphStoreDir(projectId), { recursive: true, force: true });
}

export async function ensureGraphStoreDir(projectId: string): Promise<string> {
  const dir = getGraphStoreDir(projectId);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}
