"use client";

import { useState, type FormEvent } from "react";
import { Check, Cpu, Loader2, X } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  CLI_ENGINES, CLI_MODEL_HINT, CLI_MODEL_NAME, cliModelLabel, type CliEngine,
} from "@/lib/audit/cli-model";
import { AUDIT_ENGINES, type AuditEngine } from "@/lib/audit/engine-helpers";
import { AUDIT_ENGINE_DISPLAY_LABELS as labels } from "@/lib/audit/engine-labels";
import type { EngineSettings } from "@/lib/audit/engine-settings";

const sources = { database: "Saved here", environment: "From the env file", auto: "Default" };
type TestResult = { ok: boolean; message: string };

function fields(setup: EngineSettings) {
  const saved = (key: CliEngine) =>
    setup.models[key].source === "database" ? setup.models[key].model : "";
  return {
    engine: setup.source === "database" ? setup.engine : null,
    claude_cli: saved("claude_cli"),
    codex_cli: saved("codex_cli"),
  };
}

export function AuditEngineCard({ setup }: { setup: EngineSettings }) {
  const [current, setCurrent] = useState(setup);
  const [draft, setDraft] = useState(() => fields(setup));
  const [pending, setPending] = useState<"save" | CliEngine | null>(null);
  const [results, setResults] = useState<Partial<Record<CliEngine, TestResult>>>({});
  const saved = fields(current);
  const busy = pending !== null;
  const changed = (key: CliEngine) => draft[key].trim() !== saved[key];
  const dirty = draft.engine !== saved.engine || CLI_ENGINES.some(changed);
  const invalid = (key: CliEngine) => !!draft[key].trim() && !CLI_MODEL_NAME.test(draft[key].trim());
  const unavailable = current.unavailable[draft.engine ?? current.fallback];

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending("save");
    try {
      const res = await fetch("/api/admin/audit-backend", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(draft.engine !== saved.engine && { engine: draft.engine }),
          ...(changed("claude_cli") && { claudeModel: draft.claude_cli.trim() }),
          ...(changed("codex_cli") && { codexModel: draft.codex_cli.trim() }),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error ?? "Could not save the audit settings.");
        return;
      }
      setCurrent(data);
      setDraft(fields(data));
      setResults({});
      toast.success("Audit settings saved");
    } catch {
      toast.error("Could not save the audit settings.");
    } finally {
      setPending(null);
    }
  }

  function edit(key: CliEngine, value: string) {
    setDraft({ ...draft, [key]: value });
    setResults({ ...results, [key]: undefined });
  }

  async function test(engine: CliEngine) {
    setPending(engine);
    const failed = "Could not test the model. Try again.";
    try {
      const res = await fetch("/api/admin/audit-backend/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ engine }),
      });
      const data = await res.json();
      const message = res.ok ? `${data.model} answered.` : data.error ?? failed;
      setResults({ ...results, [engine]: { ok: res.ok, message } });
    } catch {
      setResults({ ...results, [engine]: { ok: false, message: failed } });
    } finally {
      setPending(null);
    }
  }

  return (
    <Card id="audit-engine" aria-labelledby="audit-engine-title" className="min-w-0">
      <CardHeader>
        <CardTitle id="audit-engine-title" className="flex items-center gap-2">
          <Cpu className="size-5" /> Audit engine
        </CardTitle>
        <CardDescription>
          Changes apply to new audits across this instance. Runs in progress keep their model.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={save} className="space-y-5">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <Label htmlFor="default-engine">Default engine</Label>
              <span className="text-xs text-muted-foreground">
                {draft.engine === saved.engine ? sources[current.source] : "Unsaved"}
              </span>
            </div>
            <Select
              value={draft.engine ?? "fallback"}
              onValueChange={value => setDraft({
                ...draft, engine: value === "fallback" ? null : value as AuditEngine,
              })}
              disabled={busy}
            >
              <SelectTrigger id="default-engine" className="w-full min-w-0 data-[size=default]:h-9">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="fallback">Use fallback · {labels[current.fallback]}</SelectItem>
                {AUDIT_ENGINES.map(engine => (
                  <SelectItem value={engine} key={engine}>{labels[engine]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {unavailable && <p role="alert" className="break-words text-sm text-destructive">{unavailable}</p>}
          </div>
          <div className="grid gap-4 border-t pt-4 lg:grid-cols-2 lg:gap-6">
            {CLI_ENGINES.map(key => {
              const setting = current.models[key];
              const result = results[key];
              const testing = pending === key;
              const label = labels[key];
              return (
                <div key={key} className="min-w-0 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <Label htmlFor={key}>{label} model</Label>
                    <span className="text-xs text-muted-foreground">
                      {changed(key) ? "Unsaved" : sources[setting.source]}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="relative min-w-0 flex-1">
                      <Input
                        id={key} value={draft[key]} placeholder={cliModelLabel(setting.fallback)}
                        onChange={event => edit(key, event.target.value)} disabled={busy}
                        autoComplete="off" spellCheck={false} className="h-9 pr-8 font-mono"
                        aria-invalid={invalid(key)} aria-describedby={`${key}-note`}
                      />
                      {draft[key] && (
                        <Button
                          type="button" variant="ghost" size="icon" disabled={busy}
                          aria-label={`Clear ${label} model`} onClick={() => edit(key, "")}
                          className="absolute top-1/2 right-1 size-7 -translate-y-1/2"
                        >
                          <X />
                        </Button>
                      )}
                    </div>
                    <Button
                      type="button" variant="outline" aria-label={`Test ${label}`}
                      onClick={() => test(key)} disabled={busy || changed(key)} className="h-9"
                    >
                      {testing && <Loader2 className="size-4 animate-spin" />}
                      Test
                    </Button>
                  </div>
                  <div id={`${key}-note`} aria-live="polite" className="text-xs wrap-anywhere">
                    {invalid(key) ? (
                      <span className="text-destructive">{CLI_MODEL_HINT}</span>
                    ) : changed(key) ? (
                      <span className="text-muted-foreground">
                        {draft[key].trim() ? "Save before testing this model." :
                          `Save to use ${cliModelLabel(setting.fallback)} again.`}
                      </span>
                    ) : testing ? (
                      <span className="text-muted-foreground">Waiting for {label}…</span>
                    ) : result ? (
                      <span className={result.ok ? "flex items-center gap-1 text-foreground" : "text-destructive"}>
                        {result.ok && <Check className="size-3.5 shrink-0" />}{result.message}
                      </span>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">
              Leave a model blank to use the env file or the CLI default.
            </p>
            <Button
              type="submit" disabled={busy || !dirty || CLI_ENGINES.some(invalid) ||
                (!!draft.engine && !!unavailable)}
            >
              {pending === "save" && <Loader2 className="size-4 animate-spin" />}
              Save changes
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
