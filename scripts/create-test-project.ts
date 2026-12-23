#!/usr/bin/env npx tsx
/**
 * Create a local `filesystem` project for a checkout on this machine, owned by
 * the first non-e2e user. Dev harness for exercising a run end-to-end without
 * the UI. The project is named after the checkout's directory.
 *
 * Usage:
 *   npx tsx scripts/create-test-project.ts --path <repo-dir>
 *
 * Example:
 *   npx tsx scripts/create-test-project.ts --path ./repos/my-app
 */
import "dotenv/config";
import fs from "fs";
import path from "path";
import { prisma } from "@/lib/prisma";
import { generateProjectSlug } from "@/lib/slug/project-slug";

const USAGE = "Usage: npx tsx scripts/create-test-project.ts --path <repo-dir>";

function parseArgs(): { repoPath: string } {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  const idx = args.indexOf("--path");
  const value = idx !== -1 ? args[idx + 1] : undefined;
  if (!value || value.startsWith("--")) {
    console.error(USAGE);
    process.exit(1);
  }
  const repoPath = path.resolve(value);
  if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) {
    console.error(`Not a directory: ${repoPath}`);
    process.exit(1);
  }
  return { repoPath };
}

async function main() {
  const { repoPath } = parseArgs();

  const user = await prisma.user.findFirst({
    where: { email: { not: { contains: "e2e" } } },
    select: { id: true, email: true },
  });
  if (!user) throw new Error("No real user found — log in first via the UI");
  console.log("User:", user.email, user.id);

  const name = path.basename(repoPath);
  const slug = await generateProjectSlug(name, { userId: user.id, client: prisma });

  const project = await prisma.project.create({
    data: {
      name,
      slug,
      repoPath,
      repoType: "filesystem",
      userId: user.id,
    },
  });
  console.log("Project created:", project.id, project.slug);

  await prisma.$disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
