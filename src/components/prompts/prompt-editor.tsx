"use client";

import { useState, useEffect, useCallback } from "react";
import type React from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

interface PromptEditorProps {
  projectId: string;
  auditPromptId: string;
  initialUserContent: string | null;
  onSaved?: (userContent: string | null) => void;
}

export function PromptEditor({
  projectId,
  auditPromptId,
  initialUserContent,
  onSaved,
}: PromptEditorProps) {
  const [value, setValue] = useState(initialUserContent ?? "");
  const [saving, setSaving] = useState(false);
  const isDirty = value !== (initialUserContent ?? "");

  // Warn before navigate away if unsaved
  useEffect(() => {
    if (!isDirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [isDirty]);

  const save = useCallback(async () => {
    setSaving(true);
    try {
      const res = await fetch(
        `/api/projects/${projectId}/prompt-configs/${auditPromptId}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userContent: value.trim() || null }),
        }
      );
      if (!res.ok) {
        const data = await res.json();
        toast.error(data.error || "Failed to save");
        return;
      }
      const { userContent: saved }: { userContent: string | null } = await res.json();
      // Reflect normalization by the server without overwriting a newer draft.
      setValue((draft) => draft === value ? saved ?? "" : draft);
      onSaved?.(saved);
      toast.success(saved === null ? "Prompt reset to AI-generated" : "Prompt saved");
    } catch {
      toast.error("Something went wrong");
    } finally {
      setSaving(false);
    }
  }, [projectId, auditPromptId, value, onSaved]);

  const reset = useCallback(async () => {
    setSaving(true);
    try {
      const res = await fetch(
        `/api/projects/${projectId}/prompt-configs/${auditPromptId}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userContent: null }),
        }
      );
      if (!res.ok) {
        toast.error("Failed to reset");
        return;
      }
      setValue("");
      onSaved?.(null);
      toast.success("Prompt reset to AI-generated");
    } catch {
      toast.error("Something went wrong");
    } finally {
      setSaving(false);
    }
  }, [projectId, auditPromptId, onSaved]);

  return (
    <div className="space-y-3">
      <Textarea
        aria-label="Custom prompt"
        value={value}
        onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setValue(e.target.value)}
        placeholder="Leave empty to use AI-generated prompt..."
        className="min-h-[300px] font-mono text-sm"
      />
      <div className="flex gap-2">
        <Button onClick={save} disabled={saving || !isDirty} size="sm">
          {saving ? "Saving..." : "Save"}
        </Button>
        {(initialUserContent || value) && (
          <Button
            variant="outline"
            onClick={reset}
            disabled={saving}
            size="sm"
          >
            Reset to AI
          </Button>
        )}
      </div>
    </div>
  );
}
