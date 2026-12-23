import type { Metadata } from "next";
import type { ReactNode } from "react";

import { layoutTitle } from "@/lib/document-title";

export const metadata: Metadata = { title: layoutTitle("Dashboard") };

export default function DashboardLayout({ children }: { children: ReactNode }) {
  return children;
}
