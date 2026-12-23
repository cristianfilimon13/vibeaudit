import type { Metadata } from "next";
import { Suspense } from "react";

import { LastUsedBadge } from "@/components/auth/last-used-badge";
import { Card, CardContent } from "@/components/ui/card";
import { LoadingSkeleton } from "@/components/ui/loading-skeleton";
import { isSignupOpen } from "@/lib/auth/bootstrap-user";
import { isGithubAppEnabled } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import { RegisterForm } from "@/app/auth/register/register-form";

import { LoginForm } from "./login-form";

export const metadata: Metadata = { title: "Sign in" };

export default async function LoginPage() {
  // An empty instance has nobody to sign in: show the first-account form
  // instead. That account becomes the instance admin.
  if ((await prisma.user.count()) === 0) {
    return (
      <RegisterForm mode="first-account" githubEnabled={isGithubAppEnabled()} />
    );
  }

  const showRegisterLink = await isSignupOpen();

  return (
    <Suspense
      fallback={
        <Card>
          <CardContent className="p-8">
            <LoadingSkeleton
              label="Loading sign-in form"
              className="h-64 animate-pulse rounded bg-muted"
            />
          </CardContent>
        </Card>
      }
    >
      <LoginForm
        githubEnabled={isGithubAppEnabled()}
        githubBadge={<LastUsedBadge provider="github" />}
        credentialsBadge={<LastUsedBadge provider="credentials" />}
        showRegisterLink={showRegisterLink}
      />
    </Suspense>
  );
}
