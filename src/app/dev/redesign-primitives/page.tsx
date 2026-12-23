import { notFound } from "next/navigation";
import { RedesignPrimitivesPreview } from "@/app/dev/redesign-primitives/redesign-primitives-preview";

export default function RedesignPrimitivesPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <RedesignPrimitivesPreview />;
}
