/**
 * The /api/auth/[...nextauth] wrapper.
 *
 * NextAuth itself is replaced by a handler that does what its OAuth callback
 * does: on a new account, the signIn step puts the account in the request
 * context and the real encrypting adapter's createUser runs; on a signed-in
 * user, the real adapter's linkAccount runs. An adapter error becomes
 * NextAuth's generic error redirect. The bootstrap decision and the Account
 * insert are stubbed here; tests/db/auth/oauth-bootstrap.test.ts runs them
 * against real Postgres.
 */
import { NextRequest } from "next/server";
import type { AdapterUser } from "next-auth/adapters";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { Prisma } from "@/generated/prisma";
import type { BootstrapUserResult } from "@/lib/auth/bootstrap-user";

import { adapterUniqueIndexViolationMeta } from "../../fixtures/prisma-errors";

const mocks = vi.hoisted(() => ({
  GET: vi.fn(),
  POST: vi.fn(),
  createUserWithBootstrap: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  handlers: { GET: mocks.GET, POST: mocks.POST },
}));

vi.mock("@/lib/auth/bootstrap-user", () => ({
  createUserWithBootstrap: mocks.createUserWithBootstrap,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { account: { findUnique: vi.fn(async () => null) } },
}));

vi.mock("@/lib/logger", () => ({
  log: { auth: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { GET, POST } from "@/app/api/auth/[...nextauth]/route";
import { encryptingAdapter } from "@/lib/auth/encrypting-adapter";
import { setPendingOAuthAccount } from "@/lib/auth/oauth-bootstrap-context";

const ORIGIN = "http://localhost:3135";
const NEXTAUTH_ERROR_REDIRECT = `${ORIGIN}/auth/error?error=Configuration`;

const adapter = encryptingAdapter({});

const profile: AdapterUser = {
  id: "random-uuid-from-nextauth",
  email: "octo@example.com",
  name: "Octo Cat",
  image: null,
  emailVerified: null,
  role: "USER",
};

function callbackRequest(method: "GET" | "POST" = "GET") {
  return new NextRequest(
    `${ORIGIN}/api/auth/callback/github?code=oauth-code&state=oauth-state`,
    { method }
  );
}

// What NextAuth's OAuth callback does for an account it does not know.
async function nextAuthNewAccountCallback(
  providerAccountId: string,
  errorCookies: string[] = []
): Promise<Response> {
  setPendingOAuthAccount({
    type: "oauth",
    provider: "github",
    providerAccountId,
    access_token: "gho_access",
  });
  try {
    await adapter.createUser?.(profile);
  } catch {
    // Auth() turns every non-AuthError from the callback into this redirect.
    const headers = new Headers({ Location: NEXTAUTH_ERROR_REDIRECT });
    for (const cookie of errorCookies) headers.append("Set-Cookie", cookie);
    return new Response(null, { status: 302, headers });
  }
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${ORIGIN}/dashboard`,
      "Set-Cookie": "vibeaudit.session-token=jwt; Path=/; HttpOnly",
    },
  });
}

// What NextAuth's OAuth callback does when a signed-in user connects a GitHub
// identity: linkAccount. The INSERT fails on the one-GitHub-account-per-user
// index, the way it does when another identity was linked after the preflight.
async function nextAuthLinkCallback(errorCookies: string[] = []): Promise<Response> {
  const linkingAdapter = encryptingAdapter({
    linkAccount: async () => {
      throw new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "7",
        meta: adapterUniqueIndexViolationMeta(
          "Account",
          "accounts",
          "accounts_userId_provider_key"
        ),
      });
    },
  });
  try {
    await linkingAdapter.linkAccount?.({
      userId: "user-signed-in",
      type: "oauth",
      provider: "github",
      providerAccountId: "gh-second-identity",
      access_token: "gho_access",
    });
  } catch {
    const headers = new Headers({ Location: NEXTAUTH_ERROR_REDIRECT });
    for (const cookie of errorCookies) headers.append("Set-Cookie", cookie);
    return new Response(null, { status: 302, headers });
  }
  return new Response(null, { status: 302, headers: { Location: `${ORIGIN}/dashboard` } });
}

function bootstrapReturns(result: BootstrapUserResult) {
  mocks.createUserWithBootstrap.mockResolvedValue(result);
}

beforeEach(() => {
  mocks.GET.mockReset();
  mocks.POST.mockReset();
  mocks.createUserWithBootstrap.mockReset();
});

describe("/api/auth/[...nextauth] refusal wrapper", () => {
  it("turns an adapter refusal into a 302 to /auth/error?reason=signup_closed", async () => {
    bootstrapReturns({ ok: false, reason: "SIGNUP_CLOSED" });
    mocks.GET.mockImplementation(() => nextAuthNewAccountCallback("gh-closed"));

    const response = await GET(callbackRequest());

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "/auth/error?reason=signup_closed"
    );
    expect(mocks.createUserWithBootstrap).toHaveBeenCalledOnce();
  });

  it("does the same on POST (form_post callbacks)", async () => {
    bootstrapReturns({ ok: false, reason: "SIGNUP_CLOSED" });
    mocks.POST.mockImplementation(() => nextAuthNewAccountCallback("gh-closed"));

    const response = await POST(callbackRequest("POST"));

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "/auth/error?reason=signup_closed"
    );
  });

  it("keeps the cookies NextAuth set on the refused response", async () => {
    bootstrapReturns({ ok: false, reason: "SIGNUP_CLOSED" });
    mocks.GET.mockImplementation(() =>
      nextAuthNewAccountCallback("gh-closed", [
        "authjs.pkce.code_verifier=; Max-Age=0; Path=/",
        "authjs.state=; Max-Age=0; Path=/",
      ])
    );

    const response = await GET(callbackRequest());

    expect(response.headers.get("location")).toBe(
      "/auth/error?reason=signup_closed"
    );
    expect(response.headers.getSetCookie()).toEqual([
      "authjs.pkce.code_verifier=; Max-Age=0; Path=/",
      "authjs.state=; Max-Age=0; Path=/",
    ]);
  });

  it("turns a refused link into a 302 to /auth/error?reason=github_identity_mismatch, with the cookies", async () => {
    mocks.GET.mockImplementation(() =>
      nextAuthLinkCallback(["authjs.state=; Max-Age=0; Path=/"])
    );

    const response = await GET(callbackRequest());

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "/auth/error?reason=github_identity_mismatch"
    );
    expect(response.headers.getSetCookie()).toEqual([
      "authjs.state=; Max-Age=0; Path=/",
    ]);
    expect(mocks.createUserWithBootstrap).not.toHaveBeenCalled();
  });

  it("does the same for a refused link on POST", async () => {
    mocks.POST.mockImplementation(() => nextAuthLinkCallback());

    const response = await POST(callbackRequest("POST"));

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "/auth/error?reason=github_identity_mismatch"
    );
  });

  it("passes NextAuth's response through when the account was created", async () => {
    bootstrapReturns({
      ok: true,
      firstUser: true,
      user: {
        id: "user-admin",
        email: "octo@example.com",
        role: "ADMIN",
        isSuperAdmin: true,
      } as Extract<BootstrapUserResult, { ok: true }>["user"],
    });
    let nextAuthResponse: Response | undefined;
    mocks.GET.mockImplementation(async () => {
      nextAuthResponse = await nextAuthNewAccountCallback("gh-first");
      return nextAuthResponse;
    });

    const response = await GET(callbackRequest());

    expect(response).toBe(nextAuthResponse);
    expect(response.headers.get("location")).toBe(`${ORIGIN}/dashboard`);
  });

  it("leaves other NextAuth errors on NextAuth's own error redirect", async () => {
    bootstrapReturns({ ok: false, reason: "EMAIL_TAKEN" });
    mocks.GET.mockImplementation(() => nextAuthNewAccountCallback("gh-taken"));

    const response = await GET(callbackRequest());

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(NEXTAUTH_ERROR_REDIRECT);
  });

  it("gives each request its own context", async () => {
    mocks.createUserWithBootstrap.mockImplementation(
      async ({ account }: { account: { providerAccountId: string } }) => {
        // Let the two requests interleave.
        await new Promise((resolve) => setTimeout(resolve, 5));
        return account.providerAccountId === "gh-refused"
          ? { ok: false, reason: "SIGNUP_CLOSED" }
          : { ok: true, firstUser: true, user: { id: "user-admin" } };
      }
    );
    mocks.GET.mockImplementation((request: NextRequest) =>
      nextAuthNewAccountCallback(request.nextUrl.searchParams.get("account")!)
    );

    const [refused, created] = await Promise.all([
      GET(new NextRequest(`${ORIGIN}/api/auth/callback/github?account=gh-refused`)),
      GET(new NextRequest(`${ORIGIN}/api/auth/callback/github?account=gh-created`)),
    ]);

    expect(refused.headers.get("location")).toBe(
      "/auth/error?reason=signup_closed"
    );
    expect(created.headers.get("location")).toBe(`${ORIGIN}/dashboard`);
  });
});
