// Validator fixture — scanned by Opengrep, never executed.
export async function requireAuth(req: Request, role?: string): Promise<{ userId: string }> {
  const userId = req.headers.get("x-user-id");
  if (!userId) throw new Error("unauthorized");
  if (role && req.headers.get("x-role") !== role) throw new Error("forbidden");
  return { userId };
}
