"use client";

import { GitBranch, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

import type { PatFormState } from "./types";

export function PatTokenForm({
  token,
  saving,
  onTokenChange,
  onSave,
}: PatFormState) {
  return (
    <form onSubmit={onSave} className="space-y-3">
      <div className="space-y-2">
        <Label htmlFor="github-pat">Personal access token</Label>
        <Input
          id="github-pat"
          type="password"
          placeholder="ghp_... or github_pat_..."
          value={token}
          onChange={(event) => onTokenChange(event.target.value)}
          autoComplete="off"
          required
        />
        <p className="text-xs text-muted-foreground">
          Token needs <code>repo</code> scope. Stored encrypted at rest.
        </p>
      </div>
      <Button type="submit" size="sm" disabled={saving || !token.trim()}>
        {saving ? (
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        ) : (
          <GitBranch className="mr-2 h-4 w-4" />
        )}
        Save token
      </Button>
    </form>
  );
}
