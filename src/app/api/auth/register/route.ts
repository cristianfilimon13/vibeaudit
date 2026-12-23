import { NextRequest } from "next/server";
import bcrypt from "bcryptjs";
import { z } from "zod";
import {
  badRequest,
  forbidden,
  parseBody,
  serverError,
  success,
} from "@/lib/api/helpers";
import {
  createUserWithBootstrap,
  isSignupOpen,
} from "@/lib/auth/bootstrap-user";
import { normalizeEmail } from "@/lib/auth/normalize-email";
import { passwordSchema } from "@/lib/auth/password-policy";
import { log } from "@/lib/logger";

const registerSchema = z.object({
  name: z.string().min(1).max(200),
  email: z.string().trim().email(),
  password: passwordSchema,
});

// Public (rate-limited in src/proxy.ts). The first account on an empty instance
// becomes the admin; after that the route answers 403 SIGNUP_CLOSED unless
// ALLOW_SIGNUP=true. A preflight (isSignupOpen, no lock) refuses a closed
// sign-up before the bcrypt hash, so an unauthenticated request does not cost a
// hash. The decision that counts is the one createUserWithBootstrap takes under
// an advisory lock: a sign-up that passes the preflight can still lose the race
// for the first account and get SIGNUP_CLOSED after the hash.
export async function POST(request: NextRequest) {
  try {
    const body = await parseBody(request);
    if ("error" in body) return body.error;

    const parsed = registerSchema.safeParse(body.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    if (!(await isSignupOpen())) {
      log.auth("register_signup_refused", {
        reason: "SIGNUP_CLOSED",
        stage: "preflight",
      });
      return forbidden("SIGNUP_CLOSED");
    }

    const passwordHash = await bcrypt.hash(parsed.data.password, 12);
    const result = await createUserWithBootstrap({
      email: normalizeEmail(parsed.data.email),
      name: parsed.data.name,
      passwordHash,
    });

    if (!result.ok) {
      return result.reason === "SIGNUP_CLOSED"
        ? forbidden("SIGNUP_CLOSED")
        : badRequest("Email already registered");
    }

    return success({ message: "Account created" }, 201);
  } catch (error) {
    return serverError(error, "POST /api/auth/register");
  }
}
