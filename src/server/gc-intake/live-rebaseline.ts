import { z } from "zod";
import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import { canonicalHash } from "../sourcing/canonical";
import type { LiveContext } from "./gmail-live-test";
import { deriveProcurementForecast, type ProcurementBaseline } from "./procurement-forecast";
import type { PackageCode } from "./proposal";
import type { ReplyPackageFacts } from "./reply-facts";

/**
 * Re-baseline: the owner moved the required installation date. The recorded baseline is not
 * rewritten — it is kept as history and the new assumption is appended as the next version, so
 * the earlier need-by date, its reason and everything computed from it stay readable.
 *
 * Nothing here sends or approves. The current revision of a superseded baseline stops being the
 * forecast, so an approval pinned to it no longer covers the package: a renewed exact approval is
 * required before any request goes out (MVP 5.7).
 */
const text = z.string().trim().min(1).max(1000);
const week = z.number().int().min(0).max(10000);
const input = z.strictObject({
  priorBaselineVersion: z.number().int().min(1).max(19),
  requiredWeek: week,
  reason: text,
});

const placeholder = (code: PackageCode): ReplyPackageFacts => {
  const source = { artifactId: "", providerSourceId: "", location: "" };
  const empty = { state: "missing" as const, source };
  return { code, leadWeeks: empty, basis: empty, certainty: empty, exclusions: empty };
};

interface Row {
  id: string;
  forecast_baseline: StoredBaseline | null;
  forecast_baseline_sha256: string | null;
  baseline_version: number;
  baseline_history: HistoryEntry[];
  expires_at: Date;
}
interface StoredBaseline {
  packageCode: PackageCode; baseline: ProcurementBaseline; reason: string; createdBy: string;
  createdAt: string; sourceRegisterSha256: string; version?: number;
}
interface HistoryEntry {
  version: number; baseline: ProcurementBaseline; reason: string; supersededAt: string;
  supersededReason: string; supersededBaselineSha256: string;
}

export type { StoredBaseline, HistoryEntry };

export async function rebaselineLiveForecast(ctx: LiveContext, inquiryId: string, raw: z.input<typeof input>) {
  const parsed = input.parse(raw);
  await requireGmailRetentionHealthy(ctx.db);
  const client = await ctx.db.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query<Row>(
      `select id, forecast_baseline, forecast_baseline_sha256, baseline_version, baseline_history, expires_at
         from gc_gmail_test_inquiries
        where id = $1 and (org_id,binding_id) = ($2,$3) and expires_at > clock_timestamp() + interval '10 minutes'
        for update`,
      [z.uuid().parse(inquiryId), ctx.binding.orgId, ctx.binding.bindingId]);
    const row = rows[0];
    if (!row) throw new Error("Inquiry unavailable for a re-baseline");
    const prior = row.forecast_baseline;
    if (!prior) throw new Error("No forecast baseline exists for this inquiry");
    if ((prior.version ?? 1) !== parsed.priorBaselineVersion || row.baseline_version !== parsed.priorBaselineVersion) {
      throw new Error("The recorded baseline moved; reload before changing the need-by date");
    }
    if (prior.baseline.requiredWeek.value === parsed.requiredWeek) {
      throw new Error("The need-by week is unchanged, so nothing was re-baselined");
    }
    if (row.baseline_history.length >= 19) throw new Error("This inquiry has reached its baseline version limit");
    const baseline: ProcurementBaseline = {
      ...prior.baseline,
      requiredWeek: { kind: "assumption", value: parsed.requiredWeek, rationale: parsed.reason },
    };
    try {
      deriveProcurementForecast({ baseline, current: placeholder(prior.packageCode) });
    } catch {
      throw new Error("The changed need-by week does not fit the project-week horizon");
    }
    const now = new Date().toISOString();
    const version = row.baseline_version + 1;
    const stored: StoredBaseline = { ...prior, baseline, reason: parsed.reason, createdBy: ctx.actor.userId,
      createdAt: now, version };
    const entry: HistoryEntry = { version: row.baseline_version, baseline: prior.baseline, reason: prior.reason,
      supersededAt: now, supersededReason: parsed.reason, supersededBaselineSha256: row.forecast_baseline_sha256! };
    await client.query(
      `update gc_gmail_test_inquiries
          set forecast_baseline = $2, forecast_baseline_sha256 = $3, baseline_version = $4,
              baseline_history = baseline_history || $5::jsonb
        where id = $1`,
      [row.id, stored, canonicalHash(stored), version, JSON.stringify([entry])]);
    await client.query("commit");
    return { baseline: stored, sha256: canonicalHash(stored), version, superseded: entry };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
