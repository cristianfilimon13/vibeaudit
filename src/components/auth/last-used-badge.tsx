import { cookies } from "next/headers";

import {
  readLastSigninProvider,
  type LastSigninProvider,
} from "@/lib/auth/last-signin-cookie";

export async function LastUsedBadge({
  provider,
}: {
  provider: LastSigninProvider;
}) {
  const lastProvider = readLastSigninProvider(await cookies());
  if (lastProvider !== provider) return null;

  return (
    <span
      data-provider={provider}
      className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium leading-none text-emerald-700"
    >
      Last used
    </span>
  );
}
