"use client";

import type { ReactNode } from "react";
import { useState } from "react";
import { signIn } from "next-auth/react";
import { useRouter } from "next/navigation";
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
import { passwordPolicyError } from "@/lib/auth/password-policy";

// "first-account": rendered by /auth/login on an empty instance. The account it
// creates becomes the instance admin.
export type RegisterFormMode = "register" | "first-account";

interface RegisterFormProps {
  // The page passes `isGithubAppEnabled()`: without the GITHUB_APP_* set the
  // GitHub provider is not registered, so the button would only lead to an error.
  githubEnabled: boolean;
  githubBadge?: ReactNode;
  credentialsBadge?: ReactNode;
  mode?: RegisterFormMode;
}

const HEADER_COPY: Record<RegisterFormMode, { title: string; description: string }> = {
  register: {
    title: "Create Account",
    description: "Get started with VibeAudit",
  },
  "first-account": {
    title: "Create the first account",
    description: "This account becomes the instance admin.",
  },
};

const SIGNUP_CLOSED_MESSAGE =
  "Registration is closed on this instance. Ask the admin for an account.";

// The proxy refuses a request whose browser address is not the instance
// address (AUTH_URL), for example 127.0.0.1 on an instance set up for
// localhost. Nothing reached the server, so say which address to use.
const ORIGIN_MISMATCH_MESSAGE =
  "This address is not the one this instance is set up for (AUTH_URL). Open VibeAudit at that address, or ask the admin to set AUTH_URL to this one.";

// True only when the session is set. A failed or thrown sign-in returns false:
// the account already exists, so the caller sends the user to the sign-in
// form instead of reporting the registration as failed.
async function signInNewAccount(
  email: FormDataEntryValue | null,
  password: string
): Promise<boolean> {
  try {
    const result = await signIn("credentials", {
      email,
      password,
      redirect: false,
    });
    return Boolean(result?.ok && !result.error);
  } catch {
    return false;
  }
}

const ERROR_ID = "register-error";

// A form error is shown inline, next to the fields, besides the toast: the
// toast alone is not announced as the form's error. `field` names the input
// the error is about, when there is one.
interface FormError {
  message: string;
  field?: "password" | "confirmPassword";
}

export function RegisterForm({
  githubEnabled,
  githubBadge,
  credentialsBadge,
  mode = "register",
}: RegisterFormProps) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [signupClosed, setSignupClosed] = useState(false);
  // First-account mode only: the refusal means an account now exists (another
  // tab, or another visitor, created it after this form loaded).
  const [accountExists, setAccountExists] = useState(false);
  const [formError, setFormError] = useState<FormError | null>(null);
  const callbackUrl = "/dashboard";
  const header = HEADER_COPY[mode];

  async function handleRegister(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setLoading(true);
    setSignupClosed(false);
    setAccountExists(false);
    setFormError(null);

    const formData = new FormData(e.currentTarget);
    const password = formData.get("password") as string;
    const confirmPassword = formData.get("confirmPassword") as string;

    // The same rule the server applies: a refused password is never sent.
    const policyError = passwordPolicyError(password);
    if (policyError) {
      setFormError({ message: policyError, field: "password" });
      toast.error(policyError);
      setLoading(false);
      return;
    }

    if (password !== confirmPassword) {
      setFormError({ message: "Passwords do not match", field: "confirmPassword" });
      toast.error("Passwords do not match");
      setLoading(false);
      return;
    }

    try {
      const res = await fetch("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: formData.get("name"),
          email: formData.get("email"),
          password,
        }),
      });

      if (!res.ok) {
        const data = await res.json();
        const closed = res.status === 403 && data.error === "SIGNUP_CLOSED";
        if (closed) {
          // Explain the refusal instead of showing the raw error code.
          setSignupClosed(true);
        } else if (res.status === 403 && data.error === "ORIGIN_MISMATCH") {
          setFormError({ message: ORIGIN_MISMATCH_MESSAGE });
        } else {
          const message = data.error || "Registration failed";
          setFormError({ message });
          toast.error(message);
        }
        if (
          mode === "first-account" &&
          (closed || data.error === "Email already registered")
        ) {
          setAccountExists(true);
        }
        setLoading(false);
        return;
      }

      // The new account is already verified (there is no email step), so
      // sign it in with the credentials just typed instead of asking again.
      if (await signInNewAccount(formData.get("email"), password)) {
        router.push(callbackUrl);
        return;
      }

      // The account exists but the sign-in did not go through: send the user
      // to the sign-in form, as before auto sign-in.
      toast.success("Account created. Please sign in.");
      if (mode === "first-account") {
        // Already on /auth/login: re-render it so the sign-in form replaces
        // this one now that the instance has an account.
        router.refresh();
      } else {
        router.push("/auth/login");
      }
    } catch {
      setFormError({ message: "Something went wrong" });
      toast.error("Something went wrong");
      setLoading(false);
    }
  }

  return (
    <Card>
      <CardHeader className="text-center">
        <CardTitle asChild className="text-2xl">
          <h1>{header.title}</h1>
        </CardTitle>
        <CardDescription>{header.description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {githubEnabled && (
          <>
            <Button
              variant="outline"
              className="w-full"
              onClick={() => signIn("github", { callbackUrl })}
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

        <form onSubmit={handleRegister} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="name">Name</Label>
            <Input
              id="name"
              name="name"
              autoComplete="name"
              placeholder="Your name"
              required
            />
          </div>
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
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="password">Password</Label>
            <Input
              id="password"
              name="password"
              type="password"
              autoComplete="new-password"
              minLength={8}
              required
              aria-invalid={formError?.field === "password" ? true : undefined}
              aria-describedby={formError?.field === "password" ? ERROR_ID : undefined}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="confirmPassword">Confirm Password</Label>
            <Input
              id="confirmPassword"
              name="confirmPassword"
              type="password"
              autoComplete="new-password"
              minLength={8}
              required
              aria-invalid={formError?.field === "confirmPassword" ? true : undefined}
              aria-describedby={formError?.field === "confirmPassword" ? ERROR_ID : undefined}
            />
          </div>
          {formError && (
            <div
              id={ERROR_ID}
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-red-700 dark:text-destructive"
            >
              {formError.message}
            </div>
          )}
          {signupClosed && (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-red-700 dark:text-destructive"
            >
              {SIGNUP_CLOSED_MESSAGE}
            </div>
          )}
          <Button type="submit" className="w-full" disabled={loading}>
            {loading ? "Creating account..." : "Create account"}
          </Button>
        </form>

        {/* In first-account mode this form IS the sign-in page: re-rendering
            it shows the sign-in form once an account exists. */}
        {accountExists && (
          <p className="text-center text-sm text-muted-foreground">
            An account already exists on this instance.{" "}
            <button
              type="button"
              className="underline"
              onClick={() => router.refresh()}
            >
              Sign in
            </button>
          </p>
        )}
        {mode === "register" && (
          <p className="text-center text-sm text-muted-foreground">
            Already have an account?{" "}
            <Link href="/auth/login" className="underline">
              Sign in
            </Link>
          </p>
        )}
      </CardContent>
    </Card>
  );
}
