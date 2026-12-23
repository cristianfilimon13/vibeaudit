// Validator fixture — guarded route, two handlers.
import { requireAuth } from "../../../lib/auth";
import { db } from "../../../lib/items";

export async function GET(req: Request) {
  await requireAuth(req);
  const items = await db.item.findMany();
  return Response.json(items);
}

export async function POST(req: Request) {
  const session = await requireAuth(req, "user");
  return Response.json({ createdBy: session.userId }, { status: 201 });
}
