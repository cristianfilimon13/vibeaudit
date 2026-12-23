#!/usr/bin/env bash
# Smoke test for `## Back up and restore` in SELF-HOSTING.md, on a real Postgres.
#
#   bash scripts/smoke-backup-restore.sh
#
# It runs the bash blocks of that section as the doc has them, from a temporary
# git checkout that stands in for the operator's. Only the `db` service of
# docker-compose.prod.yml starts, as its own Compose project
# (vibeaudit-oss-backup-smoke, its own volumes and env file), so it never
# touches a real instance and builds no image. web and worker do not run, so
# the `stop` of the restore block has nothing to stop. Pass or fail, it removes
# the containers, the volumes and the temporary directory at the end.
#
# The blocks call `docker compose -f docker-compose.prod.yml`. Here `docker` is
# a shell function that runs the same command on this project, with --env-file
# and the absolute path of the compose file. It refuses any other docker call.
#
# Not run here: the block that checks out the release of the dump and starts
# the stack, because it builds every image.
# tests/integration/scripts/backup-runbook.test.ts runs every block, that one
# too, against stubs.
#
# SMOKE_RUNBOOK names another copy of the doc to read (default:
# SELF-HOSTING.md in the repo root), for example one with a planted defect.

set -euo pipefail
umask 022
# A git environment from a hook would point the checkout's git at another repo.
unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE

ROOT="$(CDPATH='' cd -- "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT="vibeaudit-oss-backup-smoke"
RUNBOOK="${SMOKE_RUNBOOK:-$ROOT/SELF-HOSTING.md}"
SECTION="## Back up and restore"
# The file name that the restore block of the doc reads.
EXAMPLE_DUMP="vibeaudit-2026-01-31.dump"

export COMPOSE_PROJECT_NAME="$PROJECT"
export VIBEAUDIT_DB_VOLUME="${PROJECT}_data"
export VIBEAUDIT_REDIS_VOLUME="${PROJECT}_redis"

pass() { printf '✓ %s\n' "$*"; }
fail() {
  printf '✗ %s\n' "$*" >&2
  exit 1
}

compose() {
  docker compose -p "$PROJECT" --env-file "$VIBEAUDIT_ENV_FILE" \
    -f "$ROOT/docker-compose.prod.yml" "$@"
}

# --- 0. Preconditions: nothing left from an earlier run ---------------------
for tool in docker git awk; do
  command -v "$tool" >/dev/null 2>&1 || fail "0. $tool is required"
done
leftover_volumes="$(docker volume ls -q | awk -v p="$PROJECT" 'index($0, p) > 0')"
if [ -n "$leftover_volumes" ]; then
  leftover_volumes="$(printf '%s' "$leftover_volumes" | tr '\n' ' ')"
  fail "0. volumes left by an earlier run: $leftover_volumes — remove them with: docker volume rm $leftover_volumes"
fi
if [ -n "$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT")" ]; then
  fail "0. containers of project $PROJECT exist — remove them with: docker compose -p $PROJECT down"
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/vibeaudit-backup-smoke.XXXXXX")"
export VIBEAUDIT_ENV_FILE="$WORK_DIR/smoke.env"
export FS_PROJECT_ROOT="$WORK_DIR/projects"
CHECKOUT="$WORK_DIR/checkout"
STDERR_LOG="$WORK_DIR/stderr.log"
db_started=0

cleanup() {
  local status=$? out volume leftover
  trap - EXIT INT TERM
  if [ "$status" -ne 0 ] && [ "$db_started" -eq 1 ]; then
    printf '\n--- last log lines of db ---\n' >&2
    compose logs --no-color --tail 40 db >&2 || printf '(could not read the logs)\n' >&2
  fi
  if [ -f "$VIBEAUDIT_ENV_FILE" ]; then
    if ! out="$(compose down --volumes --remove-orphans --timeout 10 2>&1)"; then
      printf '✗ 8. compose down failed:\n%s\n' "$out" >&2
      status=1
    fi
  fi
  for volume in "$VIBEAUDIT_DB_VOLUME" "$VIBEAUDIT_REDIS_VOLUME"; do
    docker volume inspect "$volume" >/dev/null 2>&1 || continue
    if ! out="$(docker volume rm "$volume" 2>&1)"; then
      printf '✗ 8. docker volume rm %s failed: %s\n' "$volume" "$out" >&2
      status=1
    fi
  done
  rm -rf "$WORK_DIR"
  leftover="$(docker volume ls -q | awk -v p="$PROJECT" 'index($0, p) > 0')"
  if [ -n "$leftover" ]; then
    printf '✗ 8. volumes left: %s\n' "$(printf '%s' "$leftover" | tr '\n' ' ')" >&2
    status=1
  else
    pass "8. down, no $PROJECT volume left, temporary directory removed"
  fi
  if [ "$status" -eq 0 ]; then
    printf 'smoke-backup-restore: all steps passed\n'
  else
    printf 'smoke-backup-restore: FAILED\n' >&2
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# The first bash block of the section whose text contains $1, without its fences.
runbook_block() {
  awk -v section="$SECTION" -v needle="$1" '
    /^## / { in_section = ($0 == section); next }
    !in_section { next }
    /^```bash$/ { in_block = 1; block = ""; next }
    in_block && /^```$/ {
      in_block = 0
      if (!found && index(block, needle) > 0) { printf "%s", block; found = 1 }
      next
    }
    in_block { block = block $0 "\n" }
  ' "$RUNBOOK"
}

# The `docker` the blocks see: the same compose command, on this project. The
# single quotes are on purpose: the bash that runs the block expands it.
DOCKER_FUNCTION='docker() {
  if [ "$#" -ge 3 ] && [ "$1" = compose ] && [ "$2" = -f ] && [ "$3" = docker-compose.prod.yml ]; then
    shift 3
    command docker compose -p "$SMOKE_PROJECT" --env-file "$VIBEAUDIT_ENV_FILE" -f "$SMOKE_ROOT/docker-compose.prod.yml" "$@"
  else
    printf "unexpected docker call: docker %s\n" "$*" >&2
    return 97
  fi
}'

# Runs the block of the doc that contains $1 in bash, in the checkout, from a
# shell with umask 022, then the shell command $2. Its stderr goes to
# $STDERR_LOG.
run_block() {
  local block
  block="$(runbook_block "$1")"
  [ -n "$block" ] || fail "no bash block with \"$1\" in \"$SECTION\" of $RUNBOOK"
  (
    cd "$CHECKOUT"
    SMOKE_PROJECT="$PROJECT" SMOKE_ROOT="$ROOT" bash -c "umask 022
$DOCKER_FUNCTION
$block
${2:-}"
  ) 2>"$STDERR_LOG"
}

# Runs the restore block. Prints the exit code that its `echo $?` prints.
restore() {
  local out
  out="$(run_block "dropdb")" || fail "$1: the restore block did not run to its echo: $(cat "$STDERR_LOG")"
  printf '%s\n' "$out" | tail -n 1
}

sql() {
  compose exec -T db psql -U vibeaudit -d vibeaudit -AtX -v ON_ERROR_STOP=1 -c "$1"
}
rows() { sql "SELECT string_agg(id || ':' || label, ',' ORDER BY id) FROM smoke_rows"; }

expect_rows() {
  local step="$1" want="$2" got
  got="$(rows)" || fail "$step: could not read smoke_rows"
  [ "$got" = "$want" ] || fail "$step: rows are \"$got\", expected \"$want\""
}

# --- 0. Env file, volumes and the operator's checkout -----------------------
mkdir -p "$FS_PROJECT_ROOT" "$CHECKOUT"
bash "$ROOT/scripts/init-env.sh" "$FS_PROJECT_ROOT"
pass "0. init-env.sh: env file and volumes $VIBEAUDIT_DB_VOLUME, $VIBEAUDIT_REDIS_VOLUME"

git -C "$CHECKOUT" init -q -b main
git -C "$CHECKOUT" -c user.name=smoke -c user.email=smoke@example.com \
  -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -q --allow-empty -m "release"
printf 'KEY=value\n' >"$CHECKOUT/.env.production"
chmod 600 "$CHECKOUT/.env.production"
pass "0. checkout $CHECKOUT with one commit and an env file"

# --- 1. Postgres with known rows --------------------------------------------
db_started=1
compose up -d --wait --wait-timeout 120 db >/dev/null 2>"$STDERR_LOG" ||
  fail "1. db did not become healthy: $(cat "$STDERR_LOG")"
sql "CREATE TABLE smoke_rows (id integer PRIMARY KEY, label text NOT NULL);
     INSERT INTO smoke_rows VALUES (1, 'one'), (2, 'two'), (3, 'three');" >/dev/null
expect_rows "1" "1:one,2:two,3:three"
pass "1. db healthy, smoke_rows has 1:one,2:two,3:three"

# --- 2. The backup block ----------------------------------------------------
out="$(run_block "pg_dump" "umask")" || fail "2. the backup block failed: $(cat "$STDERR_LOG")"
[ "$(printf '%s\n' "$out" | tail -n 1)" = "0022" ] ||
  fail "2. the umask of the shell changed: $(printf '%s\n' "$out" | tail -n 1)"
dumps=("$CHECKOUT"/vibeaudit-*.dump)
[ "${#dumps[@]}" -eq 1 ] && [ -f "${dumps[0]}" ] || fail "2. expected one vibeaudit-*.dump, found: ${dumps[*]}"
DUMP="${dumps[0]}"
[ "$(head -c 5 "$DUMP")" = "PGDMP" ] || fail "2. $DUMP is not a pg_dump custom archive"
[ -n "$(find "$DUMP" -prune -perm 0600)" ] || fail "2. $DUMP is not mode 600"
[ "$(cat "${DUMP%.dump}.commit")" = "$(git -C "$CHECKOUT" rev-parse HEAD)" ] ||
  fail "2. ${DUMP%.dump}.commit does not name the commit of the checkout"
cmp -s "$CHECKOUT/.env.production" "$CHECKOUT/.env.production.backup" ||
  fail "2. the env file backup differs from the env file"
pass "2. backup: $(basename "$DUMP") mode 600, its .commit names HEAD, env file copied, umask still 0022"

# --- 3. Data changes after the backup ---------------------------------------
sql "INSERT INTO smoke_rows VALUES (4, 'after the backup'); DELETE FROM smoke_rows WHERE id = 1;" >/dev/null
expect_rows "3" "2:two,3:three,4:after the backup"
pass "3. after the backup: row 1 deleted, row 4 added"

# --- 4. A short dump stops the restore before anything is deleted ----------
size="$(wc -c <"$DUMP" | tr -d ' ')"
head -c "$((size / 2))" "$DUMP" >"$CHECKOUT/$EXAMPLE_DUMP"
code="$(restore "4")"
[ "$code" != "0" ] || fail "4. the restore of a short dump printed 0"
expect_rows "4" "2:two,3:three,4:after the backup"
pass "4. short dump: the block printed $code, the data is unchanged"

# --- 5. A missing dump stops the restore before anything is deleted ---------
rm -f "$CHECKOUT/$EXAMPLE_DUMP"
code="$(restore "5")"
[ "$code" != "0" ] || fail "5. the restore without a dump printed 0"
expect_rows "5" "2:two,3:three,4:after the backup"
pass "5. missing dump: the block printed $code, the data is unchanged"

# --- 6. The restore brings back the data of the backup ----------------------
cp -p "$DUMP" "$CHECKOUT/$EXAMPLE_DUMP"
code="$(restore "6")"
[ "$code" = "0" ] || fail "6. the restore printed $code: $(cat "$STDERR_LOG")"
expect_rows "6" "1:one,2:two,3:three"
owners="$(sql "SELECT pg_get_userbyid(d.datdba) || ',' || t.tableowner
               FROM pg_database d, pg_tables t
               WHERE d.datname = 'vibeaudit' AND t.tablename = 'smoke_rows'")"
[ "$owners" = "vibeaudit,vibeaudit" ] || fail "6. database and table owners are $owners"
pass "6. restore: the block printed 0, smoke_rows is 1:one,2:two,3:three, owner vibeaudit"

# --- 7. With no database (createdb failed), the same block restores ---------
compose exec -T db dropdb -U vibeaudit vibeaudit
code="$(restore "7")"
[ "$code" = "0" ] || fail "7. the restore without a database printed $code: $(cat "$STDERR_LOG")"
expect_rows "7" "1:one,2:two,3:three"
pass "7. no database: the block printed 0, smoke_rows is 1:one,2:two,3:three"

# --- 8. Cleanup: the EXIT trap ----------------------------------------------
