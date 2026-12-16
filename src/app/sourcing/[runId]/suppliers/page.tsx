import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import { SupplierWorkbench } from "@/components/sourcing/supplier-workbench";
import { requireActor } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import { nativeNotFound } from "@/server/not-found";
import { getSourcingReview } from "@/server/sourcing/review-queue";
import { approveQueueAction } from "../../actions";

export default async function RunSuppliersPage({ params }: { params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  const actor = await requireActor();
  const { run, lots, scopeExceptions, coverageWarnings, batch, directory } = await getSourcingReview(actor, runId).catch((error: unknown) => {
    if (error instanceof AppError && error.code === "not_found") nativeNotFound();
    throw error;
  });
  if (run.status !== "needs_batch_approval" && !(run.status === "blocked" && !run.events.some((event) => event.reason === "batch_approved"))) {
    redirect(`/sourcing/${runId}`);
  }
  return <SupplierWorkbench
    run={{ id: run.id, project: run.project, packageId: run.packageId, packageName: run.packageName, revisionNo: run.revisionNo, status: run.status, job: run.job }}
    lots={lots} scopeExceptions={scopeExceptions} coverageWarnings={coverageWarnings} batch={batch} directory={directory}
    requestId={randomUUID()} action={approveQueueAction.bind(null, runId)}
  />;
}
