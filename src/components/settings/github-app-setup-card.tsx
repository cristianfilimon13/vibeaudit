"use client";

import { useState } from "react";
import { ExternalLink, GitBranch, Loader2 } from "lucide-react";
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

// GitHub reads the manifest from a top-level form POST, so the browser leaves
// the app here and comes back on /settings/github-app.
function submitManifestForm(action: string, manifest: unknown) {
  const form = document.createElement("form");
  form.method = "post";
  form.action = action;
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "manifest";
  input.value = JSON.stringify(manifest);
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
}

// Shown to the super-admin while the instance has no GitHub App
// (src/app/(dashboard)/settings/page.tsx decides).
export function GithubAppSetupCard() {
  const [org, setOrg] = useState("");
  const [starting, setStarting] = useState(false);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setStarting(true);
    try {
      const res = await fetch("/api/integrations/github/manifest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ org: org.trim() }),
      });
      const data = (await res.json()) as {
        action?: string;
        manifest?: unknown;
        error?: string;
      };
      if (!res.ok || !data.action || !data.manifest) {
        toast.error(data.error || "Could not start the GitHub App setup");
        setStarting(false);
        return;
      }
      // `starting` stays on: the browser is on its way to GitHub.
      submitManifestForm(data.action, data.manifest);
    } catch {
      toast.error("Could not start the GitHub App setup");
      setStarting(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <GitBranch className="h-5 w-5" />
          Create the GitHub App
        </CardTitle>
        <CardDescription>
          This instance has no GitHub App yet, so Install GitHub App below stays
          off. The App gives GitHub sign-in and read-only access to the repos you
          install it on. GitHub creates it from a ready manifest; you copy six
          keys into your env file and restart.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="space-y-2">
            <Label htmlFor="github-app-org">Organization (optional)</Label>
            <Input
              id="github-app-org"
              placeholder="Blank = your personal account"
              value={org}
              onChange={(event) => setOrg(event.target.value)}
              autoComplete="off"
            />
            <p className="text-xs text-muted-foreground">
              The App can be installed only on the account that owns it. To audit an
              organization&apos;s repos, create it on that organization.
            </p>
          </div>
          <Button type="submit" size="sm" disabled={starting}>
            {starting ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <ExternalLink className="mr-2 h-4 w-4" />
            )}
            Create on GitHub
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
