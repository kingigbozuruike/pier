"use client";

export default function ErrorPage({ retry }: { error: unknown; retry: () => void }) {
  return (
    <div className="py-16 text-center">
      <h1 className="text-xl font-semibold">Something went wrong</h1>
      <p className="mt-2 text-sm text-slate-600">Nothing was changed. Try again.</p>
      <button type="button" className="btn btn-secondary mt-6" onClick={() => retry()}>
        Try again
      </button>
    </div>
  );
}
