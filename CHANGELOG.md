# Changelog

## 1.0.1

### Fixed

- Codex CLI uses its own configuration or default when no model is set in VibeAudit. If your account cannot use a model, the error explains why the audit failed and where to change the model.
- Re-auditing a domain on the same CLI keeps the original model selection. Switching engines uses the new engine's own model.
- Domain re-audits use the payment source approved at launch through review and finding comparison. If your Anthropic key becomes unavailable, VibeAudit won't switch to the instance key.

### Added

- Super-admins can choose the default audit engine and test Claude CLI and Codex CLI models in **Settings → Integrations → Audit engine**. Changes apply to the next audit without a restart.
- The run list and report show the CLI model selection. New audits keep that selection when resumed.

## 1.0.0

The [first public release](https://github.com/cristianfilimon13/vibeaudit/releases/tag/v1.0.0) supports self-hosted audits across 16 domains, finding history, re-checks and Markdown exports.
