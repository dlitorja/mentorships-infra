import type { ReactElement } from "react";
import { notFound } from "next/navigation";
import { isSeminarMvpEnabled } from "@/lib/seminar-feature";
import SeminarsAdminClient from "./seminars-admin-client";

export const dynamic = "force-dynamic";

export default function AdminSeminarsPage(): ReactElement {
  if (!isSeminarMvpEnabled()) notFound();
  return <SeminarsAdminClient />;
}
