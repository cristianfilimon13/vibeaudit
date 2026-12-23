#!/usr/bin/env bash
set -euo pipefail

if [ -f .env ]; then
  set -a
  . ./.env
  set +a
fi

: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required. Export it or load .env before running test:migrate-check.}"

DB_HOST="${POSTGRES_HOST:-127.0.0.1}"
DB_PORT="${POSTGRES_PORT:-5448}"
DB_USER="${POSTGRES_USER:-vibeaudit}"
TEST_DB_NAME="${TEST_DB_NAME:-vibeaudit_test}"
DB_CONTAINER="${DB_CONTAINER:-vibeaudit-oss-db}"
export TEST_DATABASE_URL="${TEST_DATABASE_URL:-postgresql://${DB_USER}:${POSTGRES_PASSWORD}@${DB_HOST}:${DB_PORT}/${TEST_DB_NAME}}"
MIGRATE_CHECK_DB_NAME="${MIGRATE_CHECK_DB_NAME:-${TEST_DB_NAME}_migrate_check_$(date +%s)_$$}"

# The script drops this database before it creates it and again on exit.
# Only a throwaway name may reach DROP DATABASE: it carries the marker, and it
# fits in 63 bytes, so Postgres does not truncate it to the name of another
# database. The check runs before the first psql or docker call and before
# the EXIT trap, so a refused name drops nothing.
case "${MIGRATE_CHECK_DB_NAME}" in
  *_migrate_check_*) ;;
  *)
    echo "MIGRATE_CHECK_DB_NAME must contain _migrate_check_ (got: ${MIGRATE_CHECK_DB_NAME}). Refusing to drop it." >&2
    exit 1
    ;;
esac
migrate_check_db_name_bytes="$(printf %s "${MIGRATE_CHECK_DB_NAME}" | wc -c)"
if [ "$((migrate_check_db_name_bytes))" -gt 63 ]; then
  echo "MIGRATE_CHECK_DB_NAME must be at most 63 bytes, the Postgres identifier limit (got $((migrate_check_db_name_bytes)) bytes: ${MIGRATE_CHECK_DB_NAME}). Use a shorter TEST_DB_NAME or MIGRATE_CHECK_DB_NAME." >&2
  exit 1
fi

MIGRATE_CHECK_DATABASE_URL="postgresql://${DB_USER}:${POSTGRES_PASSWORD}@${DB_HOST}:${DB_PORT}/${MIGRATE_CHECK_DB_NAME}"

psql_cmd() {
  local database="$1"
  shift

  if command -v psql >/dev/null 2>&1; then
    PGPASSWORD="${POSTGRES_PASSWORD}" psql -h "${DB_HOST}" -p "${DB_PORT}" -U "${DB_USER}" -d "${database}" "$@"
    return
  fi

  if command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' | grep -qx "${DB_CONTAINER}"; then
    # `-e PGPASSWORD` without a value copies the variable from this
    # process's environment, so the password stays out of argv.
    PGPASSWORD="${POSTGRES_PASSWORD}" docker exec -e PGPASSWORD "${DB_CONTAINER}" \
      psql -h 127.0.0.1 -p 5432 -U "${DB_USER}" -d "${database}" "$@"
    return
  fi

  echo "psql is required for migration checks. Install PostgreSQL client tools or run the ${DB_CONTAINER} container." >&2
  exit 1
}

quote_database_name() {
  printf '"%s"' "${1//\"/\"\"}"
}

drop_migrate_check_db() {
  local quoted_db_name
  quoted_db_name="$(quote_database_name "${MIGRATE_CHECK_DB_NAME}")"
  psql_cmd postgres -c "DROP DATABASE IF EXISTS ${quoted_db_name};" >/dev/null 2>&1 || true
}

if ! psql_cmd postgres -c "SELECT 1;" >/dev/null 2>&1; then
  echo "Cannot connect to postgres on ${DB_HOST}:${DB_PORT}." >&2
  echo "Start Postgres with docker compose up -d, then rerun npm run test:migrate-check." >&2
  exit 1
fi

trap drop_migrate_check_db EXIT

echo "==> Creating fresh migration check database ${MIGRATE_CHECK_DB_NAME}..."
drop_migrate_check_db
psql_cmd postgres -c "CREATE DATABASE $(quote_database_name "${MIGRATE_CHECK_DB_NAME}");"

echo "==> Running migrate deploy against ${MIGRATE_CHECK_DB_NAME}..."
DATABASE_URL="${MIGRATE_CHECK_DATABASE_URL}" npx prisma migrate deploy

echo "==> Checking for schema drift..."
DATABASE_URL="${MIGRATE_CHECK_DATABASE_URL}" npx prisma migrate diff \
  --from-config-datasource \
  --to-schema prisma/schema.prisma \
  --exit-code

echo "==> Migration check passed -- no drift detected."
