import type { Metadata } from "next";
import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import { projectRouteMetadata } from "@/lib/route-titles";
import PromptsClient from "./prompts-client";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ projectSlug: string }>;
}): Promise<Metadata> {
  const { projectSlug } = await params;
  return projectRouteMetadata(projectSlug, "Prompts");
}

export default async function PromptsPage() {
  const session = await auth();
  if (!session?.user) redirect("/auth/login");
  if (session.user.role !== "ADMIN") redirect("/projects");

  return <PromptsClient />;
}
