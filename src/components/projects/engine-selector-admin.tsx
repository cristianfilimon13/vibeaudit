"use client";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AUDIT_ENGINE_DISPLAY_LABELS,
  type AuditEngineKey,
} from "@/lib/audit/engine-labels";
import { OPENROUTER_MODELS } from "@/lib/audit/openrouter-models";

export type AuditEngineOption = AuditEngineKey;

// Single source of truth (MIN-8): display labels live in engine-labels.ts so the
// selector and the run-detail header can never drift apart.
export const ENGINE_LABELS = AUDIT_ENGINE_DISPLAY_LABELS;

export const ENGINE_OPTIONS = Object.keys(ENGINE_LABELS) as AuditEngineOption[];

export function EngineSelectorAdmin({
  value,
  model,
  onChange,
  onModelChange,
}: {
  value: AuditEngineOption;
  model?: string;
  onChange: (value: AuditEngineOption) => void;
  onModelChange?: (value: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span className="font-mono text-[11px] uppercase tracking-[0.08em]">Engine</span>
      <Select value={value} onValueChange={(next) => onChange(next as AuditEngineOption)}>
        <SelectTrigger aria-label="Audit engine" size="sm" className="min-w-44 bg-background">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {ENGINE_OPTIONS.map((engine) => (
            <SelectItem key={engine} value={engine}>
              {ENGINE_LABELS[engine]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {value === "openrouter" && onModelChange ? (
        <Select
          value={model ?? OPENROUTER_MODELS[0]?.id}
          onValueChange={onModelChange}
        >
          <SelectTrigger
            aria-label="OpenRouter model"
            size="sm"
            className="min-w-44 bg-background"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {OPENROUTER_MODELS.map((openRouterModel) => (
              <SelectItem key={openRouterModel.id} value={openRouterModel.id}>
                {openRouterModel.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
    </div>
  );
}
