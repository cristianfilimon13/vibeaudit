"use client";

import { useEffect, useId, useState } from "react";
import { Eye, EyeOff, Loader2, PlugZap, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FormAlert } from "@/components/ui/form-alert";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  parseRetryAfterSeconds,
  tooManyAttemptsMessage,
  useRetryAfter,
} from "@/hooks/use-retry-after";

interface AnthropicKeyStatus {
  configured: boolean;
  masked: string | null;
  status: "missing" | "valid" | "invalid";
  lastVerifiedAt?: string | null;
  error?: string;
}

export function AnthropicKeyCard() {
  const [status, setStatus] = useState<AnthropicKeyStatus | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const { secondsLeft, coolingDown, start: startCooldown } = useRetryAfter();
  const statusErrorId = `${useId()}-status-error`;

  // The state updates sit in promise callbacks, not after an `await`: the
  // react-hooks lint counts a setState after an `await` in an effect as
  // synchronous. `loading` starts true, so the effect does not set it.
  useEffect(() => {
    let alive = true;
    fetch("/api/user/anthropic-key")
      .then(async (res) => (res.ok ? ((await res.json()) as AnthropicKeyStatus) : null))
      .then((next) => {
        if (alive && next) setStatus(next);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  async function saveKey(event: React.FormEvent) {
    event.preventDefault();
    if (!apiKey.trim()) return;
    setSaving(true);
    try {
      const res = await fetch("/api/user/anthropic-key", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ apiKey: apiKey.trim() }),
      });
      if (res.status === 429) {
        const seconds = parseRetryAfterSeconds(res);
        startCooldown(seconds);
        toast.error(tooManyAttemptsMessage(seconds));
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || "Key could not be saved");
        return;
      }
      setStatus(data);
      setApiKey("");
      toast.success("Anthropic key connected");
    } finally {
      setSaving(false);
    }
  }

  async function testConnection() {
    setTesting(true);
    try {
      const res = await fetch("/api/user/anthropic-key", { method: "POST" });
      if (res.status === 429) {
        const seconds = parseRetryAfterSeconds(res);
        startCooldown(seconds);
        toast.error(tooManyAttemptsMessage(seconds));
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        setStatus((current) =>
          current ? { ...current, status: "invalid", error: data.error } : current
        );
        toast.error(data.error || "Connection test failed");
        return;
      }
      setStatus(data);
      toast.success("Anthropic connection verified");
    } finally {
      setTesting(false);
    }
  }

  async function removeKey() {
    setRemoving(true);
    try {
      const res = await fetch("/api/user/anthropic-key", { method: "DELETE" });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || "Key could not be removed");
        return;
      }
      setStatus(data);
      toast.success("Anthropic key removed");
    } finally {
      setRemoving(false);
    }
  }

  const badgeLabel = loading
    ? "Checking"
    : status?.status === "valid"
      ? "Valid"
      : status?.status === "invalid"
        ? "Invalid"
        : "Not set";

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <div>
            <CardTitle>Anthropic API key</CardTitle>
            <CardDescription>
              Use your own key on BYOK projects. Other projects use the instance key (ANTHROPIC_API_KEY).
            </CardDescription>
          </div>
          <Badge variant={status?.status === "valid" ? "default" : "outline"}>
            {badgeLabel}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {status?.masked && (
          <div className="rounded-[8px] border bg-muted/30 p-3 font-mono text-sm">
            {status.masked}
          </div>
        )}
        <FormAlert id={statusErrorId}>{status?.error ?? null}</FormAlert>
        <form onSubmit={saveKey} className="space-y-3">
          <div className="space-y-2">
            <Label htmlFor="anthropicApiKey">API key</Label>
            <div className="flex gap-2">
              <Input
                id="anthropicApiKey"
                type={showKey ? "text" : "password"}
                autoComplete="off"
                value={apiKey}
                placeholder="sk-ant-..."
                onChange={(event) => setApiKey(event.target.value)}
                aria-invalid={status?.error ? true : undefined}
                aria-describedby={status?.error ? statusErrorId : undefined}
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                onClick={() => setShowKey((value) => !value)}
                aria-label={showKey ? "Hide API key" : "Show API key"}
              >
                {showKey ? (
                  <EyeOff className="h-4 w-4" />
                ) : (
                  <Eye className="h-4 w-4" />
                )}
              </Button>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              disabled={saving || coolingDown || !apiKey.trim()}
            >
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {coolingDown ? `Try again in ${secondsLeft}s` : "Save key"}
            </Button>
            {status?.configured && (
              <Button
                type="button"
                variant="outline"
                onClick={testConnection}
                disabled={testing || coolingDown}
              >
                {testing ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <PlugZap className="mr-2 h-4 w-4" />
                )}
                Test connection
              </Button>
            )}
            {status?.configured && (
              <Button
                type="button"
                variant="outline"
                onClick={removeKey}
                disabled={removing}
              >
                {removing ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <Trash2 className="mr-2 h-4 w-4" />
                )}
                Remove
              </Button>
            )}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
