import { UserRole } from "@/generated/prisma";
import { DefaultSession } from "next-auth";

declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      role: UserRole;
      isSuperAdmin: boolean;
    } & DefaultSession["user"];
  }

  interface User {
    role: UserRole;
    isSuperAdmin?: boolean;
    sessionVersion?: number;
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    id: string;
    role: UserRole;
    isSuperAdmin?: boolean;
    sessionVersion?: number;
    claimsCheckedAt?: number;
  }
}
