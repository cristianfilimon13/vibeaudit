// @vitest-environment node
/**
 * ADR-23: the Compose stack passes no secret as a command-line argument.
 * Compose writes an interpolated `${VAR}` into the container's Cmd,
 * Entrypoint and healthcheck, and a build arg into the image history, where
 * `docker inspect` and `docker history` show it. So a secret reaches a
 * container through its environment only. These tests read every value of the
 * production stack, so a new service, a build arg or a changed healthcheck
 * gets the same check as the Redis password. What the container's own shell
 * does with its environment (`$$VAR`) is the Redis script's test.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const read = (path: string): string => readFileSync(join(process.cwd(), path), "utf8");

const SECRET_NAME = /PASSWORD|SECRET|TOKEN|API_KEY|PRIVATE_KEY|DATABASE_URL|REDIS_URL|REDISCLI_AUTH/;

type Hit = { path: string; name: string };

/** The variables Compose interpolates in one value. `$$` is a literal `$`, so only an odd run of `$` interpolates. */
function interpolated(value: string): string[] {
  return [...value.matchAll(/(\$+)\{?([A-Za-z_][A-Za-z0-9_]*)/g)]
    .filter(([, dollars]) => dollars.length % 2 === 1)
    .map(([, , name]) => name);
}

/** Every secret-named variable Compose interpolates anywhere in the file, with the path of its value. */
function interpolatedSecrets(node: unknown, path: string[] = []): Hit[] {
  if (typeof node === "string") {
    return interpolated(node)
      .filter((name) => SECRET_NAME.test(name))
      .map((name) => ({ path: path.join("."), name }));
  }
  if (Array.isArray(node)) return node.flatMap((item, index) => interpolatedSecrets(item, [...path, String(index)]));
  if (node && typeof node === "object") {
    return Object.entries(node).flatMap(([key, value]) => interpolatedSecrets(value, [...path, key]));
  }
  return [];
}

/** `services.<name>.environment.<key or index>`: the value reaches the container as an env var. */
const inEnvironment = ({ path }: Hit): boolean => /^services\.[^.]+\.environment\.[^.]+$/.test(path);

const FILES = ["docker-compose.prod.services.yml", "docker-compose.prod.yml"];
const STACK = parseYaml(read("docker-compose.prod.services.yml")) as { services: Record<string, unknown> };

describe("the secrets of the self-hosted stack", () => {
  it.each([
    ["an interpolated command argument", { services: { redis: { command: ["redis-server", "--requirepass", "${REDIS_PASSWORD}"] } } }, ["services.redis.command.2"]],
    ["a bare $VAR in a shell command", { services: { redis: { command: "redis-server --requirepass $REDIS_PASSWORD" } } }, ["services.redis.command"]],
    ["a healthcheck with a default", { services: { db: { healthcheck: { test: ["CMD-SHELL", "psql ${DATABASE_URL:?unset}"] } } } }, ["services.db.healthcheck.test.1"]],
    ["a build arg", { services: { web: { build: { args: { NPM_TOKEN: "${NPM_TOKEN}" } } } } }, ["services.web.build.args.NPM_TOKEN"]],
    ["a literal $ before an interpolation", { services: { web: { entrypoint: "run $$$AUTH_SECRET" } } }, ["services.web.entrypoint"]],
  ])("finds a secret outside the environment: %s", (_label, file, paths) => {
    const outside = interpolatedSecrets(file).filter((hit) => !inEnvironment(hit));
    expect(outside.map((hit) => hit.path)).toEqual(paths);
  });

  it.each([
    ["a value the container's shell reads", { services: { redis: { command: ["sh", "-c", ": \"$${REDISCLI_AUTH:?empty}\""] } } }],
    ["a variable that is not a secret", { services: { web: { ports: ["${VIBEAUDIT_PORT:-3135}:3135"] } } }],
    ["a secret in the environment map", { services: { db: { environment: { POSTGRES_PASSWORD: "${POSTGRES_PASSWORD:?unset}" } } } }],
    ["a secret in the environment list", { services: { db: { environment: ["POSTGRES_PASSWORD=${POSTGRES_PASSWORD}"] } } }],
  ])("finds nothing outside the environment: %s", (_label, file) => {
    expect(interpolatedSecrets(file).filter((hit) => !inEnvironment(hit))).toEqual([]);
  });

  it("gives the database and Redis their passwords through the environment", () => {
    const names = interpolatedSecrets(STACK).filter(inEnvironment).map((hit) => hit.name);
    expect(names).toEqual(expect.arrayContaining(["POSTGRES_PASSWORD", "REDIS_PASSWORD"]));
  });

  it("checks every service of the stack", () => {
    expect(Object.keys(STACK.services)).toEqual(expect.arrayContaining(["db", "redis", "migrate", "web", "worker"]));
  });

  it.each(FILES)("%s puts no secret in a command, an entrypoint, a healthcheck or a build arg", (file) => {
    const outside = interpolatedSecrets(parseYaml(read(file))).filter((hit) => !inEnvironment(hit));
    expect(outside).toEqual([]);
  });
});
