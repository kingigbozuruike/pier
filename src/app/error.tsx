"use client";

import { RotateCcw, TriangleAlert } from "lucide-react";
import { StatusPage } from "@/components/workspace/status-page";

export default function ErrorPage({ retry }: { error: unknown; retry: () => void }) {
  return (
    <StatusPage
      icon={TriangleAlert}
      title="Something went wrong"
      action={
        <button type="button" className="btn btn-secondary" onClick={() => retry()}>
          <RotateCcw aria-hidden="true" className="size-4" />
          Try again
        </button>
      }
    >
      Nothing was changed. Try again.
    </StatusPage>
  );
}
