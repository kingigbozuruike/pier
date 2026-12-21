import type { Actor } from "../actor";
import { getPool, type Db } from "../db/pool";
import { getProjectDocumentation } from "./service";
import type { Evidence, MergedValue } from "./register";

/**
 * The project's own register starts from its documents. One cited package on the intake page becomes
 * one register row carrying the source line, the date the document requires it, what it depends on and
 * its readiness, so the GC workspace reads the packages Pier already proposed instead of asking for a
 * hand-made takeoff. Nothing is invented here: a value is copied only where the merged reading has one
 * supported value, and a conflicting or missing value stays empty.
 *
 * Seeding is additive and idempotent. A row that exists — seeded earlier or made by hand — is left
 * alone, so re-reading or re-seeding never rewrites the register a person reviewed.
 */
export interface SeedResult { proposed: number; seeded: number }

const evidenceOf = <T>(value: MergedValue<T>): Evidence[] => value.state === "supported" ? value.evidence
  : value.state === "conflicting" ? value.alternatives.flatMap((alternative) => alternative.evidence) : [];

const one = <T>(value: MergedValue<T>): T | null => value.state === "supported" ? value.value : null;

const packageToken = /^[a-z][a-z0-9_]{0,63}$/;

export async function seedPackagesFromReadings(actor: Actor, projectId: string,
  db: Db = getPool()): Promise<SeedResult> {
  const view = await getProjectDocumentation(actor, projectId, db);
  const packages = view.register.packages;
  let seeded = 0;
  for (const pkg of packages) {
    const values: MergedValue<unknown>[] = [pkg.scope, pkg.quantity, pkg.needBy, pkg.releaseStart, pkg.dependsOn,
      pkg.readiness];
    const evidence = values.flatMap((value) => evidenceOf(value));
    const first = evidence[0];
    if (!first) continue;
    const code = packageToken.test(pkg.code) ? pkg.code : null;
    const needBy = one(pkg.needBy);
    const releaseStart = one(pkg.releaseStart);
    const dependsOn = one(pkg.dependsOn);
    const readiness = one(pkg.readiness);
    const documents = [...new Map(evidence.map((item) => [`${item.document}:${item.line}:${item.quote}`,
      { document: item.document, line: item.line, quote: item.quote }])).values()].slice(0, 20);
    const { rows } = await db.query<{ id: string }>(
      `insert into gc_package_register
         (org_id, project_id, label, package_code, code_verified, source_label, created_by, source,
          need_by_date, need_by_week, release_date, release_week, depends_on, readiness, documents)
       values ($1,$2,$3,$4,true,$5,$6,'documents',$7,$8,$9,$10,$11,$12,$13)
       on conflict do nothing returning id`,
      [actor.orgId, projectId, pkg.label.slice(0, 200), code,
        `${first.document} · line ${first.line}`.slice(0, 200), actor.userId,
        needBy?.date ?? null, needBy?.week ?? null, releaseStart?.date ?? null, releaseStart?.week ?? null,
        dependsOn && packageToken.test(dependsOn) ? dependsOn : null,
        readiness, JSON.stringify(documents)],
    );
    seeded += rows.length;
  }
  return { proposed: packages.length, seeded };
}
