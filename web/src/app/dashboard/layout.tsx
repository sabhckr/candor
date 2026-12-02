import type { ReactNode } from "react";
import { StaffShell } from "@/components/staff-shell";

// The staff workspace is client-rendered behind a session check (cookies are HttpOnly and
// verified by the API), so its pages cannot be prerendered for instant-navigation checks.
export const instant = false;

export default function DashboardLayout({ children }: { children: ReactNode }) {
  return <StaffShell>{children}</StaffShell>;
}
