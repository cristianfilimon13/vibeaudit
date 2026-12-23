# Checklist catalog

The global catalog of checks that a project's checklist is compiled from.
One YAML file per domain, e.g. `security.yaml`. `npm run db:seed`
loads every `*.yaml` here into `check_catalog_entries`, keyed by
`(catalogId, catalogVersion)`. The runtime reads the DB, never these files.

## File shape

```yaml
catalogVersion: 1
domain: SECURITY          # an AuditDomain value
entries:
  - catalogId: SEC-AUTHZ-001      # stable across versions; UPPER-CASE-SEGMENTS
    intent: …
    criterion: …                  # the general requirement, never a project value
    severity: HIGH                # CRITICAL | HIGH | MEDIUM | LOW | INFO
    standardRefs: [CWE-862]       # at least one external standard
    bindingSpec:
      binds:
        - name: apiRoutes
          kind: glob              # glob | symbol
          hints: { nextjs: "app/**/route.ts", fastify: "…", python: "…" }
      languages: [ts, py]
    fallbackQuestion: …           # the narrow question when the check drops to JUDGED
    allowedLiterals: []           # literals a compiled pattern may contain
    active: true                  # optional, default true
```

The schema is `catalogFileSchema` in `src/lib/checklist/catalog/schema.ts`.
Unknown keys fail the file.

## The version rule

- **The version belongs to the whole catalog, not to an entry.** Every file here
  carries the same `catalogVersion`. The seed refuses a mix.
- **No entry changes under the same version.** Not the wording, not the
  severity, not a hint, not `active`. The seed compares each file entry with the
  row already in the DB and throws `CatalogImmutableError` on any difference.
- **To change the catalog:** edit the entries, then bump `catalogVersion` in
  **every** file. The seed inserts the new version next to the old one. Old rows
  stay: an approved checklist and its runs cite the version they were compiled
  from.
- **To retire an entry:** under the new version, set `active: false` or leave
  it out. Removing an entry without a version bump is a change too: don't.
- A new catalog version changes no project by itself. A project moves to it
  only through a recompile the user approves.
