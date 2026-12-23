#!/usr/bin/env bash
# Prepares the self-hosted stack (docker-compose.prod.yml): writes
# .env.production from .env.example with fresh secrets, and creates the two
# external Docker volumes (Postgres, Redis).
#
# Idempotent. When .env.production exists, the script leaves it as it is
# (pass --force to replace it) and only checks the volumes. Secret values are
# never printed.

set -euo pipefail

ROOT="$(CDPATH='' cd -- "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEMPLATE="$ROOT/.env.example"
ENV_FILE="${VIBEAUDIT_ENV_FILE:-$ROOT/.env.production}"
# Compose resolves a relative env-file path from the repo root; so does this.
case "$ENV_FILE" in
  /*) ;;
  *) ENV_FILE="$ROOT/$ENV_FILE" ;;
esac

usage() {
  cat <<'EOF'
Usage: scripts/init-env.sh [FS_PROJECT_ROOT] [--force]

  FS_PROJECT_ROOT  Host directory that holds the repos to audit. Default:
                   $HOME/code, created if missing. web and worker mount it
                   read-only at the same path.
  --force          Replace an existing .env.production with new secrets. The
                   old file is kept as a backup next to it, and its
                   FS_PROJECT_ROOT, port, bind address, app URL and volume
                   names carry over unless the shell or the argument sets them.
                   Without --force, the existing file decides the volume
                   names: a different VIBEAUDIT_DB_VOLUME or
                   VIBEAUDIT_REDIS_VOLUME in the shell is an error.

Environment (optional):
  VIBEAUDIT_ENV_FILE      file to write (default: .env.production in the repo root)
  VIBEAUDIT_PORT          published web port (default: 3135), also used for AUTH_URL
  VIBEAUDIT_BIND          address the web port binds to (default: 127.0.0.1)
  VIBEAUDIT_DB_VOLUME     Postgres volume (default: vibeaudit-selfhost_data)
  VIBEAUDIT_REDIS_VOLUME  Redis volume (default: vibeaudit-selfhost_redis)
EOF
}

# Default volume names of the self-hosted stack. They differ from the dev stack's
# (vibeaudit-oss_*), so the two never share a database. Keep them equal to the
# defaults in docker-compose.prod.services.yml.
DEFAULT_DB_VOLUME="vibeaudit-selfhost_data"
DEFAULT_REDIS_VOLUME="vibeaudit-selfhost_redis"

info() { printf 'init-env: %s\n' "$*"; }
die() {
  printf 'init-env: %s\n' "$*" >&2
  exit 1
}

force=0
fs_root=""
for arg in "$@"; do
  case "$arg" in
    --force) force=1 ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*) die "unknown option: $arg (see --help)" ;;
    *)
      [ -z "$fs_root" ] || die "pass only one FS_PROJECT_ROOT"
      fs_root="$arg"
      ;;
  esac
done

command -v openssl >/dev/null 2>&1 || die "openssl is required"
command -v docker >/dev/null 2>&1 || die "docker is required"

# Prints the value of KEY from FILE, or nothing. Reads it as Compose does: the
# last KEY= line wins, an `export ` prefix is allowed, and one pair of double
# or single quotes is stripped.
read_key() {
  local file=$1 key=$2
  [ -f "$file" ] || return 0
  KEY="$key" awk -v q="'" '
    BEGIN { key = ENVIRON["KEY"] }
    {
      line = $0
      sub(/^export[ \t]+/, "", line)
    }
    index(line, key "=") == 1 {
      value = substr(line, length(key) + 2)
      found = 1
    }
    END {
      if (!found) exit
      if (length(value) >= 2 && (value ~ /^".*"$/ || value ~ ("^" q ".*" q "$"))) {
        value = substr(value, 2, length(value) - 2)
      }
      print value
    }
  ' "$file"
}

# FS_PROJECT_ROOT is bind-mounted read-only at the same path in web and worker.
# Stops on a root that would hide an image path there: one at or above it, or
# one inside the app, the system dirs or the CLI volumes.
reject_shadowing_root() {
  local root=${1%/} path
  for path in /app /tmp /home/vibeaudit /var/lib/vibeaudit /usr /bin /sbin /lib /etc; do
    case "$path/" in
      "$root"/*) die "FS_PROJECT_ROOT=$1 would hide $path in the containers. Pick a folder of your own, such as \$HOME/code." ;;
    esac
  done
  for path in /app /home/vibeaudit /var/lib/vibeaudit /usr /bin /sbin /lib /etc; do
    case "$root/" in
      "$path"/*) die "FS_PROJECT_ROOT=$1 would hide part of $path in the containers. Pick a folder of your own, such as \$HOME/code." ;;
    esac
  done
}

# Sets KEY="VALUE" in FILE: replaces the first KEY= line, drops any later
# duplicate, appends the key when the template does not have it.
set_key() {
  local file=$1 key=$2 value=$3 tmp
  tmp="$(mktemp "$file.XXXXXX")"
  KEY="$key" VALUE="$value" awk '
    BEGIN { key = ENVIRON["KEY"]; line = key "=\"" ENVIRON["VALUE"] "\"" }
    index($0, key "=") == 1 {
      if (!done) print line
      done = 1
      next
    }
    { print }
    END { if (!done) print line }
  ' "$file" >"$tmp"
  mv "$tmp" "$file"
}

ensure_volume() {
  local name=$1
  if docker volume inspect "$name" >/dev/null 2>&1; then
    info "volume $name: exists"
  else
    docker volume create "$name" >/dev/null
    info "volume $name: created"
  fi
}

# The draft file while write_env_file builds it (global, for the EXIT trap).
draft=""

write_env_file() {
  local port bind app_url public_url backup
  # The shell wins, then the value in the file --force replaces, then the
  # default.
  port="${VIBEAUDIT_PORT:-$(read_key "$ENV_FILE" VIBEAUDIT_PORT)}"
  port="${port:-3135}"
  bind="${VIBEAUDIT_BIND:-$(read_key "$ENV_FILE" VIBEAUDIT_BIND)}"
  bind="${bind:-127.0.0.1}"
  case "$port" in
    '' | *[!0-9]*) die "VIBEAUDIT_PORT must be a number, got: $port" ;;
  esac
  # A port set in the shell moves the app URL with it. Otherwise the old
  # file's URLs stay, a public URL set by hand included.
  if [ -n "${VIBEAUDIT_PORT:-}" ]; then
    app_url="http://localhost:$port"
    public_url="$app_url"
  else
    app_url="$(read_key "$ENV_FILE" AUTH_URL)"
    app_url="${app_url:-http://localhost:$port}"
    public_url="$(read_key "$ENV_FILE" NEXT_PUBLIC_APP_URL)"
    public_url="${public_url:-$app_url}"
  fi

  # The argument wins, then the value in the file --force replaces, then the
  # default.
  fs_root="${fs_root:-$(read_key "$ENV_FILE" FS_PROJECT_ROOT)}"
  fs_root="${fs_root:-$HOME/code}"
  case "$fs_root" in
    /*) ;;
    *) fs_root="$PWD/$fs_root" ;;
  esac
  # The value goes into a double-quoted env-file entry, where Compose expands
  # `$` and a quote or backslash ends or escapes the value.
  case "$fs_root" in
    *[\"\$\`\\]* | *$'\n'*) die "FS_PROJECT_ROOT must not contain \", \$, \`, \\ or a newline" ;;
  esac
  reject_shadowing_root "$fs_root"
  mkdir -p "$fs_root"
  fs_root="$(CDPATH='' cd -- "$fs_root" && pwd)"
  reject_shadowing_root "$fs_root"

  [ -f "$TEMPLATE" ] || die "missing template: $TEMPLATE"

  # Built in a 0600 draft and moved into place at the end, so a failed run
  # leaves no half-written file for the next run to keep.
  draft="$(mktemp "$ENV_FILE.XXXXXX")"
  trap 'rm -f "$draft"' EXIT
  cat "$TEMPLATE" >"$draft"

  # Plain assignments, so `set -e` stops the script when openssl fails (an
  # argument like "$(openssl …)" would hide its exit status).
  local postgres_password redis_password auth_secret queue_secret github_key anthropic_key
  postgres_password="$(openssl rand -hex 24)"
  redis_password="$(openssl rand -hex 24)"
  auth_secret="$(openssl rand -base64 32)"
  queue_secret="$(openssl rand -base64 32)"
  github_key="$(openssl rand -hex 32)"
  anthropic_key="$(openssl rand -hex 32)"

  set_key "$draft" NODE_ENV "production"
  set_key "$draft" AUTH_SECRET "$auth_secret"
  set_key "$draft" AUTH_URL "$app_url"
  set_key "$draft" NEXT_PUBLIC_APP_URL "$public_url"
  set_key "$draft" QUEUE_SIGNING_SECRET "$queue_secret"
  set_key "$draft" QUEUE_SIGNING_ENFORCE "true"
  # Hex passwords: they sit inside the connection URLs, with no escaping.
  # The hosts are the compose service names.
  set_key "$draft" POSTGRES_PASSWORD "$postgres_password"
  set_key "$draft" DATABASE_URL "postgresql://vibeaudit:$postgres_password@db:5432/vibeaudit?schema=public"
  set_key "$draft" REDIS_PASSWORD "$redis_password"
  set_key "$draft" REDIS_URL "redis://:$redis_password@redis:6379"
  # Without these keys, saving a GitHub PAT or an Anthropic API key fails.
  set_key "$draft" GITHUB_TOKEN_ENCRYPTION_KEY "$github_key"
  set_key "$draft" ANTHROPIC_KEY_ENCRYPTION_KEY "$anthropic_key"
  set_key "$draft" LOG_LEVEL "info"
  set_key "$draft" ALLOW_FILESYSTEM_PROJECTS "true"
  set_key "$draft" FS_PROJECT_ROOT "$fs_root"
  # Read by docker-compose.prod.yml for the published port and the volumes.
  set_key "$draft" VIBEAUDIT_BIND "$bind"
  set_key "$draft" VIBEAUDIT_PORT "$port"
  set_key "$draft" VIBEAUDIT_DB_VOLUME "$db_volume"
  set_key "$draft" VIBEAUDIT_REDIS_VOLUME "$redis_volume"

  backup=""
  if [ -f "$ENV_FILE" ]; then
    backup="$ENV_FILE.bak-$(date +%Y%m%d%H%M%S)"
    cp -p "$ENV_FILE" "$backup"
    info "old file kept as $backup"
  fi
  # A volume from an earlier install keeps the Postgres password it was
  # created with.
  if docker volume inspect "$db_volume" >/dev/null 2>&1; then
    if [ -n "$backup" ]; then
      info "warning: volume $db_volume already exists. Postgres keeps the password it was created with, so the new DATABASE_URL will not log in. Restore the backup, or remove the volume to start empty."
    else
      info "warning: volume $db_volume already exists. Postgres keeps the password it was created with, so the new DATABASE_URL will not log in. Remove the volume to start empty, or re-run with VIBEAUDIT_DB_VOLUME=<other name> and --force."
    fi
  fi
  mv "$draft" "$ENV_FILE"
  trap - EXIT

  info "wrote $ENV_FILE (mode 600)"
  info "  generated: AUTH_SECRET QUEUE_SIGNING_SECRET POSTGRES_PASSWORD REDIS_PASSWORD GITHUB_TOKEN_ENCRYPTION_KEY ANTHROPIC_KEY_ENCRYPTION_KEY"
  if [ "$public_url" = "$app_url" ]; then
    info "  app URL: $app_url (AUTH_URL, NEXT_PUBLIC_APP_URL)"
  else
    info "  app URL: $app_url (AUTH_URL), $public_url (NEXT_PUBLIC_APP_URL)"
  fi
  info "  FS_PROJECT_ROOT: $fs_root (mounted read-only)"
}

# Stops when the shell names a volume other than the one in the existing file.
# Compose reads the file, so the shell value would change nothing, and a volume
# created for it would sit unused.
refuse_volume_override() {
  local key=$1 wanted=$2 in_file=$3
  [ -z "$wanted" ] || [ "$wanted" = "$in_file" ] ||
    die "$key=$wanted differs from the existing $ENV_FILE, which uses volume $in_file. The file is left unchanged. Re-run with --force to replace it with new secrets and use $wanted."
}

if [ -f "$ENV_FILE" ] && [ "$force" -eq 0 ]; then
  # The file decides the volume names: Compose reads them from it.
  db_volume="$(read_key "$ENV_FILE" VIBEAUDIT_DB_VOLUME)"
  db_volume="${db_volume:-$DEFAULT_DB_VOLUME}"
  redis_volume="$(read_key "$ENV_FILE" VIBEAUDIT_REDIS_VOLUME)"
  redis_volume="${redis_volume:-$DEFAULT_REDIS_VOLUME}"
  refuse_volume_override VIBEAUDIT_DB_VOLUME "${VIBEAUDIT_DB_VOLUME:-}" "$db_volume"
  refuse_volume_override VIBEAUDIT_REDIS_VOLUME "${VIBEAUDIT_REDIS_VOLUME:-}" "$redis_volume"
  info "$ENV_FILE exists, left unchanged (--force replaces it)"
  [ -z "$fs_root" ] || info "FS_PROJECT_ROOT argument ignored: the existing file keeps its value"
  existing_root="$(read_key "$ENV_FILE" FS_PROJECT_ROOT)"
  if [ -n "$existing_root" ] && [ ! -d "$existing_root" ]; then
    mkdir -p "$existing_root"
    info "created FS_PROJECT_ROOT $existing_root"
  fi
else
  # Volume names: the shell wins, then the file that --force replaces, then the
  # default.
  db_volume="${VIBEAUDIT_DB_VOLUME:-$(read_key "$ENV_FILE" VIBEAUDIT_DB_VOLUME)}"
  db_volume="${db_volume:-$DEFAULT_DB_VOLUME}"
  redis_volume="${VIBEAUDIT_REDIS_VOLUME:-$(read_key "$ENV_FILE" VIBEAUDIT_REDIS_VOLUME)}"
  redis_volume="${redis_volume:-$DEFAULT_REDIS_VOLUME}"
  write_env_file
fi

ensure_volume "$db_volume"
ensure_volume "$redis_volume"

# A `.env` in the repo root wins over the env file for the `${…}` values in
# the compose file, so the hint names the env file when one is there.
if [ "$ENV_FILE" != "$ROOT/.env.production" ]; then
  info "next: VIBEAUDIT_ENV_FILE='$ENV_FILE' docker compose --env-file '$ENV_FILE' -f docker-compose.prod.yml up -d --build"
elif [ -f "$ROOT/.env" ]; then
  info "next: docker compose --env-file .env.production -f docker-compose.prod.yml up -d --build"
  info "  (--env-file because a .env in the repo root would override the compose values)"
else
  info "next: docker compose -f docker-compose.prod.yml up -d --build"
fi
