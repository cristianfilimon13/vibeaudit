export const CLI_ENGINES = ["claude_cli", "codex_cli"] as const;
export type CliEngine = (typeof CLI_ENGINES)[number];

// A null run model predates snapshots and follows today's setting. This marker
// pins the absence of --model even if an admin later saves an override.
export const CODEX_DEFAULT_MODEL = "@default";
export const CLI_MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:/[\]-]{0,99}$/;
export const CLI_MODEL_HINT =
  "Start with a letter or number. Use up to 100 letters, numbers or . _ : / [ ] -";

export function cliModelLabel(model: string): string {
  return model === CODEX_DEFAULT_MODEL ? "Codex default" : model;
}

export function cliFallback(engine: CliEngine, env: {
  CLAUDE_CLI_MODEL?: string;
  CODEX_CLI_MODEL?: string;
}) {
  const configured = engine === "claude_cli" ? env.CLAUDE_CLI_MODEL : env.CODEX_CLI_MODEL;
  if (configured && CLI_MODEL_NAME.test(configured)) {
    return { model: configured, source: "environment" as const };
  }
  return {
    model: engine === "claude_cli" ? "sonnet" : CODEX_DEFAULT_MODEL,
    source: "auto" as const,
  };
}
