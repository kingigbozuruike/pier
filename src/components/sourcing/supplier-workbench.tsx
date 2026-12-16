"use client";

import { ArrowLeft, ArrowUpDown, CheckCircle2, Search, ShieldCheck, SlidersHorizontal, TriangleAlert, X } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ActionState } from "@/server/action-state";
import type { QueueException, SourcingReview } from "@/server/sourcing/review-queue";
import { REASON_TEXT } from "@/server/sourcing/trace";
import { EmptyState, formatDateTime } from "../ui";
import { RunRefresh } from "./forms";
import { BatchReviewControl } from "./review-approval";
import { ReviewDialog } from "./review-dialog";
import { useReviewHeading, useReviewWorkspace } from "./review-workspace";
import { useCompareTools, PinSupplier } from "./supplier-compare";
import { SupplierEvidence, supplierRows, focusedRoutes, exclusionLabel, routingLabel, type SupplierRow, type SupplierRoute } from "./supplier-evidence";

type WorkbenchProps = Pick<SourcingReview, "lots" | "scopeExceptions" | "coverageWarnings" | "batch" | "directory"> & {
  run: Pick<SourcingReview["run"], "id" | "project" | "packageId" | "packageName" | "revisionNo" | "status" | "job">;
  action: (state: ActionState, data: FormData) => Promise<ActionState>;
  requestId: string;
};

const ROUTING_FILTERS = [
  ["", "All decisions"],
  ["invited", "Proposed"],
  ["eligible_not_invited", "Eligible, not invited"],
  ["excluded", "Excluded"],
  ["preferred", "Preferred"],
  ["unqualified", "Not qualified for these lots"],
] as const;
const rank = (route: SupplierRoute | undefined) => {
  switch (route?.candidate.decision) {
    case "invited": return 0;
    case "eligible_not_invited": return 1;
    case "excluded": return 2;
    default: return 3;
  }
};
const firstRoute = (routes: SupplierRoute[]) => routes.reduce<SupplierRoute | undefined>((best, current) =>
  rank(current) < rank(best) ? current : best, undefined);
const grid = "min-[901px]:grid-cols-[minmax(0,1.35fr)_minmax(0,0.9fr)_minmax(0,0.65fr)_minmax(0,1fr)_auto]";

const PHONE = "(max-width: 700px)";
const subscribePhone = (change: () => void) => {
  const media = window.matchMedia(PHONE);
  media.addEventListener("change", change);
  return () => media.removeEventListener("change", change);
};

export function SupplierWorkbench({ run, lots, scopeExceptions, coverageWarnings, batch, directory, action, requestId }: WorkbenchProps) {
  const params = useSearchParams();
  const heading = useReviewHeading();
  const { accepted, toggleAcceptance } = useReviewWorkspace();
  const rows = useMemo(() => supplierRows(directory.suppliers, lots), [directory.suppliers, lots]);
  const scopeByLot = useMemo(() => new Map(lots.map((lot) => [lot.lotNo, lot.lines.map((line) => `${line.itemRef ?? ""} ${line.description ?? ""}`).join(" ")])), [lots]);
  const compare = useCompareTools(rows, heading);
  const trigger = useRef<HTMLElement | null>(null);
  const [dialog, setDialog] = useState<"filters" | "rules" | QueueException | SupplierRow | null>(null);
  const lot = lots.find((item) => String(item.lotNo) === params.get("lot"));
  const lotNo = lot?.lotNo ?? null;
  const [query, setQuery] = useState(() => params.get("q") ?? "");
  const phone = useSyncExternalStore(subscribePhone, () => window.matchMedia(PHONE).matches, () => false);
  const routing = ROUTING_FILTERS.some(([key]) => key === params.get("routing")) ? params.get("routing") ?? "" : "";
  const recipient = ["ready", "missing"].includes(params.get("recipient") ?? "") ? params.get("recipient") ?? "" : "";
  const sort = params.get("sort") === "name" ? "name" : "routing";
  const filterCount = Number(lotNo !== null) + Number(routing !== "") + Number(recipient !== "");
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const queueHref = `/sourcing/${run.id}`;
  const packageHref = `/projects/${run.project.id}/packages/${run.packageId}`;
  const allExceptions = [...scopeExceptions, ...lots.flatMap((item) => item.exceptions)];
  const blockedScope = allExceptions.filter((item) => item.severity === "blocking" &&
    ["no_eligible_supplier", "unclassified_line", "ambiguous_category", "incomplete_line"].includes(item.kind));
  const currentGap = lot?.exceptions.find((item) => item.severity === "blocking") ?? lot?.exceptions.find((item) => item.kind === "thin_coverage");
  const draft = run.status === "needs_batch_approval" && batch?.status === "draft" && batch.mailbox.provider === "synthetic" ? batch : null;

  function changeFilter(key: string, value: string) {
    const url = new URL(window.location.href);
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
    window.history.replaceState(null, "", url);
  }
  const clear = () => {
    setQuery("");
    window.history.replaceState(null, "", window.location.pathname);
  };
  const show = (next: NonNullable<typeof dialog>, target: HTMLElement | null) => {
    trigger.current = target;
    setDialog(next);
  };
  const close = () => {
    setDialog(null);
    requestAnimationFrame(() => {
      if (trigger.current?.isConnected) trigger.current.focus();
      else heading.current?.focus();
    });
  };

  const visible = rows.flatMap((row) => {
    const routes = focusedRoutes(row, lotNo);
    if (lotNo !== null && routes.length === 0 && routing !== "unqualified") return [];
    if ((recipient === "ready" && !row.rfqContact) || (recipient === "missing" && row.rfqContact)) return [];
    const matchesRouting = routes.filter(({ candidate }) => routing === "preferred"
      ? candidate.preference?.preference === "preferred" : candidate.decision === routing);
    if (routing === "unqualified" ? routes.length > 0 : routing && matchesRouting.length === 0) return [];
    if (terms.length) {
      const searchable = [
        row.name, row.rfqContact?.name, row.rfqContact?.email, ...row.servicePostalPrefixes,
        ...routes.flatMap(({ lotNo: routeLot, lotName, candidate }) => [
          lotName, scopeByLot.get(routeLot), ...candidate.reasons.map((reason) => REASON_TEXT[reason]),
          candidate.detail.doNotUseReason, candidate.preference?.reason,
        ]),
      ].join(" ").toLowerCase();
      if (!terms.every((term) => searchable.includes(term))) return [];
    }
    return [{ row, routes, route: firstRoute(routing ? matchesRouting : routes) }];
  }).sort((a, b) => (sort === "routing" ? rank(a.route) - rank(b.route) : 0) || a.row.name.localeCompare(b.row.name));

  const resultText = `${visible.length} ${visible.length === 1 ? "supplier" : "suppliers"}${lot ? ` in ${lot.categoryName}` : ""}`;
  const filterFields = () => <div className="space-y-3">
    <label className="block space-y-1.5 text-sm font-medium">
      <span>Material lot</span>
      <select className="input" value={lotNo ?? ""} onChange={(event) => changeFilter("lot", event.target.value)}>
        <option value="">All lots</option>
        {lots.map((item) => <option key={item.lotNo} value={item.lotNo}>{item.categoryName}</option>)}
      </select>
    </label>
    <label className="block space-y-1.5 text-sm font-medium">
      <span>Routing</span>
      <select className="input" value={routing} onChange={(event) => changeFilter("routing", event.target.value)}>
        {ROUTING_FILTERS.map(([key, text]) => <option key={key} value={key}>{text}</option>)}
      </select>
    </label>
    <label className="block space-y-1.5 text-sm font-medium">
      <span>RFQ recipient</span>
      <select className="input" value={recipient} onChange={(event) => changeFilter("recipient", event.target.value)}>
        <option value="">Any contact status</option>
        <option value="ready">Ready</option>
        <option value="missing">Missing or unclear</option>
      </select>
    </label>
    <button type="button" className="btn btn-ghost -ml-2 px-2 text-link" onClick={clear}>Clear search &amp; filters</button>
  </div>;

  return <div className="space-y-4">
    <Link href={queueHref} className="inline-flex min-h-6 items-center gap-2 pointer-coarse:min-h-11 text-sm font-medium text-link underline">
      <ArrowLeft className="size-4" aria-hidden="true" />Back to review queue
    </Link>
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0 space-y-2">
        <p className="text-xs text-muted"><Link href={packageHref} className="inline-flex min-h-6 items-center underline pointer-coarse:min-h-11">{run.project.name} · {run.packageName}</Link> · Rev {run.revisionNo}</p>
        <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold tracking-tight sm:text-3xl">Find suppliers</h1>
        <p className="text-sm text-muted">
          <strong>Directory as planned</strong>{directory.plannedAt ? ` · ${formatDateTime(directory.plannedAt)}` : ""}.{" "}
          <Link href="/suppliers" className="inline-flex min-h-6 items-center font-medium text-link underline pointer-coarse:min-h-11">Open Suppliers</Link> to check the current directory.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {compare.button}
        <BatchReviewControl batch={draft} heading={heading} action={action} requestId={requestId} job={run.job}
          context={`${run.project.name} · ${run.packageName} · Rev ${run.revisionNo}`}
          coverageWarnings={coverageWarnings} accepted={accepted}
          blockers={blockedScope.map((item) => ({ id: item.id, lotNo: item.lotNo, label: item.displayMessage ?? item.message }))}
          onDecision={(id) => {
            const exception = allExceptions.find((item) => item.id === id);
            if (exception) show(exception, null);
          }} />
      </div>
    </div>
    {run.status === "needs_batch_approval" && !draft && <RunRefresh />}
    <div className="grid min-w-0 gap-4 min-[901px]:grid-cols-[180px_minmax(0,1fr)] min-[1081px]:grid-cols-[206px_minmax(0,1fr)]">
      <aside className="hidden self-start space-y-3 rounded-xl border border-divider bg-panel p-4 min-[901px]:block" aria-label="Supplier filters">
        <h2 className="flex items-center gap-2 text-sm font-semibold"><SlidersHorizontal className="size-4" aria-hidden="true" />Filters</h2>
        {filterFields()}
        <div className="border-t border-divider pt-2">
          <button type="button" className="btn btn-ghost -ml-2 px-2 text-link" aria-haspopup="dialog"
            onClick={(event) => show("rules", event.currentTarget)}><ShieldCheck className="size-4" aria-hidden="true" />Routing rules</button>
        </div>
      </aside>
      <section className="card min-w-0 space-y-3 p-3 sm:p-4" aria-label="Suppliers as planned">
        <div className="flex flex-wrap items-center gap-2">
          <label className="relative min-w-0 flex-1 basis-40">
            <span className="sr-only">Search directory</span>
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" aria-hidden="true" />
            <input className="input w-full pl-9 text-base" type="search" value={query} placeholder={phone ? "Search suppliers" : "Search supplier, item or contact"}
              onChange={(event) => { setQuery(event.target.value); changeFilter("q", event.target.value); }} />
          </label>
          <button type="button" className="btn btn-secondary min-[901px]:hidden" aria-haspopup="dialog"
            onClick={(event) => show("filters", event.currentTarget)}>
            <SlidersHorizontal className="size-4" aria-hidden="true" /><span className="max-[479px]:sr-only">Filters</span>
            <span className="sr-only"> ({filterCount} active)</span>
            {filterCount > 0 && <span aria-hidden="true">{filterCount}</span>}
          </button>
          <label className="flex shrink-0 items-center gap-1.5 text-sm">
            <ArrowUpDown className="size-4 text-muted" aria-hidden="true" />
            <span className="sr-only">Sort suppliers</span>
            <select className="input" value={sort} onChange={(event) => changeFilter("sort", event.target.value === "name" ? "name" : "")}>
              <option value="routing">Proposed first</option>
              <option value="name">Name A–Z</option>
            </select>
          </label>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-divider pt-3 text-sm">
          <div className="flex flex-wrap items-center gap-1.5">
            <p role="status" className={`font-semibold ${lot ? "rounded-full bg-info-fill px-2 py-1 text-info" : ""}`}>{resultText}</p>
            {lot && <button className="btn btn-ghost min-h-6 min-w-6 px-1.5 pointer-coarse:min-h-11 pointer-coarse:min-w-11" type="button" aria-label="Show all lots" onClick={() => changeFilter("lot", "")}>
              <X className="size-4" aria-hidden="true" />
            </button>}
          </div>
          {currentGap && <button type="button" className="btn btn-ghost px-2 underline" aria-haspopup="dialog"
            onClick={(event) => show(currentGap, event.currentTarget)}>
            {accepted.has(currentGap.id) ? <><CheckCircle2 className="size-4 text-success" aria-hidden="true" />{lot?.categoryName} reviewed</>
              : <><TriangleAlert className="size-4 text-warning" aria-hidden="true" />Review {lot?.categoryName.toLowerCase()} gap</>}
          </button>}
        </div>
        {rows.length === 0 ? <EmptyState title="No suppliers in the planning snapshot">
          <Link href="/suppliers" className="text-link underline">Open Suppliers</Link> to check the directory and correct the source data.
        </EmptyState> : visible.length === 0 ? <div className="rounded-lg border border-dashed border-control">
          <EmptyState title="No matches">
            <p>Try fewer filters or a different search.</p>
            <button type="button" className="btn btn-secondary mt-3" onClick={clear}>Clear search &amp; filters</button>
          </EmptyState>
        </div> : <div className="overflow-hidden rounded-lg border border-divider">
          <div className={`hidden items-center gap-2 bg-rail px-3 py-2 text-xs font-semibold text-muted min-[901px]:grid ${grid}`} aria-hidden="true">
            <span>Supplier / contact</span><span>Material lot</span><span>ZIP prefix</span><span>Routing</span><span>Pin</span>
          </div>
          <ul className="divide-y divide-divider">{visible.map(({ row, routes, route }) => <li key={row.supplierId} className={`grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 p-3 text-sm ${grid}`}>
            <div className="col-start-1 row-start-1 min-w-0">
              <button type="button" className="block min-h-6 max-w-full truncate text-left font-semibold hover:underline pointer-coarse:min-h-11" aria-haspopup="dialog"
                onClick={(event) => show(row, event.currentTarget)}>{row.name}</button>
              <p className="truncate text-xs text-muted">{row.rfqContact?.name ?? "No clear RFQ contact"}</p>
            </div>
            <p className="col-start-1 row-start-2 text-xs text-muted min-[901px]:col-start-2 min-[901px]:row-start-1">
              <span className="sr-only">Material lot: </span>
              {routes.length ? routes.slice(0, 2).map((item) => item.lotName).join(", ") + (routes.length > 2 ? ` +${routes.length - 2}` : "") : "No matching lot"}
            </p>
            <p className="col-start-3 row-start-1 hidden min-w-0 break-words text-xs text-muted min-[901px]:block">
              <span className="sr-only">Service ZIP prefixes: </span>{row.servicePostalPrefixes.slice(0, 3).join(", ") || "Unknown"}
              {row.servicePostalPrefixes.length > 3 ? ` +${row.servicePostalPrefixes.length - 3}` : ""}
            </p>
            <div className="col-start-1 row-start-3 min-w-0 space-y-1 min-[901px]:col-start-4 min-[901px]:row-start-1">
              <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${route?.candidate.decision === "invited"
                ? "bg-success-fill text-success" : route?.candidate.decision === "excluded" ? "bg-warning-fill text-warning" : "bg-rail text-muted"}`}>
                {routingLabel(route?.candidate)}
              </span>
              {route?.candidate.decision === "excluded" && <p className="text-xs text-muted">{exclusionLabel(route.candidate)}</p>}
            </div>
            <div className="col-start-2 row-start-1 min-[901px]:col-start-5">
              <PinSupplier row={row} lotNo={lotNo} pinned={compare.isPinned(row.supplierId)} onPin={compare.onPin} />
            </div>
          </li>)}</ul>
        </div>}
      </section>
    </div>
    {compare.dialog}
    {dialog === "filters" && <ReviewDialog title="Filter suppliers" onClose={close}>
      <div className="space-y-4 p-5">
        {filterFields()}
        <button type="button" className="btn btn-primary" onClick={close}>Show {visible.length} {visible.length === 1 ? "supplier" : "suppliers"}</button>
      </div>
    </ReviewDialog>}
    {dialog === "rules" && <ReviewDialog title="Routing rules" onClose={close}>
      <div className="space-y-3 p-5 text-sm">
        <p>These are the supplier facts as planned. Each proposed supplier must cover every line of its lot, serve the delivery area where required, and have a clear RFQ contact.</p>
        <p>Without a lot filter, routing shows the supplier’s most eligible lot decision. Open their evidence to see every lot decision.</p>
        <Link href="/suppliers" className="text-link underline">Open the current Suppliers directory</Link>
      </div>
    </ReviewDialog>}
    {dialog && typeof dialog !== "string" && ("supplierId" in dialog ? <SupplierEvidence row={dialog} lotNo={lotNo} onClose={close} /> :
      <ReviewDialog title={dialog.kind === "thin_coverage" ? "Review supplier coverage" : "Review blocked scope"} onClose={close}>
        <div className="space-y-4 p-5 text-sm">
          <p>{dialog.displayMessage ?? dialog.message}</p>
          {dialog.lotNo !== null && <ul className="space-y-1 rounded-lg bg-rail p-3">
            {lots.find((item) => item.lotNo === dialog.lotNo)?.lines.map((line) => <li key={line.id}>{line.description} · {line.quantity} {line.unit}</li>)}
          </ul>}
          {dialog.kind === "thin_coverage"
            ? <button className="btn btn-primary" type="button" onClick={() => { toggleAcceptance(dialog.id); close(); }}>
              {accepted.has(dialog.id) ? "Undo" : "Accept one supplier"}
            </button>
            : <p className="flex flex-wrap gap-3"><Link href="/suppliers" className="text-link underline">Open Suppliers</Link>
              <Link href="/sourcing" className="text-link underline">Upload a corrected takeoff</Link></p>}
        </div>
      </ReviewDialog>)}
  </div>;
}
