import { redirect } from "next/navigation";

// No landing page in the self-hosted build: `/` goes straight to the dashboard.
// Without a session the request never gets here: the proxy sends / to /auth/login.
export default function RootPage() {
  redirect("/dashboard");
}
