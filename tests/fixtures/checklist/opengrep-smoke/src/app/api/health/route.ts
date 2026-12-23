// Smoke fixture — scanned by Opengrep, never executed.
// The count below carries an inline suppression. The wrapper runs with
// --disable-nosem, so a client comment can never hide a check violation.
import { NextResponse } from "next/server";

import { prisma } from "@/lib/prisma";

export async function GET() {
  const users = await prisma.user.count(); // nosemgrep: smoke.prisma-call
  return NextResponse.json({ ok: true, users });
}
