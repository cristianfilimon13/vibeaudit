// Smoke fixture — scanned by Opengrep, never executed.
import { NextResponse } from "next/server";

import { prisma } from "@/lib/prisma";

export async function GET() {
  const items = await prisma.item.findMany({ take: 50 });
  return NextResponse.json(items);
}

export async function POST(req: Request) {
  const body = await req.json();
  const item = await prisma.item.create({ data: { name: String(body.name) } });
  return NextResponse.json(item, { status: 201 });
}
