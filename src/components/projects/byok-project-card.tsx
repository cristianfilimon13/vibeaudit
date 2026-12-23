"use client";

import { useState } from "react";
import { toast } from "sonner";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Toggle } from "@/components/redesign/primitives/toggle";

export function ByokProjectCard({
  projectId,
  initialUseByok,
}: {
  projectId: string;
  initialUseByok: boolean;
}) {
  const [enabled, setEnabled] = useState(initialUseByok);
  const [saving, setSaving] = useState(false);

  async function update(next: boolean) {
    setSaving(true);
    try {
      const res = await fetch(`/api/projects/${projectId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ useByok: next }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || "Could not update BYOK");
        return;
      }
      setEnabled(data.useByok);
      toast.success(data.useByok ? "BYOK enabled" : "Instance key enabled");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>BYOK</CardTitle>
        <CardDescription>
          Use your Anthropic key for this project. Token cost lands in your Anthropic account.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex items-center justify-between gap-4">
        <div>
          <div className="font-medium">
            {enabled ? "Using your Anthropic key" : "Using the instance key"}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            BYOK runs on your own key, so the project cap (which protects the instance key) does not apply.
          </p>
        </div>
        {/* One name for both states: the switch state says on or off. */}
        <Toggle
          checked={enabled}
          onChange={update}
          disabled={saving}
          aria-label="Use your own Anthropic key"
        />
      </CardContent>
    </Card>
  );
}
