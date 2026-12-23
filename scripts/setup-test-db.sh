#!/usr/bin/env bash
set -euo pipefail

if [ -f .env ]; then
  set -a
  . ./.env
  set +a
fi

: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required. Start from .env or export it before running test:db.}"

DB_HOST="${POSTGRES_HOST:-127.0.0.1}"
DB_PORT="${POSTGRES_PORT:-5448}"
DB_USER="${POSTGRES_USER:-vibeaudit}"
TEST_DB_NAME="${TEST_DB_NAME:-vibeaudit_test}"
DB_CONTAINER="${DB_CONTAINER:-vibeaudit-oss-db}"
export TEST_DATABASE_URL="${TEST_DATABASE_URL:-postgresql://${DB_USER}:${POSTGRES_PASSWORD}@${DB_HOST}:${DB_PORT}/${TEST_DB_NAME}}"

psql_cmd() {
  local database="$1"
  shift

  if command -v psql >/dev/null 2>&1; then
    PGPASSWORD="${POSTGRES_PASSWORD}" psql -h "${DB_HOST}" -p "${DB_PORT}" -U "${DB_USER}" -d "${database}" "$@"
    return
  fi

  if command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' | grep -qx "${DB_CONTAINER}"; then
    docker exec -e PGPASSWORD="${POSTGRES_PASSWORD}" "${DB_CONTAINER}" \
      psql -h 127.0.0.1 -p 5432 -U "${DB_USER}" -d "${database}" "$@"
    return
  fi

  echo "psql is required to bootstrap ${TEST_DB_NAME}. Install PostgreSQL client tools or run the ${DB_CONTAINER} container." >&2
  exit 1
}

quote_database_name() {
  printf '"%s"' "${1//\"/\"\"}"
}

echo "==> Ensuring ${TEST_DB_NAME} exists on ${DB_HOST}:${DB_PORT}..."
psql_cmd postgres -tc "SELECT 1 FROM pg_database WHERE datname='${TEST_DB_NAME}'" | grep -q 1 || \
  psql_cmd postgres -c "CREATE DATABASE $(quote_database_name "${TEST_DB_NAME}");"

echo "==> Running migrations against ${TEST_DB_NAME}..."
DATABASE_URL="${TEST_DATABASE_URL}" npx prisma migrate deploy
