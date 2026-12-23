"use client";

import type { ReactNode } from "react";
import { useState } from "react";
import { signIn } from "next-auth/react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { loginDestination } from "@/lib/auth/login-destination";

const INVALID_CREDENTIALS = "Invalid email or password";
// Matches the window in src/lib/auth/login-attempts.ts.
const TOO_MANY_ATTEMPTS =
  "Too many failed sign-ins for this email. Wait 15 minutes, then try again.";
const ERROR_ID = "login-error";

interface LoginFormProps {
  // The page passes `isGithubAppEnabled()`: without the GITHUB_APP_* set the
  // GitHub provider is not registered, so the button would only lead to an error.
  githubEnabled: boolean;
  githubBadge?: ReactNode;
  credentialsBadge?: ReactNode;
  // The page passes `isSignupOpen()`: registration is closed after the first
  // account unless ALLOW_SIGNUP=true, so the link is hidden by default.
  showRegisterLink?: boolean;
}

export function LoginForm({
  githubEnabled,
  githubBadge,
  credentialsBadge,
  showRegisterLink = false,
}: LoginFormProps) {
  const searchParams = useSearchParams();
  const [loading, setLoading] = useState(false);
  // Shown inline and tied to the fields: a toast alone is not announced as
  // the form's error, and it leaves the fields unmarked.
  const [error, setError] = useState<string | null>(null);

  function currentDestination(): string {
    return loginDestination(
      searchParams.get("callbackUrl"),
      window.location.hash,
      window.location.origin
    );
  }

  async function handleCredentials(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setLoading(true);
    setError(null);

    const formData = new FormData(e.currentTarget);
    const result = await signIn("credentials", {
      email: formData.get("email"),
      password: formData.get("password"),
      redirect: false,
    });

    setLoading(false);

    if (result?.error) {
      const message =
        result.code === "too_many_attempts" ? TOO_MANY_ATTEMPTS : INVALID_CREDENTIALS;
      setError(message);
      toast.error(message);
    } else {
      // Computed at the moment of the action, not at render: the hash lives
      // only in the browser, and the settings tab it names must survive the
      // trip through the login page. A full page load, not a client
      // navigation: Settings picks its tab from the hash on load, and a client
      // navigation renders it before the hash is in the URL.
      window.location.assign(currentDestination());
    }
  }

  function handleGithub() {
    signIn("github", { callbackUrl: currentDestination() });
  }

  return (
    <Card>
      <CardHeader className="text-center">
        <CardTitle asChild className="text-2xl">
          <h1>VibeAudit</h1>
        </CardTitle>
        <CardDescription>Sign in to your account</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {githubEnabled && (
          <>
            <Button
              variant="outline"
              className="w-full"
              onClick={handleGithub}
            >
              <span className="flex w-full items-center justify-center gap-2">
                Continue with GitHub
                {githubBadge}
              </span>
            </Button>

            <div className="flex items-center gap-4">
              <Separator className="flex-1" />
              <span className="text-xs text-muted-foreground">or</span>
              <Separator className="flex-1" />
            </div>
          </>
        )}

        <form onSubmit={handleCredentials} className="space-y-4">
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Label htmlFor="email">Email</Label>
              {credentialsBadge}
            </div>
            <Input
              id="email"
              name="email"
              type="email"
              autoComplete="email"
              placeholder="you@example.com"
              required
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? ERROR_ID : undefined}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="password">Password</Label>
            <Input
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? ERROR_ID : undefined}
            />
          </div>
          {error && (
            <div
              id={ERROR_ID}
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-red-700 dark:text-destructive"
            >
              {error}
            </div>
          )}
          <Button type="submit" className="w-full" disabled={loading}>
            {loading ? "Signing in..." : "Sign in"}
          </Button>
        </form>

        {showRegisterLink && (
          <p className="text-center text-sm text-muted-foreground">
            Don&apos;t have an account?{" "}
            <Link href="/auth/register" className="underline">
              Register
            </Link>
          </p>
        )}
      </CardContent>
    </Card>
  );
}
