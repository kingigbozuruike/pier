import type { ReactNode } from "react";
import { SupplierReviewWorkspace } from "@/components/sourcing/review-workspace";

export default async function SourcingRunLayout({ params, children }: {
  params: Promise<{ runId: string }>;
  children: ReactNode;
}) {
  const { runId } = await params;
  return <SupplierReviewWorkspace key={runId}>{children}</SupplierReviewWorkspace>;
}
