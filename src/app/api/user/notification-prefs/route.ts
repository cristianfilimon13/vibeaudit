import { NextRequest } from "next/server";
import {
  badRequest,
  getAuthSession,
  parseBody,
  serverError,
  success,
  unauthorized,
} from "@/lib/api/helpers";
import { log } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { getEffectivePrefs, mergePrefs } from "@/lib/notifications/prefs";
import { notificationPrefsPatchSchema } from "@/lib/schemas/notification-prefs";

export async function GET() {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { notificationPrefs: true },
    });

    log.debug("[User] notification-prefs fetched", { userId: session.user.id });
    return success(getEffectivePrefs(user));
  } catch (error) {
    return serverError(error, "GET /api/user/notification-prefs");
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const session = await getAuthSession();
    if (!session) return unauthorized();

    const body = await parseBody(request);
    if ("error" in body) return body.error;

    const parsed = notificationPrefsPatchSchema.safeParse(body.data);
    if (!parsed.success) {
      return badRequest("Validation failed", parsed.error.flatten());
    }

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { notificationPrefs: true },
    });

    const nextPrefs = mergePrefs(user?.notificationPrefs, parsed.data);
    await prisma.user.update({
      where: { id: session.user.id },
      data: { notificationPrefs: { ...nextPrefs } },
    });

    log.apiCall("User", "PATCH /api/user/notification-prefs", { userId: session.user.id });
    return success(nextPrefs);
  } catch (error) {
    return serverError(error, "PATCH /api/user/notification-prefs");
  }
}
