-- FORWARD-ONLY: the first migration. It creates the whole schema on an empty
--   database, so there is no earlier schema to roll back to.
--
-- ADR-12: this file is the normalized `pg_dump --schema-only` of a database
-- built from the full vibeaudit migration history plus the EPIC-50a schema
-- cuts. It keeps the raw SQL that Prisma does not model: the partial indexes
-- in tests/db/fixtures/partial-indexes.json. Do not regenerate this file. Add
-- new migrations after it.

CREATE TYPE public."AuditDomain" AS ENUM (
    'SECURITY',
    'ARCHITECTURE',
    'PERFORMANCE',
    'TESTING',
    'BUSINESS_RULES',
    'DEPENDENCIES',
    'DEVOPS',
    'CODE_QUALITY',
    'API_DOCUMENTATION',
    'ACCESSIBILITY',
    'ERROR_HANDLING',
    'DATA_MANAGEMENT',
    'SCALABILITY',
    'INTEGRATIONS',
    'LOGGING',
    'SYSTEM_GUIDE'
);

CREATE TYPE public."AuditEngine" AS ENUM (
    'claude_sdk',
    'claude_api',
    'claude_cli',
    'codex_cli',
    'openrouter'
);

CREATE TYPE public."AuditRefinementStatus" AS ENUM (
    'PENDING',
    'RUNNING',
    'COMPLETED',
    'PARTIAL_FAILED',
    'FAILED'
);

CREATE TYPE public."AuditResultMode" AS ENUM (
    'OPEN',
    'COMPILED'
);

CREATE TYPE public."AuditRunFailedPhase" AS ENUM (
    'CLONE',
    'INDEX',
    'PROMPTS',
    'AUDIT',
    'REFINE',
    'RECONCILE',
    'CHECKLIST_COMPILE',
    'CHECKS'
);

CREATE TYPE public."AuditRunStatus" AS ENUM (
    'PREPARING_CLONE',
    'PREPARING_INDEX',
    'PREPARING_PROMPTS',
    'PENDING',
    'RUNNING',
    'PARSING',
    'REFINING',
    'RECONCILING',
    'COMPLETED',
    'FAILED',
    'CANCELED',
    'PREPARING_CHECKLIST',
    'AWAITING_CHECKLIST_APPROVAL'
);

CREATE TYPE public."CheckCannotEvaluateReason" AS ENUM (
    'ZERO_ELEMENTS',
    'FILE_SKIPPED',
    'PARSE_ERROR',
    'TIMEOUT',
    'ENGINE_ERROR',
    'JUDGE_ERROR',
    'JUDGE_UNPARSEABLE',
    'JUDGE_DISAGREEMENT',
    'BUDGET_EXCEEDED'
);

CREATE TYPE public."CheckClass" AS ENUM (
    'COMPILED',
    'PARTIAL',
    'JUDGED'
);

CREATE TYPE public."CheckCompileOutcome" AS ENUM (
    'COMPILED',
    'DOWNGRADED',
    'FAILED'
);

CREATE TYPE public."CheckResultStatus" AS ENUM (
    'PASS',
    'FAIL',
    'NOT_APPLICABLE',
    'CANNOT_EVALUATE',
    'SKIPPED'
);

CREATE TYPE public."ChecklistDeviationKind" AS ENUM (
    'CHECK_REMOVED',
    'SEVERITY_CHANGED',
    'NOT_APPLICABLE',
    'RULE_EDITED',
    'CHECK_ADDED'
);

CREATE TYPE public."ChecklistItemOrigin" AS ENUM (
    'CATALOG',
    'INVARIANT',
    'USER'
);

CREATE TYPE public."ChecklistRunStatus" AS ENUM (
    'RUNNING',
    'COMPLETED',
    'FAILED'
);

CREATE TYPE public."ChecklistVersionStatus" AS ENUM (
    'DRAFT',
    'APPROVED',
    'SUPERSEDED',
    'REJECTED'
);

CREATE TYPE public."FindingLineageStatus" AS ENUM (
    'NEW',
    'CARRIED_OVER',
    'RESOLVED'
);

CREATE TYPE public."FindingQualityStatus" AS ENUM (
    'VERIFIED',
    'REDACTED',
    'WEAK_EVIDENCE',
    'CONTRADICTED',
    'DUPLICATE',
    'HIDDEN_FROM_REPORT'
);

CREATE TYPE public."FindingSeverity" AS ENUM (
    'CRITICAL',
    'HIGH',
    'MEDIUM',
    'LOW',
    'INFO'
);

CREATE TYPE public."FindingSource" AS ENUM (
    'LLM',
    'STATIC_ANALYZER',
    'CHECKLIST'
);

CREATE TYPE public."FindingStatus" AS ENUM (
    'OPEN',
    'RESOLVED',
    'FIXED',
    'ACCEPTED_RISK',
    'FALSE_POSITIVE'
);

CREATE TYPE public."GraphIndexStatus" AS ENUM (
    'PENDING',
    'INDEXING',
    'COMPLETED',
    'FAILED',
    'SKIPPED'
);

CREATE TYPE public."PromptGenerationStatus" AS ENUM (
    'PENDING',
    'GENERATING',
    'COMPLETED',
    'FAILED'
);

CREATE TYPE public."RepoStatus" AS ENUM (
    'PENDING',
    'CLONING',
    'INDEXING',
    'READY',
    'READY_NO_GRAPH',
    'FAILED'
);

CREATE TYPE public."RepoType" AS ENUM (
    'filesystem',
    'github_pat',
    'github_app'
);

CREATE TYPE public."ReviewerVerdict" AS ENUM (
    'VERIFIED',
    'CONTRADICTED',
    'UNCERTAIN'
);

CREATE TYPE public."StaticAnalyzerRunStatus" AS ENUM (
    'COMPLETED',
    'FAILED',
    'SKIPPED'
);

CREATE TYPE public."UserRole" AS ENUM (
    'USER',
    'ADMIN'
);

CREATE TABLE public.accepted_risk_elements (
    id text NOT NULL,
    "acceptedRiskId" text NOT NULL,
    "projectId" text NOT NULL,
    "checkKey" character varying(96) NOT NULL,
    "elementKey" character varying(64) NOT NULL
);

CREATE TABLE public.accepted_risks (
    id text NOT NULL,
    "projectId" text NOT NULL,
    "arId" text NOT NULL,
    title text NOT NULL,
    description text,
    domains text[],
    "expiresAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "deletedAt" timestamp(3) without time zone,
    "createdByUserId" text
);

CREATE TABLE public.accounts (
    id text NOT NULL,
    "userId" text NOT NULL,
    type text NOT NULL,
    provider text NOT NULL,
    "providerAccountId" text NOT NULL,
    refresh_token text,
    access_token text,
    expires_at integer,
    token_type text,
    scope text,
    id_token text,
    session_state text
);

CREATE TABLE public.api_usage (
    id text NOT NULL,
    "userId" text NOT NULL,
    "projectId" text,
    "auditRunId" text,
    "auditResultId" text,
    model text NOT NULL,
    kind text NOT NULL,
    "inputTokens" integer NOT NULL,
    "outputTokens" integer NOT NULL,
    "costUsd" numeric(12,6) NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "cacheReadTokens" integer,
    "cacheCreationTokens" integer,
    metadata jsonb
);

CREATE TABLE public.app_settings (
    key text NOT NULL,
    value jsonb NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public.audit_prompts (
    id text NOT NULL,
    domain public."AuditDomain" NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    name text NOT NULL,
    content text NOT NULL,
    active boolean DEFAULT true NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public.audit_refinement_runs (
    id text NOT NULL,
    "auditRunId" text NOT NULL,
    status public."AuditRefinementStatus" DEFAULT 'PENDING'::public."AuditRefinementStatus" NOT NULL,
    "startedAt" timestamp(3) without time zone,
    "completedAt" timestamp(3) without time zone,
    "rulesVersion" character varying(32) NOT NULL,
    "reviewerModelVersion" character varying(64) NOT NULL,
    "reviewerPromptVersion" character varying(32) NOT NULL,
    "findingsInput" integer DEFAULT 0 NOT NULL,
    "findingsVisible" integer DEFAULT 0 NOT NULL,
    "findingsHidden" integer DEFAULT 0 NOT NULL,
    "findingsRedacted" integer DEFAULT 0 NOT NULL,
    "findingsContradicted" integer DEFAULT 0 NOT NULL,
    "findingsWeakEvidence" integer DEFAULT 0 NOT NULL,
    "findingsAbsenceClaim" integer DEFAULT 0 NOT NULL,
    "findingsDuplicateCrossDomain" integer DEFAULT 0 NOT NULL,
    "reviewerCallsCount" integer DEFAULT 0 NOT NULL,
    "reviewerCallsFailed" integer DEFAULT 0 NOT NULL,
    "reviewerCostUsd" numeric(12,6) DEFAULT 0 NOT NULL,
    "hallucinationRate" numeric(5,4),
    "errorMessage" text,
    summary jsonb,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public.audit_results (
    id text NOT NULL,
    "auditRunId" text NOT NULL,
    "auditPromptId" text NOT NULL,
    grade text,
    score integer,
    "markdownRaw" text NOT NULL,
    "promptVersion" integer NOT NULL,
    "tokensUsed" integer,
    "durationMs" integer,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "comparisonCounts" jsonb,
    "toolCallsJson" jsonb,
    "turnCount" integer,
    "cacheReadInputTokens" integer,
    "cacheCreationInputTokens" integer,
    "exhaustedMaxTurns" boolean,
    "markdownRefined" text,
    "gradeRefined" text,
    "scoreRefined" integer,
    "refinedSeverityCounts" jsonb,
    "refinedAt" timestamp(3) without time zone,
    "cleanupEffort" text,
    summary text,
    "deletedAt" timestamp(3) without time zone,
    "coverageJson" jsonb,
    "checklistSummary" jsonb,
    mode public."AuditResultMode" DEFAULT 'OPEN'::public."AuditResultMode" NOT NULL
);

CREATE TABLE public.audit_runs (
    id text NOT NULL,
    "projectId" text NOT NULL,
    status public."AuditRunStatus" DEFAULT 'PENDING'::public."AuditRunStatus" NOT NULL,
    "triggeredBy" text DEFAULT 'manual'::text NOT NULL,
    "overallGrade" text,
    summary text,
    "errorMessage" text,
    "startedAt" timestamp(3) without time zone,
    "completedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "deletedAt" timestamp(3) without time zone,
    "currentPhase" integer,
    branch text,
    engine public."AuditEngine",
    "keySource" text,
    "retryCount" integer DEFAULT 0 NOT NULL,
    "overallGradeRefined" text,
    "canceledAt" timestamp(3) without time zone,
    "canceledBy" text,
    "failedPhase" public."AuditRunFailedPhase",
    "comparisonSummary" jsonb,
    "previousRunId" text,
    "reconciledAt" timestamp(3) without time zone,
    "estimatedCostUsd" numeric(12,6),
    "estimatedCostLowUsd" numeric(12,6),
    "estimatedCostHighUsd" numeric(12,6),
    "estimatedTokens" integer,
    "estimateBasis" character varying(16),
    "headSha" character varying(40),
    "gradingModel" text,
    "overallCleanupEffort" text,
    slug text NOT NULL,
    "runNumber" integer,
    "lastProgressAt" timestamp(3) without time zone,
    "engineModel" text,
    "compiledDomains" public."AuditDomain"[] DEFAULT ARRAY[]::public."AuditDomain"[]
);

CREATE TABLE public.check_catalog_entries (
    "catalogId" character varying(64) NOT NULL,
    "catalogVersion" integer NOT NULL,
    domain public."AuditDomain" NOT NULL,
    intent text NOT NULL,
    criterion text NOT NULL,
    severity public."FindingSeverity" NOT NULL,
    "standardRefs" text[],
    "bindingSpec" jsonb NOT NULL,
    "fallbackQuestion" text NOT NULL,
    "allowedLiterals" text[],
    active boolean DEFAULT true NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public.check_results (
    id text NOT NULL,
    "checklistRunId" text NOT NULL,
    "itemId" text NOT NULL,
    "auditResultId" text,
    status public."CheckResultStatus" NOT NULL,
    "cannotEvaluateReason" public."CheckCannotEvaluateReason",
    "elementsExamined" integer DEFAULT 0 NOT NULL,
    "elementsExpected" integer,
    "elementsFailed" integer DEFAULT 0 NOT NULL,
    "elementsExempted" integer DEFAULT 0 NOT NULL,
    "coverageFlag" boolean DEFAULT false NOT NULL,
    "carriedFailFromRunId" text,
    evidence jsonb NOT NULL,
    "durationMs" integer
);

CREATE TABLE public.checklist_deviations (
    id text NOT NULL,
    "versionId" text NOT NULL,
    "itemId" text NOT NULL,
    kind public."ChecklistDeviationKind" NOT NULL,
    reason text NOT NULL,
    "fromValue" jsonb,
    "toValue" jsonb,
    "expiresAt" timestamp(3) without time zone,
    "createdByUserId" text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public.checklist_items (
    id text NOT NULL,
    "versionId" text NOT NULL,
    "checkKey" character varying(96) NOT NULL,
    origin public."ChecklistItemOrigin" NOT NULL,
    "catalogId" character varying(64),
    "catalogVersion" integer,
    domain public."AuditDomain" NOT NULL,
    intent text NOT NULL,
    criterion text NOT NULL,
    severity public."FindingSeverity" NOT NULL,
    class public."CheckClass" NOT NULL,
    "standardRefs" text[],
    "sourceCitation" jsonb,
    "ruleYaml" text,
    "inventoryRuleId" character varying(96),
    "violationRuleId" character varying(96),
    question text,
    "elementSource" jsonb NOT NULL,
    "testCases" jsonb,
    "compileOutcome" public."CheckCompileOutcome" NOT NULL,
    "compileAttempts" integer DEFAULT 0 NOT NULL,
    "compileFlags" text[],
    "trialResult" jsonb,
    enabled boolean DEFAULT true NOT NULL,
    "contentHash" character varying(64) NOT NULL,
    "position" integer NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public.checklist_observations (
    id text NOT NULL,
    "checklistRunId" text NOT NULL,
    "itemId" text,
    domain public."AuditDomain" NOT NULL,
    title text NOT NULL,
    description text NOT NULL,
    "filePath" text,
    "lineNumber" integer,
    "codeSnippet" text,
    "severityHint" public."FindingSeverity"
);

CREATE TABLE public.checklist_runs (
    id text NOT NULL,
    "auditRunId" text NOT NULL,
    "versionId" text NOT NULL,
    status public."ChecklistRunStatus" DEFAULT 'RUNNING'::public."ChecklistRunStatus" NOT NULL,
    "engineName" character varying(32) NOT NULL,
    "engineVersion" character varying(32) NOT NULL,
    "engineBinarySha256" character varying(64) NOT NULL,
    "rulesetHash" character varying(64) NOT NULL,
    "catalogVersion" integer NOT NULL,
    "checklistVersion" integer NOT NULL,
    "codeRef" character varying(64) NOT NULL,
    "codeRefKind" character varying(16) NOT NULL,
    "judgeModel" text,
    "judgePromptVersion" character varying(16) NOT NULL,
    "externalDataSnapshot" jsonb,
    "scanManifest" jsonb NOT NULL,
    "suppressionMarkers" jsonb,
    counts jsonb NOT NULL,
    incomplete boolean DEFAULT false NOT NULL,
    "judgeCallsCount" integer DEFAULT 0 NOT NULL,
    "judgeCacheHits" integer DEFAULT 0 NOT NULL,
    "judgeCostUsd" numeric(12,6) DEFAULT 0 NOT NULL,
    "durationMs" integer,
    "errorMessage" text,
    "startedAt" timestamp(3) without time zone,
    "completedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public.checklist_versions (
    id text NOT NULL,
    "projectId" text NOT NULL,
    version integer NOT NULL,
    status public."ChecklistVersionStatus" DEFAULT 'DRAFT'::public."ChecklistVersionStatus" NOT NULL,
    "catalogVersion" integer NOT NULL,
    "baseVersionId" text,
    trigger character varying(32) NOT NULL,
    "triggerScope" text[],
    "codeRef" character varying(64) NOT NULL,
    "codeRefKind" character varying(16) NOT NULL,
    "compileEngine" public."AuditEngine",
    "compileModel" text,
    "compileCostUsd" numeric(12,6) DEFAULT 0 NOT NULL,
    "compileSummary" jsonb,
    "proposedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "approvedAt" timestamp(3) without time zone,
    "approvedByUserId" text,
    "rejectedAt" timestamp(3) without time zone,
    "growthFlaggedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "deletedAt" timestamp(3) without time zone
);

CREATE TABLE public.finding_lineages (
    id text NOT NULL,
    "projectId" text NOT NULL,
    "lineageKey" character varying(64) NOT NULL,
    "canonicalTitle" text NOT NULL,
    "canonicalDomain" public."AuditDomain" NOT NULL,
    "firstSeenRunId" text NOT NULL,
    "firstSeenAt" timestamp(3) without time zone NOT NULL,
    "lastSeenRunId" text NOT NULL,
    "lastSeenAt" timestamp(3) without time zone NOT NULL,
    "occurrenceCount" integer DEFAULT 1 NOT NULL,
    "currentStatus" public."FindingStatus" DEFAULT 'OPEN'::public."FindingStatus" NOT NULL,
    "resolvedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public.findings (
    id text NOT NULL,
    "auditResultId" text NOT NULL,
    severity public."FindingSeverity" NOT NULL,
    status public."FindingStatus" DEFAULT 'OPEN'::public."FindingStatus" NOT NULL,
    category text NOT NULL,
    title text NOT NULL,
    description text NOT NULL,
    "filePath" text,
    "lineNumber" integer,
    "codeSnippet" text,
    suggestion text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "resolvedAt" timestamp(3) without time zone,
    "acceptedRiskId" text,
    "findingRef" text,
    source public."FindingSource" DEFAULT 'LLM'::public."FindingSource" NOT NULL,
    "sourceMetadata" jsonb,
    fingerprint text NOT NULL,
    "analyzerRunId" text,
    "qualityStatus" public."FindingQualityStatus",
    "visibleInReport" boolean DEFAULT true NOT NULL,
    "qualityReasons" jsonb,
    "redactionApplied" boolean DEFAULT false NOT NULL,
    "duplicateGroupKey" character varying(64),
    "duplicateOfId" text,
    "reviewedSeverity" public."FindingSeverity",
    "reviewerVerdict" public."ReviewerVerdict",
    "reviewerReason" text,
    "reviewerCitation" text,
    "firstSeenAt" timestamp(3) without time zone,
    "lineageId" text,
    "lineageStatus" public."FindingLineageStatus",
    "occurrenceCount" integer,
    "deletedAt" timestamp(3) without time zone
);

CREATE TABLE public.github_installations (
    id text NOT NULL,
    "installationId" bigint NOT NULL,
    "accountLogin" character varying(64) NOT NULL,
    "accountType" character varying(16) NOT NULL,
    "accountId" bigint NOT NULL,
    "userId" text NOT NULL,
    repositories jsonb NOT NULL,
    "repositoriesSyncedAt" timestamp(3) without time zone,
    "suspendedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "deletedAt" timestamp(3) without time zone
);

CREATE TABLE public.graph_index_runs (
    id text NOT NULL,
    "projectId" text NOT NULL,
    "auditRunId" text,
    status public."GraphIndexStatus" NOT NULL,
    "triggeredBy" text NOT NULL,
    "indexedSha" character varying(40),
    "prevIndexedSha" character varying(40),
    "durationMs" integer,
    "nodeCount" integer,
    "edgeCount" integer,
    "whyNoteCount" integer,
    "coChangePairsCount" integer,
    "filesIndexedCount" integer,
    "filesSkippedCount" integer,
    "errorMessage" text,
    "queryGraphCallsJson" jsonb,
    summary jsonb,
    "startedAt" timestamp(3) without time zone,
    "completedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public.judged_answers (
    id text NOT NULL,
    "cacheKey" character varying(64) NOT NULL,
    "checkKey" character varying(96) NOT NULL,
    model text NOT NULL,
    "judgePromptVersion" character varying(16) NOT NULL,
    answer jsonb NOT NULL,
    "costUsd" numeric(12,6) DEFAULT 0 NOT NULL,
    "useCount" integer DEFAULT 1 NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastUsedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public.project_ar_counters (
    "projectId" text NOT NULL,
    "nextArSeq" integer DEFAULT 1 NOT NULL,
    "nextRunNumber" integer DEFAULT 1 NOT NULL
);

CREATE TABLE public.project_prompt_configs (
    id text NOT NULL,
    "projectId" text NOT NULL,
    "auditPromptId" text NOT NULL,
    "adaptedContent" text,
    "extraContext" text,
    overrides jsonb,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "userContent" text
);

CREATE TABLE public.projects (
    id text NOT NULL,
    "userId" text NOT NULL,
    name text NOT NULL,
    description text,
    "repoPath" text NOT NULL,
    "repoType" public."RepoType" DEFAULT 'filesystem'::public."RepoType" NOT NULL,
    branch text DEFAULT 'main'::text NOT NULL,
    config jsonb,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "deletedAt" timestamp(3) without time zone,
    "promptGenerationError" text,
    "promptGenerationStatus" public."PromptGenerationStatus",
    "promptsGeneratedAt" timestamp(3) without time zone,
    "repoStatus" public."RepoStatus" DEFAULT 'READY'::public."RepoStatus" NOT NULL,
    "repoCloneError" text,
    "capAlertThreshold" integer DEFAULT 80 NOT NULL,
    "capOverrideExpiresAt" timestamp(3) without time zone,
    "capOverrideUsd" numeric(10,2),
    "monthlyUsdCap" numeric(10,2),
    "useByok" boolean DEFAULT false NOT NULL,
    "graphIndexError" text,
    "graphSkipped" boolean DEFAULT false NOT NULL,
    "lastIndexedAt" timestamp(3) without time zone,
    "lastIndexedSha" character varying(40),
    "autoStartError" character varying(40),
    "autoStartFirstAudit" boolean DEFAULT false NOT NULL,
    "installationId" text,
    "githubRepoId" bigint,
    "disconnectedAt" timestamp(3) without time zone,
    slug text NOT NULL
);

CREATE TABLE public.sessions (
    id text NOT NULL,
    "sessionToken" text NOT NULL,
    "userId" text NOT NULL,
    expires timestamp(3) without time zone NOT NULL
);

CREATE TABLE public.static_analyzer_runs (
    id text NOT NULL,
    "auditRunId" text NOT NULL,
    "analyzerId" text NOT NULL,
    "analyzerVersion" text NOT NULL,
    status public."StaticAnalyzerRunStatus" NOT NULL,
    "durationMs" integer,
    "findingsCreated" integer DEFAULT 0 NOT NULL,
    "errorMessage" text,
    summary jsonb,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public.users (
    id text NOT NULL,
    name text,
    email text NOT NULL,
    "emailVerified" timestamp(3) without time zone,
    image text,
    password character varying(72),
    role public."UserRole" DEFAULT 'USER'::public."UserRole" NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "githubTokenEncrypted" text,
    "isSuperAdmin" boolean DEFAULT false NOT NULL,
    "notificationPrefs" jsonb,
    "anthropicApiKeyEncrypted" text,
    "anthropicApiKeyStatus" character varying(20),
    "anthropicApiKeyLastVerifiedAt" timestamp(3) without time zone
);

CREATE TABLE public.verification_tokens (
    identifier text NOT NULL,
    token text NOT NULL,
    expires timestamp(3) without time zone NOT NULL
);

CREATE TABLE public.webhook_deliveries (
    id text NOT NULL,
    "deliveryId" character varying(64) NOT NULL,
    event character varying(32) NOT NULL,
    "receivedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "processedAt" timestamp(3) without time zone
);

ALTER TABLE ONLY public.accepted_risk_elements
    ADD CONSTRAINT accepted_risk_elements_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.accepted_risks
    ADD CONSTRAINT accepted_risks_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT accounts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.api_usage
    ADD CONSTRAINT api_usage_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.app_settings
    ADD CONSTRAINT app_settings_pkey PRIMARY KEY (key);

ALTER TABLE ONLY public.audit_prompts
    ADD CONSTRAINT audit_prompts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.audit_refinement_runs
    ADD CONSTRAINT audit_refinement_runs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.audit_results
    ADD CONSTRAINT audit_results_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.audit_runs
    ADD CONSTRAINT audit_runs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.check_catalog_entries
    ADD CONSTRAINT check_catalog_entries_pkey PRIMARY KEY ("catalogId", "catalogVersion");

ALTER TABLE ONLY public.check_results
    ADD CONSTRAINT check_results_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.checklist_deviations
    ADD CONSTRAINT checklist_deviations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.checklist_items
    ADD CONSTRAINT checklist_items_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.checklist_observations
    ADD CONSTRAINT checklist_observations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.checklist_runs
    ADD CONSTRAINT checklist_runs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.checklist_versions
    ADD CONSTRAINT checklist_versions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.finding_lineages
    ADD CONSTRAINT finding_lineages_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.findings
    ADD CONSTRAINT findings_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.github_installations
    ADD CONSTRAINT github_installations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.graph_index_runs
    ADD CONSTRAINT graph_index_runs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.judged_answers
    ADD CONSTRAINT judged_answers_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.project_ar_counters
    ADD CONSTRAINT project_ar_counters_pkey PRIMARY KEY ("projectId");

ALTER TABLE ONLY public.project_prompt_configs
    ADD CONSTRAINT project_prompt_configs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.static_analyzer_runs
    ADD CONSTRAINT static_analyzer_runs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.webhook_deliveries
    ADD CONSTRAINT webhook_deliveries_pkey PRIMARY KEY (id);

CREATE INDEX "accepted_risk_elements_acceptedRiskId_idx" ON public.accepted_risk_elements USING btree ("acceptedRiskId");

CREATE UNIQUE INDEX "accepted_risk_elements_projectId_checkKey_elementKey_key" ON public.accepted_risk_elements USING btree ("projectId", "checkKey", "elementKey");

CREATE UNIQUE INDEX "accepted_risks_projectId_arId_key" ON public.accepted_risks USING btree ("projectId", "arId");

CREATE INDEX "accepted_risks_projectId_deletedAt_idx" ON public.accepted_risks USING btree ("projectId", "deletedAt");

CREATE UNIQUE INDEX "accounts_provider_providerAccountId_key" ON public.accounts USING btree (provider, "providerAccountId");

CREATE INDEX "accounts_userId_idx" ON public.accounts USING btree ("userId");

CREATE INDEX "api_usage_auditRunId_idx" ON public.api_usage USING btree ("auditRunId");

CREATE INDEX "api_usage_projectId_createdAt_idx" ON public.api_usage USING btree ("projectId", "createdAt");

CREATE INDEX "api_usage_userId_createdAt_idx" ON public.api_usage USING btree ("userId", "createdAt");

CREATE INDEX audit_prompts_domain_active_idx ON public.audit_prompts USING btree (domain, active);

CREATE UNIQUE INDEX audit_prompts_domain_version_key ON public.audit_prompts USING btree (domain, version);

CREATE UNIQUE INDEX "audit_refinement_runs_auditRunId_key" ON public.audit_refinement_runs USING btree ("auditRunId");

CREATE INDEX "audit_refinement_runs_status_createdAt_idx" ON public.audit_refinement_runs USING btree (status, "createdAt");

CREATE INDEX "audit_results_auditRunId_deletedAt_idx" ON public.audit_results USING btree ("auditRunId", "deletedAt");

CREATE UNIQUE INDEX audit_results_live_run_prompt_key ON public.audit_results USING btree ("auditRunId", "auditPromptId") WHERE ("deletedAt" IS NULL);

CREATE UNIQUE INDEX audit_runs_one_active_per_project ON public.audit_runs USING btree ("projectId") WHERE ((status = ANY (ARRAY['PREPARING_CLONE'::public."AuditRunStatus", 'PREPARING_INDEX'::public."AuditRunStatus", 'PREPARING_PROMPTS'::public."AuditRunStatus", 'PREPARING_CHECKLIST'::public."AuditRunStatus", 'PENDING'::public."AuditRunStatus", 'RUNNING'::public."AuditRunStatus", 'PARSING'::public."AuditRunStatus", 'REFINING'::public."AuditRunStatus", 'RECONCILING'::public."AuditRunStatus", 'AWAITING_CHECKLIST_APPROVAL'::public."AuditRunStatus"])) AND ("deletedAt" IS NULL));

CREATE INDEX "audit_runs_previousRunId_idx" ON public.audit_runs USING btree ("previousRunId");

CREATE INDEX "audit_runs_projectId_deletedAt_idx" ON public.audit_runs USING btree ("projectId", "deletedAt");

CREATE UNIQUE INDEX "audit_runs_projectId_slug_key" ON public.audit_runs USING btree ("projectId", slug);

CREATE INDEX "audit_runs_status_deletedAt_lastProgressAt_idx" ON public.audit_runs USING btree (status, "deletedAt", "lastProgressAt");

CREATE INDEX "audit_runs_status_deletedAt_updatedAt_idx" ON public.audit_runs USING btree (status, "deletedAt", "updatedAt");

CREATE INDEX "check_catalog_entries_catalogVersion_domain_active_idx" ON public.check_catalog_entries USING btree ("catalogVersion", domain, active);

CREATE INDEX "check_results_auditResultId_idx" ON public.check_results USING btree ("auditResultId");

CREATE UNIQUE INDEX "check_results_checklistRunId_itemId_key" ON public.check_results USING btree ("checklistRunId", "itemId");

CREATE INDEX "checklist_deviations_versionId_kind_idx" ON public.checklist_deviations USING btree ("versionId", kind);

CREATE UNIQUE INDEX "checklist_items_versionId_checkKey_key" ON public.checklist_items USING btree ("versionId", "checkKey");

CREATE INDEX "checklist_items_versionId_domain_idx" ON public.checklist_items USING btree ("versionId", domain);

CREATE INDEX "checklist_observations_checklistRunId_domain_idx" ON public.checklist_observations USING btree ("checklistRunId", domain);

CREATE UNIQUE INDEX "checklist_runs_auditRunId_key" ON public.checklist_runs USING btree ("auditRunId");

CREATE INDEX "checklist_runs_versionId_createdAt_idx" ON public.checklist_runs USING btree ("versionId", "createdAt");

CREATE UNIQUE INDEX checklist_versions_one_approved_per_project ON public.checklist_versions USING btree ("projectId") WHERE ((status = 'APPROVED'::public."ChecklistVersionStatus") AND ("deletedAt" IS NULL));

CREATE UNIQUE INDEX checklist_versions_one_draft_per_project ON public.checklist_versions USING btree ("projectId") WHERE ((status = 'DRAFT'::public."ChecklistVersionStatus") AND ("deletedAt" IS NULL));

CREATE INDEX "checklist_versions_projectId_status_deletedAt_idx" ON public.checklist_versions USING btree ("projectId", status, "deletedAt");

CREATE UNIQUE INDEX "checklist_versions_projectId_version_key" ON public.checklist_versions USING btree ("projectId", version);

CREATE INDEX "finding_lineages_projectId_currentStatus_idx" ON public.finding_lineages USING btree ("projectId", "currentStatus");

CREATE UNIQUE INDEX "finding_lineages_projectId_lineageKey_key" ON public.finding_lineages USING btree ("projectId", "lineageKey");

CREATE INDEX "findings_analyzerRunId_idx" ON public.findings USING btree ("analyzerRunId");

CREATE INDEX "findings_auditResultId_deletedAt_idx" ON public.findings USING btree ("auditResultId", "deletedAt");

CREATE INDEX "findings_auditResultId_lineageStatus_idx" ON public.findings USING btree ("auditResultId", "lineageStatus");

CREATE INDEX "findings_auditResultId_severity_idx" ON public.findings USING btree ("auditResultId", severity);

CREATE INDEX "findings_auditResultId_source_idx" ON public.findings USING btree ("auditResultId", source);

CREATE INDEX "findings_auditResultId_status_idx" ON public.findings USING btree ("auditResultId", status);

CREATE INDEX "findings_auditResultId_visibleInReport_idx" ON public.findings USING btree ("auditResultId", "visibleInReport");

CREATE INDEX "findings_duplicateGroupKey_idx" ON public.findings USING btree ("duplicateGroupKey");

CREATE INDEX "findings_lineageId_idx" ON public.findings USING btree ("lineageId");

CREATE UNIQUE INDEX findings_live_fingerprint_key ON public.findings USING btree ("auditResultId", source, fingerprint) WHERE ("deletedAt" IS NULL);

CREATE INDEX "github_installations_accountId_idx" ON public.github_installations USING btree ("accountId");

CREATE UNIQUE INDEX "github_installations_installationId_key" ON public.github_installations USING btree ("installationId");

CREATE INDEX "github_installations_userId_deletedAt_idx" ON public.github_installations USING btree ("userId", "deletedAt");

CREATE INDEX "graph_index_runs_auditRunId_idx" ON public.graph_index_runs USING btree ("auditRunId");

CREATE INDEX "graph_index_runs_projectId_createdAt_idx" ON public.graph_index_runs USING btree ("projectId", "createdAt");

CREATE UNIQUE INDEX "judged_answers_cacheKey_key" ON public.judged_answers USING btree ("cacheKey");

CREATE INDEX "judged_answers_checkKey_idx" ON public.judged_answers USING btree ("checkKey");

CREATE UNIQUE INDEX "project_prompt_configs_projectId_auditPromptId_key" ON public.project_prompt_configs USING btree ("projectId", "auditPromptId");

CREATE INDEX "projects_installationId_idx" ON public.projects USING btree ("installationId");

CREATE INDEX "projects_userId_deletedAt_idx" ON public.projects USING btree ("userId", "deletedAt");

CREATE UNIQUE INDEX "projects_userId_name_key" ON public.projects USING btree ("userId", name);

CREATE INDEX "projects_userId_repoPath_branch_idx" ON public.projects USING btree ("userId", "repoPath", branch);

CREATE UNIQUE INDEX "projects_userId_slug_key" ON public.projects USING btree ("userId", slug);

CREATE UNIQUE INDEX "sessions_sessionToken_key" ON public.sessions USING btree ("sessionToken");

CREATE INDEX "sessions_userId_idx" ON public.sessions USING btree ("userId");

CREATE INDEX "static_analyzer_runs_auditRunId_analyzerId_idx" ON public.static_analyzer_runs USING btree ("auditRunId", "analyzerId");

CREATE UNIQUE INDEX users_email_key ON public.users USING btree (email);

CREATE UNIQUE INDEX verification_tokens_identifier_token_key ON public.verification_tokens USING btree (identifier, token);

CREATE UNIQUE INDEX verification_tokens_token_key ON public.verification_tokens USING btree (token);

CREATE UNIQUE INDEX "webhook_deliveries_deliveryId_key" ON public.webhook_deliveries USING btree ("deliveryId");

CREATE INDEX "webhook_deliveries_receivedAt_idx" ON public.webhook_deliveries USING btree ("receivedAt");

ALTER TABLE ONLY public.accepted_risk_elements
    ADD CONSTRAINT "accepted_risk_elements_acceptedRiskId_fkey" FOREIGN KEY ("acceptedRiskId") REFERENCES public.accepted_risks(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.accepted_risk_elements
    ADD CONSTRAINT "accepted_risk_elements_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES public.projects(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.accepted_risks
    ADD CONSTRAINT "accepted_risks_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES public.projects(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT "accounts_userId_fkey" FOREIGN KEY ("userId") REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.api_usage
    ADD CONSTRAINT "api_usage_auditResultId_fkey" FOREIGN KEY ("auditResultId") REFERENCES public.audit_results(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public.api_usage
    ADD CONSTRAINT "api_usage_auditRunId_fkey" FOREIGN KEY ("auditRunId") REFERENCES public.audit_runs(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public.api_usage
    ADD CONSTRAINT "api_usage_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES public.projects(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public.api_usage
    ADD CONSTRAINT "api_usage_userId_fkey" FOREIGN KEY ("userId") REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.audit_refinement_runs
    ADD CONSTRAINT "audit_refinement_runs_auditRunId_fkey" FOREIGN KEY ("auditRunId") REFERENCES public.audit_runs(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.audit_results
    ADD CONSTRAINT "audit_results_auditPromptId_fkey" FOREIGN KEY ("auditPromptId") REFERENCES public.audit_prompts(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.audit_results
    ADD CONSTRAINT "audit_results_auditRunId_fkey" FOREIGN KEY ("auditRunId") REFERENCES public.audit_runs(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.audit_runs
    ADD CONSTRAINT "audit_runs_previousRunId_fkey" FOREIGN KEY ("previousRunId") REFERENCES public.audit_runs(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public.audit_runs
    ADD CONSTRAINT "audit_runs_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES public.projects(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.check_results
    ADD CONSTRAINT "check_results_auditResultId_fkey" FOREIGN KEY ("auditResultId") REFERENCES public.audit_results(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public.check_results
    ADD CONSTRAINT "check_results_checklistRunId_fkey" FOREIGN KEY ("checklistRunId") REFERENCES public.checklist_runs(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.check_results
    ADD CONSTRAINT "check_results_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES public.checklist_items(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.checklist_deviations
    ADD CONSTRAINT "checklist_deviations_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES public.checklist_items(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.checklist_deviations
    ADD CONSTRAINT "checklist_deviations_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES public.checklist_versions(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.checklist_items
    ADD CONSTRAINT "checklist_items_catalogId_catalogVersion_fkey" FOREIGN KEY ("catalogId", "catalogVersion") REFERENCES public.check_catalog_entries("catalogId", "catalogVersion") ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public.checklist_items
    ADD CONSTRAINT "checklist_items_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES public.checklist_versions(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.checklist_observations
    ADD CONSTRAINT "checklist_observations_checklistRunId_fkey" FOREIGN KEY ("checklistRunId") REFERENCES public.checklist_runs(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.checklist_runs
    ADD CONSTRAINT "checklist_runs_auditRunId_fkey" FOREIGN KEY ("auditRunId") REFERENCES public.audit_runs(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.checklist_runs
    ADD CONSTRAINT "checklist_runs_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES public.checklist_versions(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public.checklist_versions
    ADD CONSTRAINT "checklist_versions_baseVersionId_fkey" FOREIGN KEY ("baseVersionId") REFERENCES public.checklist_versions(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public.checklist_versions
    ADD CONSTRAINT "checklist_versions_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES public.projects(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.finding_lineages
    ADD CONSTRAINT "finding_lineages_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES public.projects(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.findings
    ADD CONSTRAINT "findings_acceptedRiskId_fkey" FOREIGN KEY ("acceptedRiskId") REFERENCES public.accepted_risks(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public.findings
    ADD CONSTRAINT "findings_analyzerRunId_fkey" FOREIGN KEY ("analyzerRunId") REFERENCES public.static_analyzer_runs(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public.findings
    ADD CONSTRAINT "findings_auditResultId_fkey" FOREIGN KEY ("auditResultId") REFERENCES public.audit_results(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.findings
    ADD CONSTRAINT "findings_duplicateOfId_fkey" FOREIGN KEY ("duplicateOfId") REFERENCES public.findings(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public.findings
    ADD CONSTRAINT "findings_lineageId_fkey" FOREIGN KEY ("lineageId") REFERENCES public.finding_lineages(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public.github_installations
    ADD CONSTRAINT "github_installations_userId_fkey" FOREIGN KEY ("userId") REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.graph_index_runs
    ADD CONSTRAINT "graph_index_runs_auditRunId_fkey" FOREIGN KEY ("auditRunId") REFERENCES public.audit_runs(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public.graph_index_runs
    ADD CONSTRAINT "graph_index_runs_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES public.projects(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.project_ar_counters
    ADD CONSTRAINT "project_ar_counters_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES public.projects(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.project_prompt_configs
    ADD CONSTRAINT "project_prompt_configs_auditPromptId_fkey" FOREIGN KEY ("auditPromptId") REFERENCES public.audit_prompts(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.project_prompt_configs
    ADD CONSTRAINT "project_prompt_configs_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES public.projects(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT "projects_installationId_fkey" FOREIGN KEY ("installationId") REFERENCES public.github_installations(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT "projects_userId_fkey" FOREIGN KEY ("userId") REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT "sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES public.users(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.static_analyzer_runs
    ADD CONSTRAINT "static_analyzer_runs_auditRunId_fkey" FOREIGN KEY ("auditRunId") REFERENCES public.audit_runs(id) ON UPDATE CASCADE ON DELETE CASCADE;
