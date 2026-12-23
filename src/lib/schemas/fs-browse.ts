import { z } from "zod";

/** Query of GET /api/projects/discover/filesystem. No `path` lists FS_PROJECT_ROOT. */
export const fsBrowseQuerySchema = z.object({
  // No trim: a folder name may start or end with a space, and the path the
  // browser handed out must come back byte for byte.
  path: z
    .string()
    .min(1)
    .max(4096)
    // POSIX only, like the rest of the filesystem source (it runs in Docker).
    .refine((value) => value.startsWith("/"), "path must be absolute")
    .refine((value) => !value.includes("\0"), "path must not contain NUL bytes")
    .optional(),
});

export type FsBrowseQuery = z.infer<typeof fsBrowseQuerySchema>;
