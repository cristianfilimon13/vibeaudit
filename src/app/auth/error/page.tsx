import type { Metadata } from "next";
import Link from "next/link";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { auth } from "@/lib/auth";

export const metadata: Metadata = { title: "Sign-in error" };

const errorCopy: Record<
  string,
  { title: string; description: string; detail?: string }
> = {
  no_email: {
    title: "GitHub did not share an email address",
    description:
      "Add a primary email address on GitHub, then try again. VibeAudit needs it to keep your account connected to the right sign-in method.",
  },
  signup_closed: {
    title: "Registration is closed on this instance",
    description:
      "This GitHub account is not linked to an account here, and the instance does not accept new accounts. Sign in the way you did before, or ask the admin for an account.",
  },
  // Reached only from a GitHub sign-in started while signed in (a "Reconnect
  // GitHub"), so the likely cause is the browser's GitHub session. The
  // identity change comes second: it needs another usable sign-in method, and
  // the App projects the new identity can't see stop auditing.
  github_identity_mismatch: {
    title: "GitHub signed you in as a different account",
    description:
      "Your VibeAudit account is connected to another GitHub account. GitHub signs you in as the account this browser uses on github.com. Sign out of GitHub, or switch to the account you connected, then reconnect GitHub.",
    detail:
      "To use this GitHub account instead, disconnect the current one in Settings → Connected accounts, then connect this one. You can disconnect it only while another sign-in method, like a password, works. GitHub App projects the new account can't see stop auditing.",
  },
  // A GitHub connect started from a session that was closed before the link
  // (a password change, for example). The session is gone, so the way back is
  // the sign-in form.
  session_revoked: {
    title: "Your session ended before GitHub was connected",
    description:
      "This browser's session was closed, for example by a password change, so GitHub was not connected to your account. Sign in again, then connect GitHub in Settings → Connected accounts.",
  },
};

const fallbackCopy = {
  title: "Sign-in could not finish",
  description:
    "The sign-in attempt could not be completed. Try again from the login page.",
};

export default async function AuthErrorPage({
  searchParams,
}: {
  searchParams: Promise<{ reason?: string }>;
}) {
  const { reason } = await searchParams;
  const copy: { title: string; description: string; detail?: string } = reason
    ? (errorCopy[reason] ?? fallbackCopy)
    : fallbackCopy;
  // The identity mismatch happens to a signed-in user: Settings is the way
  // back. Every other reason keeps the sign-in link.
  const signedIn =
    reason === "github_identity_mismatch" && Boolean((await auth())?.user);

  return (
    <Card>
      <CardHeader>
        <CardTitle asChild>
          <h1>{copy.title}</h1>
        </CardTitle>
        <CardDescription>{copy.description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {copy.detail && (
          <p className="text-sm text-muted-foreground">{copy.detail}</p>
        )}
        {signedIn ? (
          <Link href="/settings" className="text-sm font-medium underline">
            Back to Settings
          </Link>
        ) : (
          <Link href="/auth/login" className="text-sm font-medium underline">
            Return to sign in
          </Link>
        )}
      </CardContent>
    </Card>
  );
}
