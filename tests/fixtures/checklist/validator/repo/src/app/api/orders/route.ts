// Validator fixture — guarded route.
import { requireAuth } from "../../../lib/auth";

export async function GET(req: Request) {
  const session = await requireAuth(req);
  return Response.json({ orders: [], owner: session.userId });
}
