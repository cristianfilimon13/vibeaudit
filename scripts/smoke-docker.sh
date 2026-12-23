#!/usr/bin/env bash
# Smoke test for the self-hosted Docker stack (docker-compose.prod.yml).
#
#   bash scripts/smoke-docker.sh
#
# It runs as its own Compose project, so it never touches a real instance:
# project vibeaudit-oss-smoke, port 3139, volumes vibeaudit-oss-smoke_*, its own
# env file (written by scripts/init-env.sh) and a temporary FS_PROJECT_ROOT with
# a test git repo. Pass or fail, it removes the containers, the volumes and the
# temporary directory at the end. The built images stay, as a build cache.
#
# SMOKE_TMPDIR is where the temporary directory goes (default: $HOME). Docker
# must be able to bind-mount it: on macOS, Docker Desktop and Colima share
# $HOME by default, but not $TMPDIR.

set -euo pipefail
umask 022

ROOT="$(CDPATH='' cd -- "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT="vibeaudit-oss-smoke"
PORT=3139
BASE_URL="http://127.0.0.1:$PORT"
HEALTH_TIMEOUT_S=300

export COMPOSE_PROJECT_NAME="$PROJECT"
export VIBEAUDIT_BIND="127.0.0.1"
export VIBEAUDIT_PORT="$PORT"
export VIBEAUDIT_DB_VOLUME="${PROJECT}_data"
export VIBEAUDIT_REDIS_VOLUME="${PROJECT}_redis"

pass() { printf '✓ %s\n' "$*"; }
fail() {
  printf '✗ %s\n' "$*" >&2
  exit 1
}

# --env-file keeps a dev `.env` in the repo root out of the `${…}` values.
compose() {
  docker compose -p "$PROJECT" --env-file "$VIBEAUDIT_ENV_FILE" \
    -f "$ROOT/docker-compose.prod.yml" "$@"
}

# The CLI version pinned in the image's CLI manifest, by package name. The
# names have a `/`, so sed uses `|` as its delimiter.
pinned_version() {
  sed -n "s|.*\"$1\": *\"\([^\"]*\)\".*|\1|p" "$ROOT/docker/agent-clis/package.json"
}

# --- 0. Preconditions: nothing left from an earlier run, port free ---------
for tool in docker curl git; do
  command -v "$tool" >/dev/null 2>&1 || fail "0. $tool is required"
done
if command -v lsof >/dev/null 2>&1 && lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  fail "0. port $PORT is in use"
fi
leftover_volumes="$(docker volume ls -q | awk -v p="$PROJECT" 'index($0, p) > 0')"
if [ -n "$leftover_volumes" ]; then
  leftover_volumes="$(printf '%s' "$leftover_volumes" | tr '\n' ' ')"
  fail "0. volumes left by an earlier run: $leftover_volumes — remove them with: docker volume rm $leftover_volumes"
fi
if [ -n "$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT")" ]; then
  fail "0. containers of project $PROJECT exist — remove them with: docker compose -p $PROJECT down"
fi

WORK_DIR="$(mktemp -d "${SMOKE_TMPDIR:-$HOME}/.vibeaudit-smoke.XXXXXX")"
# mktemp prints the path as given. A relative SMOKE_TMPDIR would make the bind
# mount target relative, and `up` would fail.
WORK_DIR="$(CDPATH='' cd -- "$WORK_DIR" && pwd)"
chmod 755 "$WORK_DIR"
export FS_PROJECT_ROOT="$WORK_DIR/projects"
export VIBEAUDIT_ENV_FILE="$WORK_DIR/smoke.env"
SOURCE_REPO="$FS_PROJECT_ROOT/smoke-repo"
stack_started=0

cleanup() {
  local status=$? out volume leftover
  trap - EXIT INT TERM
  if [ "$status" -ne 0 ] && [ "$stack_started" -eq 1 ]; then
    printf '\n--- last log lines of the smoke stack ---\n' >&2
    compose logs --no-color --tail 60 >&2 || printf '(could not read the logs)\n' >&2
  fi
  if [ -f "$VIBEAUDIT_ENV_FILE" ]; then
    if ! out="$(compose down --volumes --remove-orphans --timeout 10 2>&1)"; then
      printf '✗ 7. compose down failed:\n%s\n' "$out" >&2
      status=1
    fi
  fi
  for volume in "$VIBEAUDIT_DB_VOLUME" "$VIBEAUDIT_REDIS_VOLUME"; do
    docker volume inspect "$volume" >/dev/null 2>&1 || continue
    if ! out="$(docker volume rm "$volume" 2>&1)"; then
      printf '✗ 7. docker volume rm %s failed: %s\n' "$volume" "$out" >&2
      status=1
    fi
  done
  rm -rf "$WORK_DIR"
  leftover="$(docker volume ls -q | awk -v p="$PROJECT" 'index($0, p) > 0')"
  if [ -n "$leftover" ]; then
    printf '✗ 7. volumes left: %s\n' "$(printf '%s' "$leftover" | tr '\n' ' ')" >&2
    status=1
  else
    pass "7. down, no $PROJECT volume left, temporary directory removed"
  fi
  if [ "$status" -eq 0 ]; then
    printf 'smoke: all steps passed\n'
  else
    printf 'smoke: FAILED\n' >&2
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# --- Env file, volumes and the test repo -----------------------------------
bash "$ROOT/scripts/init-env.sh" "$FS_PROJECT_ROOT"
pass "0. init-env.sh: env file and volumes $VIBEAUDIT_DB_VOLUME, $VIBEAUDIT_REDIS_VOLUME"

# The repo has `main` checked out and a `feature` branch with one more file.
# Global hooks and commit signing stay out of it.
test_git() {
  git -C "$SOURCE_REPO" -c user.name=smoke -c user.email=smoke@example.com \
    -c commit.gpgsign=false -c core.hooksPath=/dev/null "$@"
}
mkdir -p "$SOURCE_REPO"
git -C "$SOURCE_REPO" init -q -b main
printf 'smoke test repo\n' >"$SOURCE_REPO/README.md"
test_git add README.md
test_git commit -q -m "main"
test_git checkout -q -b feature
printf 'only on feature\n' >"$SOURCE_REPO/feature.txt"
test_git add feature.txt
test_git commit -q -m "feature"
test_git checkout -q main
pass "0. test repo $SOURCE_REPO (main checked out, feature has feature.txt)"

# --- 1. Build and start -----------------------------------------------------
stack_started=1
compose up -d --build
pass "1. up -d --build"

# --- 2. Health --------------------------------------------------------------
deadline=$((SECONDS + HEALTH_TIMEOUT_S))
until curl -fs -o /dev/null "$BASE_URL/api/health"; do
  [ "$SECONDS" -lt "$deadline" ] || fail "2. $BASE_URL/api/health gave no 200 within ${HEALTH_TIMEOUT_S}s"
  sleep 3
done
pass "2. $BASE_URL/api/health → 200"

# --- 3. First account, then signup closed -----------------------------------
register() {
  curl -sS -o "$WORK_DIR/register.json" -w '%{http_code}' \
    -X POST -H 'Content-Type: application/json' \
    --data "{\"name\":\"Smoke\",\"email\":\"$1\",\"password\":\"smoke-password-123\"}" \
    "$BASE_URL/api/auth/register"
}
code="$(register smoke-admin@example.com)"
[ "$code" = 201 ] || fail "3. first POST /api/auth/register: expected 201, got $code: $(cat "$WORK_DIR/register.json")"
code="$(register smoke-second@example.com)"
if [ "$code" != 403 ] || ! grep -q SIGNUP_CLOSED "$WORK_DIR/register.json"; then
  fail "3. second POST /api/auth/register: expected 403 SIGNUP_CLOSED, got $code: $(cat "$WORK_DIR/register.json")"
fi
pass "3. POST /api/auth/register: first 201, second 403 SIGNUP_CLOSED"

# --- 4. CLIs in both images --------------------------------------------------
check_cli() {
  local service=$1 expected=$2 out
  shift 2
  out="$(compose exec -T "$service" "$@" 2>&1)" || fail "4. $service: '$*' failed: $out"
  case "$out" in
    *"$expected"*) ;;
    *) fail "4. $service: '$*' printed '$out', expected it to contain '$expected'" ;;
  esac
  pass "4. $service: $* → $(printf '%s\n' "$out" | head -n 1)"
}
claude_version="$(pinned_version @anthropic-ai/claude-code)"
codex_version="$(pinned_version @openai/codex)"
[ -n "$claude_version" ] && [ -n "$codex_version" ] || fail "4. no CLI versions in docker/agent-clis/package.json"
for service in worker web; do
  check_cli "$service" "$claude_version" claude --version
  check_cli "$service" "$codex_version" codex --version
  check_cli "$service" "ripgrep" rg --version
  check_cli "$service" "git version" git --version
done

# --- 5. Mounts: the source is read-only, the clones volume is writable --------
# The `\$VAR` paths are expanded in the container, from its own env, so they
# also prove that the env and the mounts agree.
for service in web worker; do
  if out="$(compose exec -T "$service" sh -c "touch \"\$FS_PROJECT_ROOT/.smoke-write\" 2>&1")"; then
    fail "5. $service: touch in FS_PROJECT_ROOT worked; the mount must be read-only"
  fi
  case "$out" in
    *"Read-only file system"*) ;;
    *) fail "5. $service: touch in FS_PROJECT_ROOT failed, but not as read-only: $out" ;;
  esac
  compose exec -T "$service" sh -c "touch \"\$CLONE_BASE_DIR/.smoke-write\" && rm \"\$CLONE_BASE_DIR/.smoke-write\"" ||
    fail "5. $service: CLONE_BASE_DIR is not writable"
  pass "5. $service: FS_PROJECT_ROOT read-only, CLONE_BASE_DIR writable"
done

# The worker builds the filesystem working copy (src/lib/repo/fs-working-copy.ts)
# from the read-only source, on the project branch, as uid 1001. `tsx -e` runs
# as CommonJS: require() gives the named exports, import() nests them under
# `default`.
out="$(compose exec -T -e SMOKE_SOURCE="$SOURCE_REPO" -e AUDIT_GRAPH_INDEXING_ENABLED=false worker npx tsx -e '
const { acquireProjectLock } = require("./src/lib/queue/project-lock");
const { materializeFsWorkingCopy } = require("./src/lib/repo/fs-working-copy");
async function prepare() {
  const lock = await acquireProjectLock("smoke");
  if (!lock.held) throw new Error("project lock unavailable");
  try {
    return await materializeFsWorkingCopy({
      projectId: "smoke",
      sourcePath: process.env.SMOKE_SOURCE,
      branch: "feature",
    });
  } finally {
    await lock.release();
  }
}
prepare().then((copy) => {
  process.stdout.write("\nWORKING_COPY=" + copy + "\n");
  process.exit(0);
});
' 2>&1)" || fail "5. worker: locked working copy failed: $out"
copy="$(printf '%s\n' "$out" | sed -n 's/^WORKING_COPY=//p')"
[ -n "$copy" ] || fail "5. worker: materializeFsWorkingCopy printed no path: $out"
compose exec -T worker test -f "$copy/feature.txt" ||
  fail "5. worker: the working copy $copy has no feature.txt"
copy_branch="$(compose exec -T worker git -C "$copy" rev-parse --abbrev-ref HEAD)" ||
  fail "5. worker: git rev-parse failed in the working copy $copy"
[ "$copy_branch" = feature ] || fail "5. worker: the working copy is on '$copy_branch', expected feature"
compose exec -T web test -f "$copy/feature.txt" ||
  fail "5. web: the working copy $copy is not visible (clones volume not shared)"
[ -z "$(git -C "$SOURCE_REPO" status --porcelain)" ] || fail "5. the source repo has changes after the copy"
[ "$(git -C "$SOURCE_REPO" rev-parse --abbrev-ref HEAD)" = main ] || fail "5. the source repo left main"
[ ! -e "$SOURCE_REPO/.audit-graph" ] || fail "5. the source repo has an .audit-graph directory"
pass "5. working copy $copy on feature, seen by web; source unchanged on main"

# The standalone web image must be able to take the same SQLite lock after
# the worker releases it. Check the existing file before SQLite can create it.
compose exec -T web node -e '
const key = require("node:crypto").createHash("sha256").update("smoke").digest("hex");
const path = require("node:path").join(process.env.CLONE_BASE_DIR, ".locks", key);
require("node:fs").statSync(path);
const file = new (require("node:sqlite").DatabaseSync)(path, { timeout: 0 });
try { file.exec("BEGIN IMMEDIATE"); } finally { file.close(); }
' || fail "5. web: cannot take the checkout lock released by the worker"
pass "5. worker and web share a checkout lock with graph indexing off"

# --- 6. CLI login directories ---------------------------------------------------
for service in worker web; do
  compose exec -T "$service" sh -c "test -w \"\$CLAUDE_CONFIG_DIR\" && test -w \"\$CODEX_HOME\"" ||
    fail "6. $service: CLAUDE_CONFIG_DIR or CODEX_HOME is not writable"
  pass "6. $service: CLAUDE_CONFIG_DIR and CODEX_HOME writable"
done

# --- 6a. Image contents -------------------------------------------------------
# No env file from the build context lands in an image. find runs as root with
# all capabilities (the services drop them), so it can read every directory,
# and its exit code says whether the whole search ran.
for service in web worker; do
  out="$(compose exec -T --privileged -u root "$service" find / -xdev -name ".env*" -not -path "*/node_modules/*")" ||
    fail "6a. $service: the search for .env files failed: $out"
  [ -z "$out" ] || fail "6a. $service: env files in the image: $(printf '%s' "$out" | tr '\n' ' ')"
  pass "6a. $service: no .env file outside node_modules"
done

# The worker has the production dependencies only, and tsx among them.
compose exec -T worker test ! -e node_modules/vitest ||
  fail "6a. worker: node_modules/vitest is in the image; the worker must get the production dependencies only"
compose exec -T worker test -d node_modules/tsx || fail "6a. worker: node_modules/tsx is missing"
pass "6a. worker: node_modules has tsx and no vitest"

# The production dependencies are enough at runtime: the Prisma client and its
# pg adapter load and query the database.
out="$(compose exec -T worker npx tsx -e '
const { prisma } = require("./src/lib/prisma");
prisma.$queryRaw`SELECT 1`.then(async () => {
  await prisma.$disconnect();
  process.stdout.write("\nPRISMA_QUERY=ok\n");
  process.exit(0);
});
' 2>&1)" || fail "6a. worker: SELECT 1 through src/lib/prisma failed: $out"
case "$out" in
  *"PRISMA_QUERY=ok"*) ;;
  *) fail "6a. worker: SELECT 1 through src/lib/prisma printed no result: $out" ;;
esac
pass "6a. worker: tsx loads src/lib/prisma and runs SELECT 1"

# The migrate container ran as the node user and exited 0. Web started after it
# (depends_on: service_completed_successfully), so step 2 already needed that.
migrate_id="$(compose ps -a -q migrate)" || fail "6a. migrate: compose ps failed"
[ -n "$migrate_id" ] || fail "6a. migrate: no container"
migrate_state="$(docker inspect --format '{{.State.ExitCode}} {{.Config.User}}' "$migrate_id")" ||
  fail "6a. migrate: docker inspect failed"
[ "$migrate_state" = "0 node" ] ||
  fail "6a. migrate: exit code and user are '$migrate_state', expected '0 node'"
pass "6a. migrate: exited 0 as the node user"

# --- 6b. Redis password and capabilities ----------------------------------------
# Redis gets its password as a config line on stdin, not as an argument. The
# value comes from the smoke env file (init-env.sh writes KEY="value"); it stays
# in a variable and no message prints it.
redis_password="$(sed -n 's/^REDIS_PASSWORD="\(.*\)"$/\1/p' "$VIBEAUDIT_ENV_FILE")"
[ -n "$redis_password" ] || fail "6b. the smoke env file has no REDIS_PASSWORD line"
has_redis_password() {
  case "$1" in
    *"$redis_password"*) return 0 ;;
    *) return 1 ;;
  esac
}

# Redis is PID 1, so it gets the stop signal, and the image's entrypoint
# switched it from root to the redis user.
out="$(compose exec -T redis cat /proc/1/comm)" || fail "6b. redis: cannot read /proc/1/comm"
[ "$out" = redis-server ] || fail "6b. redis: PID 1 is '$out', expected redis-server"
uid_line="$(compose exec -T redis grep '^Uid:' /proc/1/status)" || fail "6b. redis: cannot read /proc/1/status"
read -r _ uid_real uid_effective uid_saved uid_fs <<<"$uid_line"
for uid in "$uid_real" "$uid_effective" "$uid_saved" "$uid_fs"; do
  [ -n "$uid" ] && [ "$uid" != 0 ] || fail "6b. redis: PID 1 has '$uid_line', expected no uid 0"
done
pass "6b. redis: PID 1 is redis-server, uid $uid_real"

# The password is not in the arguments of PID 1, nor in the container's command.
out="$(compose exec -T redis cat /proc/1/cmdline | tr '\0' ' ')" || fail "6b. redis: cannot read /proc/1/cmdline"
if has_redis_password "$out"; then
  fail "6b. redis: /proc/1/cmdline contains the password"
fi
redis_id="$(compose ps -q redis)" || fail "6b. redis: compose ps failed"
[ -n "$redis_id" ] || fail "6b. redis: no container"
out="$(docker inspect --format '{{json .Config.Cmd}} {{json .Config.Entrypoint}}' "$redis_id")" ||
  fail "6b. redis: docker inspect failed"
if has_redis_password "$out"; then
  fail "6b. redis: Config.Cmd or Config.Entrypoint contains the password"
fi
pass "6b. redis: the password is not in /proc/1/cmdline, Config.Cmd or Config.Entrypoint"

# The password is set: redis-cli authenticates with REDISCLI_AUTH, and a client
# without it is refused. The reply, not redis-cli's exit code, is the check.
out="$(compose exec -T redis redis-cli ping 2>&1)" || fail "6b. redis: redis-cli ping failed: $out"
[ "$out" = PONG ] || fail "6b. redis: redis-cli ping printed '$out', expected PONG"
out="$(compose exec -T redis sh -c 'unset REDISCLI_AUTH; redis-cli ping 2>&1 || true')" ||
  fail "6b. redis: compose exec failed: $out"
case "$out" in
  *NOAUTH*) ;;
  *) fail "6b. redis: redis-cli ping without the password printed '$out', expected NOAUTH" ;;
esac
pass "6b. redis: redis-cli ping → PONG with REDISCLI_AUTH, NOAUTH without it"

# Every container drops all capabilities and runs with no-new-privileges.
# migrate has exited, so `ps -a` finds it.
for service in db redis migrate web worker; do
  id="$(compose ps -a -q "$service")" || fail "6b. $service: compose ps failed"
  [ -n "$id" ] || fail "6b. $service: no container"
  out="$(docker inspect --format '{{json .HostConfig.CapDrop}} {{json .HostConfig.SecurityOpt}} {{json .HostConfig.CapAdd}}' "$id")" ||
    fail "6b. $service: docker inspect failed"
  case "$out" in
    *'"ALL"'*'"no-new-privileges:true"'*) ;;
    *) fail "6b. $service: CapDrop, SecurityOpt and CapAdd are $out, expected ALL and no-new-privileges:true" ;;
  esac
  pass "6b. $service: CapDrop, SecurityOpt, CapAdd = $out"
done

# --- 7. Cleanup: the EXIT trap ------------------------------------------------
