"use client";

import { useState } from "react";
import { Pencil, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { AcceptedRiskForm, type AcceptedRisk } from "./accepted-risk-form";
import { cn } from "@/lib/utils";

interface AcceptedRiskCardProps {
  projectId: string;
  risk: AcceptedRisk;
  onUpdated: (risk: AcceptedRisk) => void;
  onDeleted: (arId: string) => void;
}

function getExpiryStatus(expiresAt: string | null): "expired" | "soon" | null {
  if (!expiresAt) return null;
  const now = Date.now();
  const expiry = new Date(expiresAt).getTime();
  if (expiry < now) return "expired";
  if (expiry - now < 30 * 24 * 60 * 60 * 1000) return "soon";
  return null;
}

// The state is named in words: colour alone does not reach a screen reader.
function expiryLabel(status: "expired" | "soon" | null): string {
  if (status === "expired") return "Expired";
  if (status === "soon") return "Expires soon";
  return "Expires";
}

export function AcceptedRiskCard({
  projectId,
  risk,
  onUpdated,
  onDeleted,
}: AcceptedRiskCardProps) {
  const [editOpen, setEditOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const expiryStatus = getExpiryStatus(risk.expiresAt);

  async function handleDelete() {
    setDeleting(true);
    try {
      const res = await fetch(
        `/api/projects/${projectId}/accepted-risks/${risk.arId}`,
        { method: "DELETE" }
      );
      if (!res.ok) {
        toast.error("Failed to delete");
        return;
      }
      onDeleted(risk.arId);
      toast.success(`${risk.arId} deleted`);
    } catch {
      toast.error("Something went wrong");
    } finally {
      setDeleting(false);
      setDeleteOpen(false);
    }
  }

  return (
    <>
      <Card>
        <CardHeader className="pb-2">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2">
              <Badge variant="outline" className="font-mono text-xs">
                {risk.arId}
              </Badge>
              <span className="font-medium">{risk.title}</span>
            </div>
            <div className="flex gap-1 shrink-0">
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                onClick={() => setEditOpen(true)}
                aria-label={`Edit ${risk.arId}`}
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-destructive hover:text-destructive"
                onClick={() => setDeleteOpen(true)}
                aria-label={`Delete ${risk.arId}`}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="pt-0 space-y-2">
          {risk.description && (
            <p className="text-sm text-muted-foreground">{risk.description}</p>
          )}
          <div className="flex flex-wrap gap-1">
            {risk.domains.map((d) => (
              <Badge key={d} variant="secondary" className="text-xs">
                {d.replace(/_/g, " ")}
              </Badge>
            ))}
          </div>
          {risk.expiresAt && (
            <p
              className={cn(
                "text-xs",
                expiryStatus === "expired" && "text-red-600 dark:text-red-400 font-medium",
                expiryStatus === "soon" && "text-amber-700 dark:text-amber-400 font-medium",
                !expiryStatus && "text-muted-foreground"
              )}
            >
              {`${expiryLabel(expiryStatus)}: `}
              {new Date(risk.expiresAt).toLocaleDateString()}
              {expiryStatus === "expired" && " — findings will be reopened"}
            </p>
          )}
        </CardContent>
      </Card>

      <AcceptedRiskForm
        projectId={projectId}
        open={editOpen}
        onOpenChange={setEditOpen}
        existing={risk}
        onSaved={onUpdated}
      />

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {risk.arId}?</AlertDialogTitle>
            <AlertDialogDescription>
              This will soft-delete the accepted risk. Findings linked to it
              will remain as-is until the next audit run.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDelete}
              disabled={deleting}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleting ? "Deleting..." : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
