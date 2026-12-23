// Run fixture — scanned by Opengrep, never executed.
export async function requireAuth(req: Request): Promise<{ userId: string }> {
  const userId = req.headers.get("x-user-id");
  if (!userId) throw new Error("unauthorized");
  return { userId };
}
