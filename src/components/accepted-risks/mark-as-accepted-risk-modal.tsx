"use client";

import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FormAlert } from "@/components/ui/form-alert";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const ALL_DOMAINS = [
  "SECURITY", "ARCHITECTURE", "PERFORMANCE", "TESTING", "BUSINESS_RULES",
  "DEPENDENCIES", "DEVOPS", "CODE_QUALITY", "API_DOCUMENTATION", "ACCESSIBILITY",
  "ERROR_HANDLING", "DATA_MANAGEMENT", "SCALABILITY", "INTEGRATIONS", "LOGGING",
  "SYSTEM_GUIDE",
];

interface ExistingRisk {
  id: string;
  arId: string;
  title: string;
}

interface MarkAsAcceptedRiskModalProps {
  projectId: string;
  findingId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: () => void;
}

export function MarkAsAcceptedRiskModal({
  projectId,
  findingId,
  open,
  onOpenChange,
  onSuccess,
}: MarkAsAcceptedRiskModalProps) {
  const [existingRisks, setExistingRisks] = useState<ExistingRisk[]>([]);
  const [selectedRiskId, setSelectedRiskId] = useState<string>("");
  const [mode, setMode] = useState<"existing" | "new">("existing");

  // New AR inline fields
  const [newTitle, setNewTitle] = useState("");
  const [newDomains, setNewDomains] = useState<string[]>([]);

  const [saving, setSaving] = useState(false);
  // One error at a time. `field` names the control the message is about.
  const [error, setError] = useState<{
    message: string;
    field: "risk" | "title" | "domains" | null;
  } | null>(null);

  const fieldId = useId();
  const errorId = `${fieldId}-error`;
  const riskError = error?.field === "risk";
  const titleError = error?.field === "title";
  const domainsError = error?.field === "domains";

  function fail(message: string, field: "risk" | "title" | "domains" | null = null) {
    setError({ message, field });
    toast.error(message);
  }

  // Reset the form on every open (and when the project changes while open).
  // React adjusts the state during render here, so the effect below needs no
  // synchronous reset.
  const formKey = open ? projectId : null;
  const [shownFormKey, setShownFormKey] = useState(formKey);
  if (shownFormKey !== formKey) {
    setShownFormKey(formKey);
    if (formKey !== null) {
      setError(null);
      setSelectedRiskId("");
      setNewTitle("");
      setNewDomains([]);
      setMode("existing");
    }
  }

  useEffect(() => {
    if (!open) return;
    fetch(`/api/projects/${projectId}/accepted-risks`)
      .then((r) => r.json())
      .then((d) => {
        setExistingRisks(d.data ?? []);
        if ((d.data ?? []).length === 0) {
          // An empty list switches to Create new. The select goes away, so an
          // error about it goes too; an error about a new-mode field stays.
          setError((current) => (current?.field === "risk" ? null : current));
          setMode("new");
        }
      });
  }, [open, projectId]);

  // The error names a field of the current mode. The other mode does not
  // show that field, so the error goes with it.
  function switchMode(next: "existing" | "new") {
    if (next !== mode) setError(null);
    setMode(next);
  }

  function toggleDomain(d: string) {
    setNewDomains((prev) =>
      prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d]
    );
  }

  async function handleSubmit() {
    setError(null);
    setSaving(true);
    try {
      let acceptedRiskId: string;

      if (mode === "new") {
        if (!newTitle.trim()) {
          fail("Title is required", "title");
          return;
        }
        if (newDomains.length === 0) {
          fail("Select at least one domain", "domains");
          return;
        }
        const createRes = await fetch(
          `/api/projects/${projectId}/accepted-risks`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title: newTitle.trim(), domains: newDomains }),
          }
        );
        if (!createRes.ok) {
          fail("Failed to create accepted risk");
          return;
        }
        const created = await createRes.json();
        acceptedRiskId = created.id;
      } else {
        if (!selectedRiskId) {
          fail("Select an accepted risk", "risk");
          return;
        }
        acceptedRiskId = selectedRiskId;
      }

      const patchRes = await fetch(`/api/findings/${findingId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "ACCEPTED_RISK", acceptedRiskId }),
      });
      if (!patchRes.ok) {
        fail("Failed to update finding");
        return;
      }

      toast.success("Finding linked to accepted risk");
      onOpenChange(false);
      onSuccess();
    } catch {
      fail("Something went wrong");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Mark as Accepted Risk</DialogTitle>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="flex gap-2">
            <Button
              variant={mode === "existing" ? "default" : "outline"}
              size="sm"
              aria-pressed={mode === "existing"}
              onClick={() => switchMode("existing")}
              disabled={existingRisks.length === 0}
            >
              Use existing
            </Button>
            <Button
              variant={mode === "new" ? "default" : "outline"}
              size="sm"
              aria-pressed={mode === "new"}
              onClick={() => switchMode("new")}
            >
              Create new
            </Button>
          </div>

          {mode === "existing" && (
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-risk`}>Accepted Risk</Label>
              <Select
                value={selectedRiskId}
                onValueChange={(value) => {
                  setSelectedRiskId(value);
                  if (riskError) setError(null);
                }}
              >
                <SelectTrigger
                  id={`${fieldId}-risk`}
                  aria-invalid={riskError ? true : undefined}
                  aria-describedby={riskError ? errorId : undefined}
                >
                  <SelectValue placeholder="Select an accepted risk..." />
                </SelectTrigger>
                <SelectContent>
                  {existingRisks.map((r) => (
                    <SelectItem key={r.id} value={r.id}>
                      {r.arId} — {r.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {mode === "new" && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor={`${fieldId}-title`}>Title *</Label>
                <Input
                  id={`${fieldId}-title`}
                  value={newTitle}
                  onChange={(e) => {
                    setNewTitle(e.target.value);
                    if (titleError) setError(null);
                  }}
                  placeholder="Brief description of the accepted risk"
                  aria-invalid={titleError ? true : undefined}
                  aria-describedby={titleError ? errorId : undefined}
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
                      aria-pressed={newDomains.includes(d)}
                      onClick={() => {
                        toggleDomain(d);
                        if (domainsError) setError(null);
                      }}
                      className={`rounded px-2 py-1 text-xs font-medium transition-colors ${
                        newDomains.includes(d)
                          ? "bg-primary text-primary-foreground"
                          : "bg-muted text-muted-foreground hover:bg-muted/80"
                      }`}
                    >
                      {d.replace(/_/g, " ")}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        <FormAlert id={errorId}>{error?.message ?? null}</FormAlert>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} disabled={saving}>
            {saving ? "Saving..." : "Confirm"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
