import { mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium, type FullConfig } from "@playwright/test";
import { PrismaPg } from "@prisma/adapter-pg";
import bcrypt from "bcryptjs";
import { config as loadEnv } from "dotenv";
import { PrismaClient } from "../../../src/generated/prisma";

loadEnv({ path: ".env", quiet: true });

const storageStatePath = path.resolve(__dirname, "storageState.json");
const authEmail = process.env.E2E_AUTH_EMAIL ?? "e2e-project-flow@example.com";
const authPassword = process.env.E2E_AUTH_PASSWORD ?? "VibeAudit-e2e-password-1";

async function seedUser(prisma: PrismaClient) {
  const password = await bcrypt.hash(authPassword, 12);
  const user = await prisma.user.upsert({
    where: { email: authEmail },
    create: {
      email: authEmail,
      name: "E2E User",
      password,
      emailVerified: new Date(),
    },
    update: {
      password,
      emailVerified: new Date(),
    },
  });

  const existingProject = await prisma.project.findFirst({
    where: {
      userId: user.id,
      slug: "e2e-auth-smoke",
    },
    select: { id: true },
  });

  if (existingProject) {
    await prisma.project.update({
      where: { id: existingProject.id },
      data: { deletedAt: null },
    });
  } else {
    await prisma.project.create({
      data: {
        userId: user.id,
        name: "E2E Auth Smoke",
        slug: "e2e-auth-smoke",
        repoPath: "/tmp/vibeaudit-e2e-auth-smoke",
        repoType: "filesystem",
      },
    });
  }
}

export default async function globalSetup(config: FullConfig) {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required for Playwright auth setup");
  }

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
  });

  const baseURL =
    String(config.projects[0]?.use.baseURL ?? process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3135");
  const browser = await chromium.launch();

  try {
    await seedUser(prisma);
    await mkdir(path.dirname(storageStatePath), { recursive: true });

    const page = await browser.newPage({ baseURL });
    await page.goto("/auth/login");
    await page.getByLabel("Email").fill(authEmail);
    await page.getByLabel("Password").fill(authPassword);
    await page.getByRole("button", { name: /^Sign in$/ }).click();
    await page.waitForURL(/\/dashboard/, { timeout: 15_000 });
    await page.context().storageState({ path: storageStatePath });
  } finally {
    await browser.close();
    await prisma.$disconnect();
  }
}
