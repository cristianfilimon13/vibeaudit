"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, X } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useProjectRoute } from "@/components/routing/project-route-provider";

interface CancelRunButtonProps {
  runId: string;
  disabled?: boolean;
}

export function CancelRunButton({ runId, disabled }: CancelRunButtonProps) {
  const router = useRouter();
  const { projectSlug } = useProjectRoute();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);

  async function handleConfirm() {
    setPending(true);
    try {
      const res = await fetch(`/api/runs/${runId}/cancel`, { method: "POST" });
      if (res.ok) {
        toast.success("Audit canceled.");
        setOpen(false);
        router.push(`/projects/${projectSlug}`);
        return;
      }
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        status?: string;
      };
      if (res.status === 409) {
        toast.error(
          body.error === "run_already_terminal"
            ? `Cannot cancel — run is already ${body.status?.toLowerCase() ?? "terminal"}.`
            : body.error ?? "Could not cancel."
        );
        setOpen(false);
        return;
      }
      toast.error("Could not cancel — please retry.");
    } catch {
      toast.error("Could not cancel — please retry.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" disabled={disabled}>
          <X className="mr-2 h-4 w-4" />
          Cancel
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Cancel this audit?</DialogTitle>
          <DialogDescription>
            Work already done (clone, partial indexing) will be preserved for the next run. Are you sure?
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => setOpen(false)}
            disabled={pending}
          >
            Keep running
          </Button>
          <Button
            variant="destructive"
            onClick={handleConfirm}
            disabled={pending}
          >
            {pending ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Canceling…
              </>
            ) : (
              "Yes, cancel"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
