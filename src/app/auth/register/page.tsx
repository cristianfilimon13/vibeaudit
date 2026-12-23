import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { LastUsedBadge } from "@/components/auth/last-used-badge";
import { isSignupOpen } from "@/lib/auth/bootstrap-user";
import { isGithubAppEnabled } from "@/lib/env";
import { prisma } from "@/lib/prisma";

import { RegisterForm } from "./register-form";

export const metadata: Metadata = { title: "Create account" };

export default async function RegisterPage() {
  // Closed after the first account unless ALLOW_SIGNUP=true. On an
  // empty instance, /auth/login shows the first-account form, which says that
  // this account becomes the admin.
  if (!(await isSignupOpen()) || (await prisma.user.count()) === 0) {
    redirect("/auth/login");
  }

  return (
    <RegisterForm
      githubEnabled={isGithubAppEnabled()}
      githubBadge={<LastUsedBadge provider="github" />}
      credentialsBadge={<LastUsedBadge provider="credentials" />}
    />
  );
}
