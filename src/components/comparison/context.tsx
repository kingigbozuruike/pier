import type { ReactNode } from "react";

export function ComparisonContext({
  scopeRevision,
  currency,
  asOf,
  rules,
}: {
  scopeRevision: number;
  currency: string | null;
  asOf: ReactNode;
  rules: string;
}) {
  const facts = [
    { label: "Reviewed scope", value: `Revision ${scopeRevision}` },
    { label: "Currency", value: currency ?? "No currency" },
    { label: "As of", value: asOf },
    { label: "Comparison rules", value: rules },
  ];
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-xl border border-divider bg-panel px-4 py-4 sm:grid-cols-4">
      {facts.map(({ label, value }) => (
        <div key={label} className="min-w-0">
          <dt className="text-xs font-semibold text-muted">{label}</dt>
          <dd className="mt-1 text-sm font-medium wrap-anywhere text-fg">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
