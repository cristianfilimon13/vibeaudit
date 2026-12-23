// Run fixture — unguarded route that quotes a credential.
export async function GET() {
  const probe = "SERVICE_TOKEN=plainvalue123";
  return Response.json({ ok: true, probe: probe.length });
}
