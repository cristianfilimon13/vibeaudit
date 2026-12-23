"use client";

import { useId, useState } from "react";
import type React from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { FormAlert } from "@/components/ui/form-alert";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";

const ALL_DOMAINS = [
  "SECURITY",
  "ARCHITECTURE",
  "PERFORMANCE",
  "TESTING",
  "BUSINESS_RULES",
  "DEPENDENCIES",
  "DEVOPS",
  "CODE_QUALITY",
  "API_DOCUMENTATION",
  "ACCESSIBILITY",
  "ERROR_HANDLING",
  "DATA_MANAGEMENT",
  "SCALABILITY",
  "INTEGRATIONS",
  "LOGGING",
  "SYSTEM_GUIDE",
];

export interface AcceptedRisk {
  id: string;
  arId: string;
  title: string;
  description: string | null;
  domains: string[];
  expiresAt: string | null;
  createdAt: string;
}

interface AcceptedRiskFormProps {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  existing?: AcceptedRisk;
  onSaved: (risk: AcceptedRisk) => void;
}

export function AcceptedRiskForm({
  projectId,
  open,
  onOpenChange,
  existing,
  onSaved,
}: AcceptedRiskFormProps) {
  // One form per card can mount (edit) next to the "new" one: the ids are unique.
  const fieldId = useId();
  const [title, setTitle] = useState(existing?.title ?? "");
  const [description, setDescription] = useState(existing?.description ?? "");
  const [domains, setDomains] = useState<string[]>(existing?.domains ?? []);
  const [expiresAt, setExpiresAt] = useState(
    existing?.expiresAt ? existing.expiresAt.split("T")[0] : ""
  );
  const [saving, setSaving] = useState(false);
  // One error at a time. `field` names the input the message is about, if any.
  const [error, setError] = useState<{
    message: string;
    field: "title" | "domains" | null;
  } | null>(null);
  const errorId = `${fieldId}-error`;
  const titleError = error?.field === "title";
  const domainsError = error?.field === "domains";

  function fail(message: string, field: "title" | "domains" | null = null) {
    setError({ message, field });
    toast.error(message);
  }

  function handleOpenChange(next: boolean) {
    if (!next) setError(null);
    onOpenChange(next);
  }

  function toggleDomain(domain: string) {
    if (domainsError) setError(null);
    setDomains((prev) =>
      prev.includes(domain) ? prev.filter((d) => d !== domain) : [...prev, domain]
    );
  }

  async function handleSubmit() {
    setError(null);
    if (!title.trim()) {
      fail("Title is required", "title");
      return;
    }
    if (domains.length === 0) {
      fail("At least one domain is required", "domains");
      return;
    }

    setSaving(true);
    try {
      const url = existing
        ? `/api/projects/${projectId}/accepted-risks/${existing.arId}`
        : `/api/projects/${projectId}/accepted-risks`;
      const method = existing ? "PATCH" : "POST";

      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: title.trim(),
          description: description.trim() || null,
          domains,
          expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
        }),
      });

      if (!res.ok) {
        const data = await res.json();
        fail(data.error || "Failed to save");
        return;
      }

      const saved = await res.json();
      onSaved(saved);
      handleOpenChange(false);
      toast.success(existing ? "Updated" : "Accepted risk created");
    } catch {
      fail("Something went wrong");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {existing ? `Edit ${existing.arId}` : "New Accepted Risk"}
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-title`}>Title *</Label>
            <Input
              id={`${fieldId}-title`}
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                if (titleError) setError(null);
              }}
              placeholder="e.g. Known SQL injection in legacy endpoint"
              aria-invalid={titleError ? true : undefined}
              aria-describedby={titleError ? errorId : undefined}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-description`}>Description</Label>
            <Textarea
              id={`${fieldId}-description`}
              value={description}
              onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setDescription(e.target.value)}
              placeholder="Reason for acceptance, mitigation, tracking issue..."
              className="min-h-[80px]"
            />
          </div>

          <div className="space-y-1.5">
            <Label id={`${fieldId}-domains`}>Domains *</Label>
            <div
              role="group"
              aria-labelledby={`${fieldId}-domains`}
              aria-describedby={domainsError ? errorId : undefined}
              className="flex flex-wrap gap-1.5"
            >
              {ALL_DOMAINS.map((d) => (
                <button
                  key={d}
                  type="button"
                  aria-pressed={domains.includes(d)}
                  onClick={() => toggleDomain(d)}
                  className={`rounded px-2 py-1 text-xs font-medium transition-colors ${
                    domains.includes(d)
                      ? "bg-primary text-primary-foreground"
                      : "bg-muted text-muted-foreground hover:bg-muted/80"
                  }`}
                >
                  {d.replace(/_/g, " ")}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-expires`}>Expires At</Label>
            <Input
              id={`${fieldId}-expires`}
              type="date"
              value={expiresAt}
              onChange={(e) => setExpiresAt(e.target.value)}
            />
          </div>
        </div>

        <FormAlert id={errorId}>{error?.message ?? null}</FormAlert>

        <DialogFooter>
          <Button variant="outline" onClick={() => handleOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} disabled={saving}>
            {saving ? "Saving..." : existing ? "Update" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
