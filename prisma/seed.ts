import dotenv from "dotenv";
dotenv.config();

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, AuditDomain } from "../src/generated/prisma";
import { promptSeedModeFromArgv, seedPrompt } from "../src/lib/audit/seed-prompts";
import { loadCatalogFiles, seedCatalog } from "../src/lib/checklist/catalog/load";

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
const prisma = new PrismaClient({ adapter });

const AUDIT_PROMPTS = [
  {
    domain: AuditDomain.SECURITY,
    name: "Security Audit",
    active: true,
    content: `# Security Audit Meta-Template

## Generator Role
You are generating a security audit prompt for a specific software project. The generated prompt will be used by a security expert to perform a thorough security review. Your goal is to create a prompt that is highly specific to this project's tech stack, file structure, and actual implementation patterns.

## What the Generated Prompt Should Cover

### Authentication & Authorization
- Session management and token handling (JWT validation, expiry, refresh)
- Password hashing and storage (bcrypt, argon2)
- OAuth/OIDC implementation correctness
- Role-based access control (RBAC) enforcement gaps
- Privilege escalation paths
- Multi-tenant isolation failures (data leaking across users/orgs)

### Injection Vulnerabilities
- SQL injection via raw queries, string interpolation in ORM
- NoSQL injection
- Command injection in shell execution
- XSS (stored, reflected, DOM-based) in rendering user input
- Template injection
- Path traversal in file operations

### Data Exposure
- Sensitive data in logs, error messages, API responses
- Hardcoded secrets, API keys, connection strings in code
- PII exposed in URLs or query parameters
- Overly permissive CORS configuration
- Information disclosure in error responses

### API Security
- Missing authentication on endpoints
- IDOR (Insecure Direct Object Reference) — accessing resources by ID without ownership check
- Mass assignment vulnerabilities
- Rate limiting absence on sensitive endpoints
- CSRF protection on state-changing operations

### Infrastructure & Dependencies
- Outdated dependencies with known CVEs
- Insecure defaults in framework/library configuration
- Missing security headers (CSP, HSTS, X-Frame-Options)
- Docker/container security issues

## Bash Commands to Include
Generate bash commands tailored to this specific project's structure to:
- Find hardcoded secrets: \`grep -r "password\|secret\|api_key\|token" --include="*.ts" src/\`
- Find raw SQL: \`grep -r "\\$queryRaw\|\\$executeRaw\|sql\`" --include="*.ts" src/\`
- Find eval/exec: \`grep -r "eval(\|exec(\|execSync(" --include="*.ts" src/\`
- Find missing auth checks in API routes
- Check for console.log with sensitive data

## Severity Rules
- CRITICAL: Auth bypass, SQL injection, hardcoded production secrets, IDOR on financial/PII data
- HIGH: Stored XSS, missing auth on sensitive endpoints, exposed admin APIs, weak crypto
- MEDIUM: Reflected XSS, verbose error disclosure, missing rate limiting, CORS misconfiguration
- LOW: Missing security headers, informational disclosure in responses, weak password policy
- INFO: Best practice recommendations, defense-in-depth suggestions`,
  },
  {
    domain: AuditDomain.ARCHITECTURE,
    name: "Architecture Review",
    active: true,
    content: `# Architecture Review Meta-Template

## Generator Role
You are generating an architecture review prompt for a specific software project. The generated prompt will be used by a senior software architect to evaluate the overall design quality, modularity, and adherence to sound engineering principles.

## What the Generated Prompt Should Cover

### Separation of Concerns
- Business logic leaking into presentation layer (UI components doing DB queries)
- Database logic in API route handlers instead of service/repository layer
- Shared mutable state across unrelated modules
- God classes/files doing too many things

### Module Boundaries & Coupling
- Circular dependencies between modules
- Tight coupling via concrete implementations instead of abstractions
- Missing dependency injection where it would improve testability
- Inappropriate intimacy (modules knowing too much about each other's internals)

### API Design
- Inconsistent response shapes across endpoints
- REST violations (wrong HTTP methods, missing status codes)
- Versioning strategy
- Pagination consistency
- Error response format standardization

### Design Patterns
- Correct use of patterns present in the codebase (Repository, Factory, Observer, etc.)
- Anti-patterns: Singleton abuse, Service Locator, Anemic Domain Model
- Over-engineering or premature abstraction
- Missing abstractions causing duplication

### SOLID Principles
- Single Responsibility: classes/functions doing too many things
- Open/Closed: modification required to add new features vs. extension
- Liskov Substitution: inheritance misuse
- Interface Segregation: fat interfaces
- Dependency Inversion: high-level modules depending on low-level details

### Data Flow
- Unidirectional data flow violations (in frontend)
- State management approach appropriateness
- Prop drilling vs. proper state lifting
- Side effects in pure functions

## Bash Commands to Include
- Find large files: \`find src/ -name "*.ts" -not -path "*/node_modules/*" | xargs wc -l | sort -rn | head -20\`
- Find circular deps using madge or similar
- Count exports per file to find god modules
- Check import depth/complexity

## Severity Rules
- CRITICAL: Circular dependencies causing runtime failures, fundamental multi-tenancy isolation broken at architecture level
- HIGH: Business logic entirely in UI layer, no service abstraction, god classes > 1000 lines, missing auth at architectural level
- MEDIUM: Inconsistent API shapes, tight coupling making testing impossible, missing repository pattern
- LOW: Minor SOLID violations, naming inconsistencies, small opportunities for abstraction
- INFO: Architectural improvement opportunities, pattern suggestions`,
  },
  {
    domain: AuditDomain.PERFORMANCE,
    name: "Performance Analysis",
    active: true,
    content: `# Performance Analysis Meta-Template

## Generator Role
You are generating a performance analysis prompt for a specific software project. The generated prompt will be used by a performance engineer to identify bottlenecks, inefficiencies, and optimization opportunities specific to this project's stack and usage patterns.

## What the Generated Prompt Should Cover

### Database Performance
- N+1 query patterns (loading relations in loops without eager loading)
- Missing indexes on frequently queried/filtered columns
- SELECT * where specific columns would suffice
- Unbounded queries without pagination (fetching all rows)
- Synchronous sequential DB calls that could be parallelized
- Missing database connection pooling configuration
- Expensive operations in database triggers

### Frontend Performance (if applicable)
- Bundle size: large dependencies, lack of code splitting
- Unnecessary re-renders (missing memoization, dependency array issues)
- Large images without optimization or lazy loading
- Missing virtualization for long lists
- Blocking scripts in critical rendering path
- Font loading strategy

### API & Network
- Over-fetching: returning too much data in responses
- Under-fetching causing multiple round trips (waterfall fetching)
- Missing HTTP caching headers on appropriate endpoints
- Large payload sizes without compression
- Synchronous operations that could be queued/async

### Caching
- Missing caching at appropriate layers (CDN, in-memory, DB query cache)
- Cache invalidation issues
- Stale data from too-long TTLs
- Missing memoization for expensive computations

### Resource Management
- Memory leaks (unclosed connections, listeners not removed, circular refs)
- CPU-intensive operations blocking the event loop
- Missing rate limiting causing resource exhaustion
- File handles not properly closed

## Bash Commands to Include
- Find unbounded findMany/find: \`grep -r "findMany({" --include="*.ts" src/ | grep -v "take:\|limit:"\`
- Find Promise.all opportunities: \`grep -rn "await.*\\nawait" --include="*.ts" src/\`
- Find SELECT *: \`grep -r "\\$queryRaw" --include="*.ts" src/\`
- Check bundle analyzer output if available

## Severity Rules
- CRITICAL: Queries that could bring down the DB under normal load, O(n²) algorithms on large datasets, memory leaks in hot paths
- HIGH: N+1 queries on frequently-accessed endpoints, missing pagination on large tables, blocking event loop
- MEDIUM: Missing indexes on filtered columns, over-fetching in common queries, missing memoization in hot render paths
- LOW: Bundle size improvements, minor caching opportunities, parallelizable awaits
- INFO: Monitoring suggestions, profiling recommendations`,
  },
  {
    domain: AuditDomain.TESTING,
    name: "Testing Coverage Review",
    active: true,
    content: `# Testing Coverage Review Meta-Template

## Generator Role
You are generating a testing audit prompt for a specific software project. The generated prompt will be used by a QA engineer or test lead to evaluate the completeness, quality, and maintainability of the test suite.

## What the Generated Prompt Should Cover

### Coverage Analysis
- Unit test coverage for business logic and utilities
- Integration tests for API endpoints
- E2E tests for critical user flows
- Missing tests for error paths and edge cases
- Coverage gaps in recently-changed code

### Test Quality
- Tests that only test the happy path without edge cases
- Tests that test implementation details instead of behavior (brittle tests)
- Overly mocked tests that don't catch real integration issues
- Tests with poor assertions (no assertions, always-true assertions)
- Flaky tests (non-deterministic, time-dependent)
- Tests that are too large and test too many things

### Test Organization
- Test naming conventions (should describe behavior, not implementation)
- Test isolation (tests sharing state, order-dependent tests)
- Test data management (hardcoded test data vs. factories/fixtures)
- Proper use of beforeEach/afterEach for setup/teardown

### CI/CD Testing
- Tests not running in CI pipeline
- Missing pre-commit hooks for test execution
- No test parallelization in CI
- Missing coverage thresholds enforcement

### Testing Strategy
- Missing contract tests for external API integrations
- No performance regression tests
- Missing accessibility tests
- No load/stress testing for critical paths

## Bash Commands to Include
- Find test files: \`find tests/ src/ -name "*.test.ts" -o -name "*.spec.ts" | wc -l\`
- Run coverage: the project's own coverage script from package.json, if it has one
- Find untested files: compare src/ files against test coverage report
- Find test files without assertions: \`grep -rL "expect(" tests/\`

## Severity Rules
- CRITICAL: Zero test coverage on authentication/payment logic, no tests at all, tests that always pass regardless of code
- HIGH: No integration tests on API routes, critical business logic untested, CI not running tests
- MEDIUM: Low coverage on important modules, brittle tests tied to implementation, missing error path tests
- LOW: Naming convention inconsistencies, missing edge case tests, small coverage gaps
- INFO: Test improvement suggestions, additional test scenarios to consider`,
  },
  {
    domain: AuditDomain.BUSINESS_RULES,
    name: "Business Rules Audit",
    active: true,
    content: `# Business Rules Audit Meta-Template

## Generator Role
You are generating a business rules audit prompt for a specific software project. The generated prompt will be used by a domain expert / business analyst to verify that business logic is correctly implemented, complete, and consistent.

## What the Generated Prompt Should Cover

### Validation Completeness
- Input validation at API boundaries (are all required fields validated?)
- Business rule validation (not just type validation but semantic validation)
- Cross-field validation (field B required when field A has value X)
- Validation consistency between frontend and backend

### Data Integrity
- Unique constraints enforced at DB level AND application level
- Foreign key constraints respected in code
- Soft delete patterns consistently applied
- Concurrent modification handling (optimistic locking, race conditions)

### Workflow & State Machines
- State transition rules enforced (can you skip states?)
- Invalid state transitions allowed by the code
- Orphaned records from incomplete workflows
- Missing rollback on multi-step operations

### Business Logic Correctness
- Calculation accuracy (rounding, currency, percentages)
- Date/time logic (timezone handling, DST, date arithmetic)
- Conditional logic completeness (all cases handled)
- Default value correctness

### Multi-tenancy Business Rules
- Data scoping correctly enforced (users can't access other tenants' data)
- Quota/limit enforcement
- Permission model completeness

### Edge Cases
- Zero values, null values, empty arrays in business calculations
- Concurrent operations on the same resource
- Partial failure scenarios in multi-step operations

## Bash Commands to Include
- Find validation patterns: \`grep -r "z.object\|validateBody\|safeParse" --include="*.ts" src/\`
- Find state transitions: \`grep -r "status.*=\|status:.*'" --include="*.ts" src/\`
- Find financial calculations: \`grep -r "price\|amount\|total\|cost\|fee" --include="*.ts" src/\`

## Severity Rules
- CRITICAL: Financial calculation errors, data isolation failures (users accessing other users' data), auth bypass via business logic
- HIGH: Required validation missing at API level, state machine bypasses, data integrity constraints not enforced
- MEDIUM: Inconsistent validation between frontend/backend, missing edge case handling, incomplete state transitions
- LOW: Minor validation gaps on non-critical fields, suboptimal business rule organization
- INFO: Suggestions for improving business rule documentation and codification`,
  },
  {
    domain: AuditDomain.DEPENDENCIES,
    name: "Dependencies Analysis",
    active: true,
    content: `# Dependencies Analysis Meta-Template

## Generator Role
You are generating a dependency analysis prompt for a specific software project. The generated prompt will be used to evaluate the project's dependency health, security posture, and maintenance burden.

## What the Generated Prompt Should Cover

### Security Vulnerabilities
- Known CVEs in direct and transitive dependencies
- Unpatched vulnerabilities in production dependencies
- Vulnerable dependencies in devDependencies that could affect build output

### Outdated Packages
- Major version behind on critical packages
- Deprecated packages with known replacements
- End-of-life runtime versions (Node.js, etc.)
- Framework versions with security patches available

### Dependency Hygiene
- Unused dependencies (in package.json but not imported)
- Duplicate functionality packages (e.g., both lodash and underscore)
- Dev dependencies accidentally in dependencies
- Missing peer dependency declarations

### License Compliance
- Copyleft licenses (GPL) in commercial projects
- License incompatibilities
- Missing license information

### Bundle & Dependency Tree
- Unnecessarily large packages with lighter alternatives
- Deep transitive dependency trees increasing attack surface
- Version pinning strategy (exact versions vs. ranges)
- Lock file committed and up to date

## Bash Commands to Include
- Run audit: \`npm audit --audit-level=moderate 2>&1\`
- Check outdated: \`npm outdated 2>&1 | head -30\`
- List production deps: \`cat package.json | grep -A 50 '"dependencies"' | grep -B 50 '"devDependencies"'\`

## Severity Rules
- CRITICAL: Known exploited CVEs (CVSS ≥ 9.0) in production dependencies
- HIGH: High severity CVEs (CVSS ≥ 7.0), EOL runtime, GPL in commercial product
- MEDIUM: Moderate CVEs, packages > 2 major versions behind, deprecated packages
- LOW: Minor outdated packages, unused dependencies, license review needed
- INFO: Bundle size optimization opportunities, alternative package suggestions`,
  },
  {
    domain: AuditDomain.DEVOPS,
    name: "DevOps & Deployment Review",
    active: true,
    content: `# DevOps & Deployment Review Meta-Template

## Generator Role
You are generating a DevOps audit prompt for a specific software project. The generated prompt will be used by a DevOps/SRE engineer to evaluate CI/CD practices, infrastructure configuration, secrets management, and operational readiness.

## What the Generated Prompt Should Cover

### CI/CD Pipeline
- Pipeline configuration completeness (build, test, lint, deploy stages)
- Missing automated tests in pipeline
- No approval gates for production deployments
- Missing artifact versioning and retention
- Build reproducibility (deterministic builds)
- Pipeline secret exposure risks

### Secrets Management
- Secrets committed to the repository (even in history)
- Secrets in environment variables without rotation mechanism
- Missing secrets in .env.example (documentation)
- Overly permissive service account permissions
- Secrets in Docker build args (visible in image layers)

### Docker & Container
- Running as root in containers
- Large image sizes (multi-stage builds missing)
- Pinned vs. floating base image tags (:latest)
- Sensitive data in image layers
- Missing health checks
- Exposed unnecessary ports

### Environment Management
- Missing staging environment
- Production config directly in code
- Environment parity issues (dev ≠ prod)
- Missing environment validation at startup

### Monitoring & Observability
- Application health endpoints
- Structured logging configured
- Error tracking (Sentry, etc.) in production
- Performance monitoring
- Alerting on critical metrics

### Deployment Strategy
- Zero-downtime deployment capability
- Rollback procedure documented/automated
- Database migration handling during deployment
- Feature flags for risky deployments

## Bash Commands to Include
- Check for secrets: \`git log --all -p | grep -i "password\|secret\|key\|token" | head -20\`
- Review Docker: \`cat Dockerfile 2>/dev/null || echo "No Dockerfile"\`
- Check CI config: \`ls -la .github/workflows/ .gitlab-ci.yml .circleci/ 2>/dev/null\`
- Check .env files: \`find . -name ".env*" -not -name ".env.example" -not -path "*/node_modules/*"\`

## Severity Rules
- CRITICAL: Production secrets committed to git, no authentication on deployment pipeline, containers running as root with sensitive volume mounts
- HIGH: Missing CI test execution, no staging environment, secrets in Docker image layers, no rollback capability
- MEDIUM: Floating Docker tags, missing health checks, no structured logging, manual deployment steps
- LOW: Large Docker images, missing monitoring dashboards, suboptimal pipeline parallelization
- INFO: Observability improvements, deployment automation opportunities`,
  },
  {
    domain: AuditDomain.CODE_QUALITY,
    name: "Code Quality Assessment",
    active: true,
    content: `# Code Quality Assessment Meta-Template

## Generator Role
You are generating a code quality audit prompt for a specific software project. The generated prompt will be used by a senior developer to evaluate readability, maintainability, and adherence to coding standards.

## What the Generated Prompt Should Cover

### Naming & Readability
- Unclear variable/function names (single letters, abbreviations, misleading names)
- Functions doing more than their name suggests
- Magic numbers and strings without named constants
- Long parameter lists (> 4 params without an object)
- Deeply nested code (> 3 levels) without extraction

### Code Duplication
- Identical or near-identical code blocks repeated across files
- Copy-pasted logic that should be a shared utility
- Hardcoded values repeated in multiple files

### Function & File Complexity
- Functions longer than 50 lines
- Files longer than 300 lines
- Cyclomatic complexity > 10 in critical paths
- Too many responsibilities in a single function

### TypeScript Strictness
- Use of \`any\` type bypassing type safety
- Type assertions (\`as\`) hiding potential runtime errors
- Missing return types on exported functions
- Unused variables/imports left in code
- \`// @ts-ignore\` or \`// @ts-nocheck\` usage

### Linting & Formatting
- ESLint violations (disabled rules without justification)
- Inconsistent formatting (mixed tabs/spaces, quote styles)
- Unused imports
- Console.log statements left in production code

### Code Organization
- Inconsistent file structure compared to project conventions
- Mixed concerns within files
- Dead code not removed
- Commented-out code blocks

## Bash Commands to Include
- Run lint: \`npm run lint 2>&1 | head -50\`
- Find console.log: \`grep -rn "console\\.log" --include="*.ts" src/ | grep -v ".test." | head -20\`
- Find any types: \`grep -rn ": any\|as any" --include="*.ts" src/ | grep -v ".test." | head -20\`
- Find large files: \`find src/ -name "*.ts" | xargs wc -l | sort -rn | head -20\`
- Find ts-ignore: \`grep -rn "@ts-ignore\|@ts-nocheck" --include="*.ts" src/\`

## Severity Rules
- CRITICAL: TypeScript strict mode disabled, pervasive \`any\` usage making type safety meaningless
- HIGH: Widespread console.log in production paths, large blocks of dead code, naming that actively misleads
- MEDIUM: Functions > 100 lines, significant code duplication, frequent \`any\` usage in business logic
- LOW: Naming improvements, minor duplication, magic numbers, unused imports
- INFO: Refactoring opportunities, style consistency improvements`,
  },
  {
    domain: AuditDomain.API_DOCUMENTATION,
    name: "API Documentation Audit",
    active: true,
    content: `# API Documentation Audit Meta-Template

## Generator Role
You are generating an API documentation audit prompt for a specific software project. The generated prompt will be used to assess the completeness and accuracy of API endpoint documentation, request/response contracts, and developer-facing API reference materials.

## What the Generated Prompt Should Cover

### API Inventory
- List all API endpoints (method, path, auth requirements)
- Group by resource/category
- Identify undocumented endpoints
- Check for orphaned/dead endpoints

### Request/Response Contracts
- Request body schemas documented (required fields, types, constraints)
- Response shapes documented with examples
- Error response formats standardized and documented
- Status codes documented per endpoint
- Pagination patterns documented

### Authentication & Authorization
- Auth flow documented (login, token refresh, logout)
- Required headers/tokens per endpoint
- Role-based access documented
- API key management documented

### API Conventions
- Naming consistency across endpoints
- Versioning strategy documented
- Rate limits and quotas documented
- Breaking change policy

### Developer Experience
- Quick-start examples for common operations
- SDK/client library documentation
- Webhook documentation (if applicable)
- Environment-specific base URLs documented

## Bash Commands to Include
- List all route files: \`find src/app/api -name "route.ts" | wc -l\`
- List endpoints with paths: \`find src/app/api -name "route.ts" | sed 's|src/app/api||' | sed 's|/route.ts||' | sort\`
- Check exported methods: \`grep -rn "export async function" --include="route.ts" src/app/api/ | sed 's/.*function //' | sed 's/(.*//' | sort | uniq -c | sort -rn\`
- Find Zod schemas for validation: \`grep -rn "z.object\|z.enum" --include="route.ts" src/app/api/ | wc -l\`

## Severity Rules
- CRITICAL: Public API with zero documentation, authentication endpoints undocumented
- HIGH: Missing request/response schemas on CRUD endpoints, error formats inconsistent and undocumented
- MEDIUM: Stale documentation that contradicts actual API behavior, missing pagination/filtering docs
- LOW: Missing examples, incomplete field descriptions, outdated status codes
- INFO: Documentation improvement suggestions, OpenAPI/Swagger generation recommendations`,
  },
  {
    domain: AuditDomain.ACCESSIBILITY,
    name: "Accessibility Audit",
    active: true,
    content: `# Accessibility Audit Meta-Template

## Generator Role
You are generating an accessibility audit prompt for a specific software project. The generated prompt will be used by an accessibility engineer to evaluate WCAG 2.1 AA compliance and inclusive design practices.

## What the Generated Prompt Should Cover

### Semantic HTML
- Proper heading hierarchy (h1 → h2 → h3, not skipped)
- Landmark elements (\`<main>\`, \`<nav>\`, \`<header>\`, \`<footer>\`)
- Lists using proper \`<ul>\`/\`<ol>\` instead of divs
- Buttons vs. anchors (interactive vs. navigational)
- Table headers and captions

### ARIA Implementation
- ARIA labels on icon-only buttons and controls
- Role, state, and property correctness
- aria-live regions for dynamic content updates
- aria-expanded, aria-selected on interactive widgets
- Redundant ARIA (native HTML is preferred)

### Keyboard Navigation
- All interactive elements reachable via Tab
- Logical focus order
- Focus trap in modals (focus stays within)
- Focus management after dynamic content changes (modal open/close)
- Skip navigation link for keyboard users

### Visual & Contrast
- Color contrast ratios (4.5:1 normal text, 3:1 large text)
- Information not conveyed by color alone
- Focus indicators visible (not removed with outline: none)
- Text resizable to 200% without loss of functionality

### Forms & Error Handling
- All inputs have associated labels (\`<label for>\` or aria-label)
- Error messages associated with inputs
- Required fields indicated
- Form validation errors announced to screen readers

### Images & Media
- Alt text on informative images
- Decorative images have empty alt=""
- Video captions and audio descriptions

## Bash Commands to Include
- Find missing alt: \`grep -rn "<img" --include="*.tsx" src/ | grep -v "alt=" | head -20\`
- Find outline removal: \`grep -rn "outline.*none\|outline: 0" --include="*.css" --include="*.tsx" src/\`
- Find onClick on divs: \`grep -rn "div.*onClick\|span.*onClick" --include="*.tsx" src/ | head -20\`
- Find aria-label: \`grep -rn "aria-label\|aria-labelledby" --include="*.tsx" src/ | wc -l\`

## Severity Rules
- CRITICAL: Interactive content completely inaccessible by keyboard, zero ARIA on complex custom widgets, no alt text on any images
- HIGH: Missing labels on form inputs, focus trap broken in modals, heading hierarchy skipped significantly
- MEDIUM: Low contrast on important text, missing aria-live on dynamic updates, focus order issues
- LOW: Missing alt on decorative images, minor ARIA improvements, non-critical contrast issues
- INFO: Best practice improvements, WCAG AAA recommendations`,
  },
  {
    domain: AuditDomain.ERROR_HANDLING,
    name: "Error Handling Review",
    active: true,
    content: `# Error Handling Review Meta-Template

## Generator Role
You are generating an error handling audit prompt for a specific software project. The generated prompt will be used by a reliability engineer to assess how well the application handles failures, communicates errors, and recovers from unexpected states.

## What the Generated Prompt Should Cover

### Try-Catch Coverage
- Async operations without try-catch or .catch() handlers
- Promise rejection not handled (unhandledRejection)
- Error swallowing (caught but not logged or rethrown)
- Overly broad catch blocks hiding different error types
- Missing finally blocks for resource cleanup

### API Error Responses
- Consistent error response format across all endpoints
- Appropriate HTTP status codes (400 vs 422 vs 500)
- Error messages that don't leak internal details
- Validation errors returning field-level details
- Rate limiting errors with Retry-After header

### User-Facing Error Communication
- Generic "Something went wrong" vs. actionable messages
- Form validation errors shown next to relevant fields
- Network error handling in the UI (offline, timeout)
- Loading states and error states for async operations
- Toast/notification consistency

### Logging & Observability
- Errors logged with sufficient context (userId, requestId, stack trace)
- No console.log for errors (using structured logger)
- Error severity levels used appropriately
- PII not included in error logs
- Correlation IDs for tracing errors across services

### Graceful Degradation
- Application usable when optional services fail
- Circuit breaker patterns for external dependencies
- Fallback content when data fails to load
- Retry logic for transient failures

### Error Boundaries (React)
- Error boundaries wrapping major UI sections
- Fallback UI defined for error boundaries
- Error reporting from error boundaries

## Bash Commands to Include
- Find unhandled async: \`grep -rn "async function\|async (" --include="*.ts" src/ | wc -l\` vs try-catch count
- Find console.error: \`grep -rn "console\\.error\|console\\.warn" --include="*.ts" src/ | grep -v ".test."\`
- Find empty catch: \`grep -rn "catch.*{}" --include="*.ts" src/\`
- Find error boundaries: \`grep -rn "ErrorBoundary\|componentDidCatch" --include="*.tsx" src/\`

## Severity Rules
- CRITICAL: Unhandled promise rejections crashing the server, database errors exposed to end users, authentication errors swallowed silently
- HIGH: Major async flows without error handling, no error boundaries in React app, 500 errors with stack traces in responses
- MEDIUM: Inconsistent error response formats, errors logged without context, missing user-facing error feedback
- LOW: Minor logging improvements, missing Retry-After headers, verbose error messages
- INFO: Error monitoring setup suggestions, retry logic opportunities`,
  },
  {
    domain: AuditDomain.DATA_MANAGEMENT,
    name: "Data Management Audit",
    active: true,
    content: `# Data Management Audit Meta-Template

## Generator Role
You are generating a data management audit prompt for a specific software project. The generated prompt will be used by a data engineer or DBA to evaluate database design, data integrity, privacy compliance, and data lifecycle management.

## What the Generated Prompt Should Cover

### Database Schema Design
- Normalization level appropriateness
- Missing foreign key constraints
- Column type correctness (TEXT vs VARCHAR, JSONB vs JSON, etc.)
- Nullable vs. not-null field correctness
- Missing unique constraints that should be unique
- Appropriate use of indexes for query patterns

### Migration Strategy
- Migrations checked into version control
- Reversible migrations (down migrations)
- Zero-downtime migration compatibility
- Data backfill safety in migrations
- Migration testing in CI

### Data Validation
- Application-level validation matching DB constraints
- Validation at API boundary (not just DB)
- Orphaned records from missing cascade deletes
- Soft delete consistency (deletedAt filter always applied)

### PII & Privacy
- Personally identifiable information identified and inventoried
- PII in application logs
- Data retention policies implemented (auto-deletion after N days)
- Right to erasure (GDPR) support
- Data minimization (only collecting necessary data)

### Data Consistency
- Transaction usage for multi-step operations
- Eventual consistency issues in async operations
- Audit trail for sensitive data changes
- Data backup and recovery procedures

### Query Patterns
- Efficient query patterns for expected access patterns
- Missing pagination on list endpoints
- Aggregate queries that should be materialized

## Bash Commands to Include
- Check migrations: \`ls -la prisma/migrations/ | wc -l\`
- Find raw queries: \`grep -rn "\\$queryRaw\|\\$executeRaw" --include="*.ts" src/\`
- Check soft delete usage: \`grep -rn "deletedAt" --include="*.ts" src/ | wc -l\`
- Find transaction usage: \`grep -rn "\\$transaction" --include="*.ts" src/ | wc -l\`
- Find PII fields: \`grep -rn "email\|phone\|address\|ssn\|dob" --include="*.ts" prisma/ src/\`

## Severity Rules
- CRITICAL: PII logged in plain text, no GDPR compliance for personal data, missing FK constraints causing data corruption, no backups
- HIGH: Multi-step operations without transactions, soft delete filter missing allowing data leaks, critical data without audit trail
- MEDIUM: Missing indexes on common query patterns, inconsistent validation, large queries without pagination
- LOW: Minor schema design improvements, additional indexes for optimization, missing data documentation
- INFO: Data retention automation, GDPR improvements, schema optimization suggestions`,
  },
  {
    domain: AuditDomain.SCALABILITY,
    name: "Scalability Assessment",
    active: true,
    content: `# Scalability Assessment Meta-Template

## Generator Role
You are generating a scalability assessment prompt for a specific software project. The generated prompt will be used by a solutions architect or SRE to evaluate the system's ability to handle growth in users, data volume, and request throughput.

## What the Generated Prompt Should Cover

### Horizontal Scaling
- Stateless application design (no in-memory session state)
- Shared state properly externalized (Redis, DB)
- File uploads stored externally (not local filesystem)
- Background jobs using proper queue (not in-memory)
- WebSocket/SSE handling in multi-instance scenario

### Database Scalability
- Connection pooling configured appropriately
- Read replica usage for read-heavy operations
- Query performance at scale (queries that are fine with 1K rows but fail at 1M)
- Database sharding considerations for high-volume tables
- Archival strategy for growing tables

### Caching Architecture
- Cache layers appropriate to data freshness requirements
- Cache stampede prevention
- Cache warming strategy
- CDN usage for static assets

### Queue-Based Processing
- Async processing for heavy operations
- Queue worker concurrency settings
- Dead letter queue handling
- Job retry strategies and backoff
- Queue depth monitoring

### Rate Limiting & Traffic Management
- Rate limiting on public endpoints
- Rate limit granularity (per IP, per user, per API key)
- Circuit breakers for downstream services
- Graceful degradation under load

### Pagination & Data Access
- Cursor-based pagination for large datasets (offset is O(n))
- Search operations that bypass full table scans
- Webhook/callback patterns for long-running operations

## Bash Commands to Include
- Check queue config: \`grep -rn "concurrency\|limiter\|rateLimit" --include="*.ts" src/lib/queue/\`
- Find in-memory state: \`grep -rn "new Map\|new Set\|const.*=.*{}" --include="*.ts" src/lib/ | grep -v "test\|mock"\`
- Check pagination: \`grep -rn "findMany" --include="*.ts" src/ | grep -v "take:\|limit:" | head -20\`
- Check connection pooling: \`grep -rn "pool\|connection" --include="*.ts" src/lib/\`

## Severity Rules
- CRITICAL: In-memory session state preventing horizontal scaling, local filesystem for uploads, no database connection pooling
- HIGH: Unbounded queries on large tables, no background job queue (operations blocking request thread), missing rate limiting on expensive endpoints
- MEDIUM: Offset pagination on large datasets, missing caching for expensive repeated operations, no circuit breakers on external calls
- LOW: Suboptimal connection pool settings, caching improvements, queue worker tuning
- INFO: Future scaling considerations, monitoring recommendations, capacity planning suggestions`,
  },
  {
    domain: AuditDomain.INTEGRATIONS,
    name: "Integrations Audit",
    active: true,
    content: `# Integrations Audit Meta-Template

## Generator Role
You are generating an integrations audit prompt for a specific software project. The generated prompt will be used to assess the quality, reliability, and security of all external service integrations, third-party API usage, and inter-service communication.

## What the Generated Prompt Should Cover

### External API Clients
- How are external APIs called (fetch, axios, SDK)?
- Are API keys stored securely (env vars, not hardcoded)?
- Timeout and retry configuration
- Response validation (do we trust external data blindly?)
- API versioning awareness

### Error Handling & Resilience
- What happens when an external service is down?
- Circuit breaker patterns
- Fallback strategies (cached data, degraded mode)
- Retry with exponential backoff
- Dead letter handling for failed webhook deliveries

### Authentication with External Services
- OAuth token refresh handling
- API key rotation strategy
- Webhook signature verification
- Token storage security

### Data Flow & Contracts
- Request/response mapping between systems
- Data transformation accuracy
- Schema validation on external data
- Handling of breaking changes from providers

### Monitoring & Observability
- External call latency tracking
- Error rate monitoring per integration
- Alerting on integration failures
- Health check endpoints for dependencies

## Bash Commands to Include
- Find external API calls: \`grep -rn "fetch\|axios\|http\|https" --include="*.ts" src/ | grep -v node_modules | grep -v test\`
- Find API keys: \`grep -rn "API_KEY\|API_SECRET\|CLIENT_ID\|CLIENT_SECRET" --include="*.ts" src/\`
- Find webhook handlers: \`grep -rn "webhook\|hook" --include="*.ts" src/app/api/\`
- Find timeout configs: \`grep -rn "timeout\|AbortController" --include="*.ts" src/\`

## Severity Rules
- CRITICAL: Hardcoded API keys/secrets, no timeout on external calls, trusting external data without validation
- HIGH: No retry logic on critical integrations, missing webhook signature verification, no circuit breaker on key dependencies
- MEDIUM: Missing error handling for specific integration failures, no monitoring on external call latency, stale SDK versions
- LOW: Missing request/response logging, suboptimal retry configuration, no health checks
- INFO: Integration architecture improvements, monitoring recommendations, contract testing suggestions`,
  },
  {
    domain: AuditDomain.LOGGING,
    name: "Logging & Observability Audit",
    active: true,
    content: `# Logging & Observability Audit Meta-Template

## Generator Role
You are generating a logging and observability audit prompt for a specific software project. The generated prompt will be used to assess the quality, consistency, and completeness of logging, monitoring, and observability practices.

## What the Generated Prompt Should Cover

### Logging Strategy
- Is there a centralized logger (Winston, Pino, etc.) or scattered console.log?
- Log levels used correctly (error, warn, info, debug)
- Structured logging (JSON format for parsing)
- Contextual information in logs (userId, requestId, action)
- Correlation IDs for request tracing

### Sensitive Data Protection
- PII not logged (emails, passwords, tokens, IPs)
- Log sanitization/masking in place
- Compliance with data retention policies
- No secrets in error stack traces

### Error Logging
- All caught errors logged with stack traces
- Unhandled rejection/exception handlers
- Error categorization (user error vs system error)
- Error aggregation (Sentry, Datadog, etc.)

### Operational Logging
- API call logging (method, path, status, duration)
- Authentication events (login, logout, failed attempts)
- Business-critical events logged
- Background job logging (start, success, failure, duration)
- Database query logging in development

### Monitoring & Alerting
- Health check endpoints
- Key metrics exposed (request count, latency, error rate)
- Alerting on critical errors
- Log rotation and storage management
- Dashboard/visualization setup

## Bash Commands to Include
- Find console.log usage: \`grep -rn "console\\.log\\|console\\.error\\|console\\.warn" --include="*.ts" src/ | wc -l\`
- Find logger usage: \`grep -rn "log\\.info\\|log\\.error\\|log\\.warn\\|log\\.debug" --include="*.ts" src/ | wc -l\`
- Check for PII in logs: \`grep -rn "log.*email\\|log.*password\\|log.*token" --include="*.ts" src/\`
- Find unhandled errors: \`grep -rn "catch\\s*{" --include="*.ts" src/ | grep -v "log\\|throw\\|console"\`

## Severity Rules
- CRITICAL: PII logged in production, no error logging at all, secrets in log output
- HIGH: Using console.log instead of structured logger, no request correlation IDs, unhandled errors silently swallowed
- MEDIUM: Inconsistent log levels, missing logging on auth events, no log rotation configured
- LOW: Missing debug logging in complex logic, no performance metrics, incomplete request logging
- INFO: Observability improvements, dashboard recommendations, log analysis tooling suggestions`,
  },
  {
    domain: AuditDomain.SYSTEM_GUIDE,
    name: "System Guide Audit",
    active: true,
    content: `# System Guide Audit Meta-Template

## Generator Role
You are generating a system guide audit prompt for a specific software project. The generated prompt will be used to assess whether the project has sufficient documentation for a new developer to understand, set up, and contribute to the system effectively.

## What the Generated Prompt Should Cover

### Project Overview
- Clear description of what the system does
- Target users/audience identified
- Key business context explained
- System boundaries and scope documented

### Setup & Onboarding
- Prerequisites listed (Node.js version, Docker, etc.)
- Step-by-step setup instructions
- Environment variables documented with examples
- Database setup and seeding instructions
- Development server startup process
- Common setup issues and solutions

### Architecture Overview
- High-level system diagram or description
- Technology stack documented with rationale
- Key design patterns explained
- Directory structure guide
- Data flow documentation

### Development Workflow
- Git branching strategy
- Code review process
- Testing requirements before PR
- CI/CD pipeline explanation
- Deployment process documented

### Key Concepts & Domain
- Domain-specific terminology glossary
- Core business rules explained
- User roles and permissions model
- Key entities and their relationships

### Operational Guide
- How to access logs
- How to debug common issues
- How to run database migrations
- How to manage background jobs
- Incident response playbook

## Bash Commands to Include
- Check README: \`cat README.md 2>/dev/null | wc -l\`
- Check docs folder: \`find docs/ -name "*.md" 2>/dev/null | wc -l\`
- Find setup scripts: \`ls -la scripts/ 2>/dev/null; cat package.json | grep -A 20 '"scripts"'\`
- Check env example: \`cat .env.example 2>/dev/null | wc -l\`
- Check CONTRIBUTING: \`cat CONTRIBUTING.md 2>/dev/null | wc -l\`

## Severity Rules
- CRITICAL: No README or setup instructions at all, impossible for new developer to get started
- HIGH: Missing environment variable documentation, no architecture overview, setup steps that silently fail
- MEDIUM: Stale documentation contradicting current setup, missing troubleshooting guide, no development workflow docs
- LOW: Missing glossary for domain terms, incomplete operational guides, no architecture diagrams
- INFO: Documentation improvement suggestions, onboarding experience recommendations`,
  },
];

// The self-hosted `migrate` service passes this on every start, so an admin's
// edit to a seeded prompt survives a restart. `npm run db:seed` refreshes.
const PROMPT_SEED_MODE = promptSeedModeFromArgv(process.argv);

async function main() {
  console.log(
    PROMPT_SEED_MODE === "keep-existing"
      ? "Seeding audit prompts (missing ones only: existing prompts keep their text)..."
      : "Seeding audit prompts..."
  );

  for (const prompt of AUDIT_PROMPTS) {
    const result = await seedPrompt(prisma, prompt, PROMPT_SEED_MODE);
    console.log(`  ✓ ${prompt.name} (${result}, active: ${prompt.active})`);
  }

  console.log(`\nSeeded ${AUDIT_PROMPTS.length} audit prompts.`);

  // The checklist catalog, prisma/checklist-catalog/*.yaml.
  // Idempotent on (catalogId, catalogVersion); a changed entry under an already
  // seeded version throws CatalogImmutableError (bump catalogVersion instead).
  console.log("\nSeeding checklist catalog...");
  const catalogFiles = await loadCatalogFiles();
  for (const file of catalogFiles) {
    console.log(`  ✓ ${file.domain} v${file.catalogVersion} (${file.entries.length} entries)`);
  }
  const catalog = await seedCatalog(prisma, catalogFiles);
  console.log(
    `\nSeeded checklist catalog: inserted: ${catalog.inserted}, unchanged: ${catalog.unchanged}.`
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
