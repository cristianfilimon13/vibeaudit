"use client";

import { signOut } from "next-auth/react";
import { Button } from "@/components/ui/button";

// The single sign-out control. The return URL lives here and nowhere else:
// any other sign-out (after a disconnect, for one) imports it.
export const SIGN_OUT_REDIRECT_TO = "/auth/login";

export function SignOutButton({
  variant = "ghost",
  size = "sm",
  className,
}: Pick<React.ComponentProps<typeof Button>, "variant" | "size" | "className">) {
  return (
    <Button
      variant={variant}
      size={size}
      className={className}
      onClick={() => signOut({ redirectTo: SIGN_OUT_REDIRECT_TO })}
    >
      Sign out
    </Button>
  );
}
