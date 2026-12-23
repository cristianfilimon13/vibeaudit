"use client";

import Link from "next/link";
import { Copy, ExternalLink } from "lucide-react";
import { toast } from "sonner";

import { BreadcrumbCrumb } from "@/components/redesign";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type {
  ManifestFlowFailure,
  ManifestFlowOutcome,
} from "@/lib/github/app-manifest";

export type GithubAppResultOutcome =
  | ManifestFlowOutcome
  | { ok: false; reason: "FORBIDDEN" };

// Where an App created by a failed setup lives, so the admin can delete it.
const GITHUB_APPS_PATH = "GitHub → Settings → Developer settings → GitHub Apps";

const failureCopy: Record<
  ManifestFlowFailure | "FORBIDDEN",
  { title: string; description: string }
> = {
  STATE_MISMATCH: {
    title: "This setup did not start in this browser",
    description: `The setup must start and finish in the same browser, within one hour. GitHub may have created the App anyway: delete it in ${GITHUB_APPS_PATH}, then start again.`,
  },
  INVALID_CODE: {
    title: "The link from GitHub has no valid code",
    description: "Start again from Settings → Integrations.",
  },
  CODE_REJECTED: {
    title: "GitHub did not accept the code",
    description: `The code works once and expires after one hour. If you already copied the keys, you are done. If not, delete the App in ${GITHUB_APPS_PATH} and start again.`,
  },
  MISSING_WEBHOOK_SECRET: {
    title: "GitHub created the App without a webhook secret",
    description: `The app needs all six keys, so it shows none. Delete the App in ${GITHUB_APPS_PATH} and start again, or finish it by hand with SELF-HOSTING.md → Your own GitHub App.`,
  },
  INVALID_RESPONSE: {
    title: "GitHub sent an answer the app cannot read",
    description: `No keys are shown. Delete the App in ${GITHUB_APPS_PATH} and start again, or create it by hand with SELF-HOSTING.md → Your own GitHub App.`,
  },
  GITHUB_UNAVAILABLE: {
    title: "GitHub did not answer",
    description:
      "Reload this page to try again. The code stays valid for one hour after GitHub created the App.",
  },
  FORBIDDEN: {
    title: "Only the instance admin can create the GitHub App",
    description: "Ask the admin of this instance to set it up.",
  },
};

function BackLink() {
  return (
    <Link
      href="/settings#integrations"
      className="text-sm font-medium underline underline-offset-4"
    >
      Back to Settings → Integrations
    </Link>
  );
}

async function copyToClipboard(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success("Copied");
  } catch {
    toast.error("Copy failed. Select the lines and copy them by hand.");
  }
}

export function GithubAppResult({
  outcome,
}: {
  outcome: GithubAppResultOutcome;
}) {
  return (
    <div className="space-y-5">
      <div className="flex items-center gap-2 border-b border-border pb-5">
        <Link href="/dashboard">
          <BreadcrumbCrumb>Dashboard</BreadcrumbCrumb>
        </Link>
        <span className="text-muted-foreground/50">/</span>
        <Link href="/settings#integrations">
          <BreadcrumbCrumb>My account</BreadcrumbCrumb>
        </Link>
        <span className="text-muted-foreground/50">/</span>
        <BreadcrumbCrumb variant="active">GitHub App</BreadcrumbCrumb>
      </div>

      {outcome.ok ? (
        <Card>
          <CardHeader>
            <CardTitle>GitHub App created</CardTitle>
            <CardDescription>
              GitHub created <span className="font-medium">{outcome.app.name}</span>.
              Copy the six keys now: this page shows them once.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="relative">
              <pre
                data-testid="github-app-env-block"
                className="overflow-x-auto rounded-lg border border-border bg-ink-50/60 p-4 pr-24 font-mono text-[12px] leading-5 dark:bg-ink-1000/40"
              >
                {outcome.envBlock}
              </pre>
              <Button
                size="sm"
                variant="outline"
                className="absolute right-2 top-2"
                onClick={() => void copyToClipboard(outcome.envBlock)}
              >
                <Copy className="h-4 w-4" />
                Copy
              </Button>
            </div>

            <ol className="list-decimal space-y-1.5 pl-5 text-sm leading-6">
              <li>
                Paste the lines into <code className="font-mono">.env.production</code>{" "}
                (<code className="font-mono">.env</code> when you run{" "}
                <code className="font-mono">npm run dev</code>).
              </li>
              <li>
                Restart:{" "}
                <code className="font-mono">
                  docker compose -f docker-compose.prod.yml up -d
                </code>{" "}
                (in dev, restart <code className="font-mono">npm run dev</code>).
              </li>
              <li>
                Open Settings → Integrations and click{" "}
                <span className="font-medium">Install GitHub App</span>.
              </li>
            </ol>

            <p className="text-sm leading-6 text-muted-foreground">
              A reload does not show the keys again: GitHub&apos;s code works once. If
              you lose them, delete the App on GitHub and start again, or, on the
              App&apos;s settings page, generate a new client secret and private key
              and set a new webhook secret.
            </p>

            <div className="flex flex-wrap items-center gap-4">
              <a
                href={outcome.app.htmlUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-sm font-medium underline underline-offset-4"
              >
                View the App on GitHub
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
              <BackLink />
            </div>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>{failureCopy[outcome.reason].title}</CardTitle>
            <CardDescription>{failureCopy[outcome.reason].description}</CardDescription>
          </CardHeader>
          <CardContent>
            <BackLink />
          </CardContent>
        </Card>
      )}
    </div>
  );
}
