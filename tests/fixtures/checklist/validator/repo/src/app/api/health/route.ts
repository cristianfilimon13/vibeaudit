// Validator fixture — the one route without the guard.
export async function GET() {
  return Response.json({ ok: true });
}
