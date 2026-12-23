// Run fixture — unguarded route hidden behind an inline suppression.
export async function GET() { // nosemgrep
  return Response.json({ rows: [] });
}
