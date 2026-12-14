import { Card } from "@/components/ui";

export default function Loading() {
  return (
    <div className="space-y-6">
      <p role="status" className="text-sm text-muted">Loading package workspace…</p>
      <div aria-hidden="true" className="space-y-6 motion-safe:animate-pulse">
        <div className="h-7 w-48 max-w-full rounded-lg bg-rail" />
        <Card className="space-y-4 p-4 sm:p-5">
          <div className="h-5 w-32 rounded bg-rail" />
          <div className="h-10 rounded-lg bg-rail" />
          <div className="h-10 rounded-lg bg-rail" />
          <div className="h-10 w-3/4 rounded-lg bg-rail" />
        </Card>
      </div>
    </div>
  );
}
