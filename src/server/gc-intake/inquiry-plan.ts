import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { requireProject } from "../access";
import { recordAudit } from "../audit";
import { canonicalHash } from "../sourcing/canonical";
import { getProjectDocumentation } from "../project-intake/service";
import { describeOpenItem } from "../project-intake/reading";
import { returnByDate } from "./reply-clock";
import { composeInquiryBody, distinctOpenItems, readinessLabel } from "./inquiry-draft";
import { documentContentType } from "./inquiry-mime";
import { contactsForPackage, type TradeDirectoryContact } from "./trade-directory";
import type { LiveContext } from "./gmail-live-test";

/**
 * The inquiry plan: which of the project's own cited packages can be taken to market, which approved
 * directory contact may be asked about each one, and what the operator has already prepared. Nothing
 * here is invented — a package, its scope, its need-by and its design maturity all come from the
 * document register the project was opened from, with the message-body package table kept as the
 * fallback for a project whose documents cite none.
 */
export interface InquiryPlanContact {
  id: string;
  name: string;
  company: string;
  trade: string;
  address: string;
  relationship: string;
  /** Preferred relationships are the recommendation; an alternate is offered for a like-for-like comparison. */
  recommended: boolean;
  /** The inquiry already prepared for this package and contact, when there is one. */
  existing: { id: string; status: "draft" | "approved" | "sending" | "provider_accepted" | "uncertain" } | null;
}

export interface InquiryPlanDocument {
  id: string; artifactId: string; filename: string; contentType: string; byteSize: number; sha256: string;
}

export interface InquiryPlanPackage {
  code: string;
  label: string;
  scope: string | null;
  scopeSource: string | null;
  needBy: string | null;
  /** The same need-by as a project week, so a later baseline can be prefilled from it. */
  needByWeek: number | null;
  readiness: string | null;
  dependsOn: string | null;
  informationNeeded: string[];
  /** What the documents still leave open for this package alone, one line per reference, as the trade is told. */
  openItems: string[];
  /** The project documents that cite this package; they are what an inquiry may carry. */
  documents: InquiryPlanDocument[];
  attachments: InquiryPlanDocument[];
  /** Why no inquiry can be prepared for this package, when none can. */
  blocked: string | null;
  source: "documents" | "message";
  contacts: InquiryPlanContact[];
}

export interface InquiryPlan {
  project: { id: string; name: string; jobReference: string | null };
  packages: InquiryPlanPackage[];
  model: { ready: boolean; reason: string };
  directory: { configured: boolean; reason: string | null; hosts: number };
  /** The operator can prepare inquiries at all, and why not when they cannot. */
  ready: boolean;
  reason: string;
}

const maxAttachmentBytes = 4 * 1024 * 1024;
const maxAttachmentTotalBytes = 6 * 1024 * 1024;
const maxAttachments = 3;

const oneLine = (value: string) => value.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();

async function projectDocuments(db: pg.Pool, orgId: string, projectId: string) {
  const { rows } = await db.query<InquiryPlanDocument>(
    `select d.id, a.id as "artifactId", a.original_filename as filename, a.content_type as "contentType",
            a.byte_size::int as "byteSize", a.sha256
       from gc_project_documents d join artifacts a on a.org_id = d.org_id and a.id = d.artifact_id
       left join gc_project_document_replacements rep on rep.org_id = d.org_id and rep.document_id = d.id
      where d.org_id = $1 and d.project_id = $2 and rep.id is null
      order by d.received_at, a.original_filename, d.id`,
    [orgId, projectId],
  );
  return rows;
}

/** The documents citing one package, in the order they were received, capped so the message stays sendable. */
function attachable(documents: InquiryPlanDocument[], citedIds: string[]) {
  const selected: InquiryPlanDocument[] = [];
  let total = 0;
  for (const document of documents.filter((item) => citedIds.includes(item.id))) {
    if (selected.length >= maxAttachments || document.byteSize > maxAttachmentBytes
      || total + document.byteSize > maxAttachmentTotalBytes) continue;
    selected.push(document);
    total += document.byteSize;
  }
  return selected;
}

const needByText = (needBy: { date: string | null; week: number | null } | null) =>
  !needBy ? null : needBy.week !== null && needBy.date !== null ? `week ${needBy.week} (${needBy.date})`
    : needBy.week !== null ? `week ${needBy.week}` : needBy.date;

/**
 * The wording of a package's scope an inquiry quotes. Among wordings of the same standing the one that
 * names the package best wins, and the order the register put them in breaks a tie, so a schedule note
 * about a rating or a program remark about the tower is never taken for the package's scope.
 */
export function pickScope<T extends { value: { text: string } }>(wordings: T[], pkg: { code: string; label: string }) {
  const nameWords = [...new Set(`${pkg.label} ${pkg.code}`.toLowerCase().match(/[a-z]{4,}/g) ?? [])];
  const named = (text: string) => nameWords.filter((word) => text.toLowerCase().includes(word)).length;
  return wordings.map((item, order) => ({ item, order, score: named(item.value.text) }))
    .sort((left, right) => right.score - left.score || left.order - right.order)[0]?.item;
}

/** The packages a project carries from its own documents, or from the package table of the message it was opened from. */
async function planPackages(ctx: LiveContext, projectId: string) {
  const documents = await projectDocuments(ctx.db, ctx.binding.orgId, projectId);
  const documentation = await getProjectDocumentation(ctx.actor, projectId, ctx.db);
  const cited: { code: string; label: string; scope: string | null; scopeSource: string | null;
    needBy: string | null; needByWeek: number | null; readiness: string | null; dependsOn: string | null;
    informationNeeded: string[]; openItems: string[]; documents: InquiryPlanDocument[]; source: "documents" }[] = [];
  const allOwed = new Set(documentation.register.openItems.map(describeOpenItem));
  for (const pkg of documentation.register.packages) {
    // Two documents may describe one package's scope differently. The one that lists the packages
    // speaks first, and among wordings of the same standing the one that names the package best is
    // quoted, so a schedule note about a rating or a program remark about the tower is never taken for
    // the package's scope. The disagreement still travels with the package as an open item.
    const chosen = pickScope(pkg.scope.state === "supported" ? [{ value: pkg.scope.value, evidence: pkg.scope.evidence }]
      : pkg.scope.state === "conflicting" ? pkg.scope.alternatives : [], pkg);
    const scope = chosen?.value.text ?? null;
    const evidence = chosen?.evidence[0] ?? null;
    const needBy = pkg.needBy.state === "supported" ? pkg.needBy.value : null;
    const readiness = pkg.readiness.state === "supported" ? pkg.readiness.value : null;
    const dependsOn = pkg.dependsOn.state === "supported" ? pkg.dependsOn.value : null;
    const label = pkg.label;
    // An open item belongs to the packages its own row names, not to whichever label shares a word with it.
    const owedForPackage = distinctOpenItems(documentation.register.openItems
      .filter((item) => item.affects.includes(pkg.code)).map(describeOpenItem));
    cited.push({
      code: pkg.code, label, scope: scope ? oneLine(scope) : null,
      scopeSource: evidence ? `${evidence.document} · line ${evidence.line}` : null,
      needBy: needByText(needBy), needByWeek: needBy?.week ?? null, readiness, dependsOn,
      // What the documents leave open for this package: their own missing-input lines plus any
      // disagreement the register flagged, named with the package so the screen reads plainly.
      informationNeeded: [...owedForPackage,
        ...documentation.register.informationNeeded
          .filter((item) => !allOwed.has(item.text) && item.text.toLowerCase().includes(label.toLowerCase().split(" ")[0] ?? ""))
          .map((item) => item.text), ...pkg.ambiguities.map((text) => `${label}: ${text}`)].slice(0, 4),
      openItems: owedForPackage,
      documents: documents.filter((item) => pkg.documents.includes(item.id)),
      source: "documents",
    });
  }
  if (cited.length) return cited;
  // Fallback: a project whose message carried an explicit package table but no readable documents.
  const { rows } = await ctx.db.query<{ packages: { state: string; packages?: { code: string; scope: string | null;
    needByWeek: number | null; dependsOn: string | null; location: string }[] } }>(
    `select packages from gc_gmail_live_intakes
      where org_id = $1 and binding_id = $2 and project_id = $3 and decision in ('create','link')
      order by created_at desc, id limit 1`,
    [ctx.binding.orgId, ctx.binding.bindingId, projectId],
  );
  const table = rows[0]?.packages;
  if (table?.state !== "found" || !table.packages?.length) return [];
  return table.packages.map((row) => ({
    code: row.code, label: row.code, scope: row.scope ? oneLine(row.scope) : null,
    scopeSource: row.location, needBy: row.needByWeek === null ? null : `week ${row.needByWeek}`,
    needByWeek: row.needByWeek,
    readiness: null, dependsOn: row.dependsOn, informationNeeded: [], openItems: [],
    documents: [], source: "message" as const,
  }));
}

/**
 * One plan for one project: cited packages, each with the approved contacts that may be invited on
 * it. A contact that already has an inquiry for the package is shown as prepared rather than offered
 * again, so the screen can never queue a second message to the same person about the same package.
 */
export async function loadInquiryPlan(ctx: LiveContext, projectId: string, options: {
  modelReady: boolean; modelReason: string;
}): Promise<InquiryPlan> {
  const project = await requireProject(ctx.db, ctx.actor, projectId);
  const packages = await planPackages(ctx, projectId);
  const prepared = packages.length ? (await ctx.db.query<{ id: string; package_code: string; contact_id: string;
    status: InquiryPlanContact["existing"] extends null ? never : "draft" | "approved" | "sending" | "provider_accepted" | "uncertain" }>(
    `select id, package_code, contact_id, status from gc_gmail_test_inquiries
      where (org_id,binding_id) = ($1,$2) and project_id = $3 and expires_at > clock_timestamp()
      order by created_at desc, id`,
    [ctx.binding.orgId, ctx.binding.bindingId, projectId])).rows : [];
  const existingFor = (code: string, contactId: string) =>
    prepared.find((row) => row.package_code === code && row.contact_id === contactId) ?? null;
  const plan: InquiryPlanPackage[] = packages.map((pkg) => {
    const eligible = contactsForPackage(ctx.directory, pkg.code);
    const preferred = eligible.filter((contact) => /^preferred/i.test(contact.relationship));
    const recommendedIds = new Set((preferred.length ? preferred : eligible.slice(0, 1)).map((contact) => contact.id));
    const contacts = eligible.map((contact: TradeDirectoryContact) => ({
      id: contact.id, name: contact.contactName, company: contact.company, trade: contact.trade,
      address: contact.address, relationship: contact.relationship, recommended: recommendedIds.has(contact.id),
      existing: existingFor(pkg.code, contact.id),
    }));
    const attachments = attachable(pkg.documents, pkg.documents.map((item) => item.id));
    const blocked = !pkg.scope ? "The documents give this package no scope line, so there is nothing to ask about."
      : pkg.source === "documents" && !attachments.length ? "None of the documents citing this package can be attached "
        + `(each must be under ${maxAttachmentBytes / 1024 / 1024} MB and the set under ${maxAttachmentTotalBytes / 1024 / 1024} MB).`
        : !contacts.length ? "No approved trade directory contact is listed for this package."
          : contacts.every((contact) => contact.existing) ? "Every eligible contact already has an inquiry for this package." : null;
    return { ...pkg, attachments, blocked, contacts };
  });
  const directoryReason = ctx.directoryError ?? (ctx.directory.length ? null
    : "The approved trade directory is empty, so no recipient is approved.");
  return {
    project: { id: project.id, name: project.name, jobReference: project.jobReference ?? null },
    packages: plan,
    model: { ready: options.modelReady, reason: options.modelReason },
    directory: { configured: !!ctx.directory.length, reason: directoryReason,
      hosts: new Set(ctx.directory.map((contact) => contact.address.split("@")[1] ?? "").filter(Boolean)).size },
    ready: options.modelReady && !directoryReason && plan.some((pkg) => !pkg.blocked),
    reason: !options.modelReady ? options.modelReason
      : directoryReason ?? (plan.length ? "" : "This project's documents cite no package yet."),
  };
}

const sendable = /^[\x20-\x7e]+$/;

/**
 * The exact message one package and one approved contact become: the body, the subject, the documents
 * it carries and the digest-pinned facts it rests on. Preparing and re-preparing an unapproved draft
 * both build it here, so the same plan always gives the same envelope.
 */
function inquiryEnvelope(ctx: LiveContext, project: InquiryPlan["project"], projectId: string, pkg: InquiryPlanPackage,
  contact: InquiryPlanContact, fixed: { returnBy: string; rfcMessageId: string }) {
  if (!pkg.scope) throw new Error("The documents give this package no scope line");
  const bodyText = composeInquiryBody({
    projectName: project.name, jobReference: project.jobReference,
    packageLabel: pkg.label, packageCode: pkg.code, scope: pkg.scope,
    needBy: pkg.needBy, readiness: pkg.readiness, dependsOn: pkg.dependsOn,
    informationNeeded: pkg.openItems, counterpart: { company: contact.company,
      contactName: contact.name, trade: contact.trade },
    documentNames: pkg.attachments.map((item) => item.filename), returnBy: fixed.returnBy,
  });
  const subject = oneLine(`${project.name}${project.jobReference ? ` (${project.jobReference})` : ""}`
    + ` - ${pkg.label}: preliminary lead time and budget`).slice(0, 180);
  // A header is ASCII; a name that is not cannot be folded into one without changing it.
  if (!sendable.test(subject)) {
    throw new Error("The project name or package label has characters a mail subject cannot carry, so no inquiry was prepared");
  }
  return {
    purpose: "pier_gmail_test_inquiry" as const,
    from: ctx.binding.email.trim().toLowerCase(),
    to: contact.address.trim().toLowerCase(),
    subject, bodyText, returnBy: fixed.returnBy, rfcMessageId: fixed.rfcMessageId,
    projectId,
    package: { code: pkg.code, scope: pkg.scope, needByWeek: pkg.needByWeek },
    counterparty: { id: contact.id, trade: contact.trade, company: contact.company, address: contact.address },
    source: { kind: "documents" as const, projectId, packageCode: pkg.code,
      planSha256: canonicalHash({ code: pkg.code, scope: pkg.scope, scopeSource: pkg.scopeSource,
        needBy: pkg.needBy, readiness: pkg.readiness, dependsOn: pkg.dependsOn }),
      documents: pkg.attachments.map((item) => item.id) },
    attachments: pkg.attachments.map((item) => ({ documentId: item.id, artifactId: item.artifactId,
      filename: item.filename, contentType: documentContentType(item.filename, item.contentType),
      sha256: item.sha256, byteSize: item.byteSize })),
    readiness: readinessLabel(pkg.readiness),
  };
}

const packageToken = (value: string) => /^[a-z][a-z0-9_]{0,63}$/.test(value);
const contactToken = (value: string) => /^[a-z][a-z0-9_-]{2,63}$/.test(value);

export interface PreparedInquiry {
  id: string; packageCode: string; contactId: string; recipient: string; subject: string;
  bodyText: string; sha256: string; attachments: string[];
}

export interface PrepareResult {
  prepared: PreparedInquiry[];
  skipped: { packageCode: string; contactId: string; reason: string }[];
}

/**
 * Prepare the inquiries the operator selected. Each one is grounded in the register row the plan read,
 * addressed to the exact approved directory contact, and pinned by digest with the documents it
 * carries; preparing is not sending, and every draft still needs its own approval before a send.
 */
export async function prepareLiveInquiries(ctx: LiveContext, projectId: string, selections: {
  packageCode: string; contactId: string;
}[], options: { enabled: boolean }): Promise<PrepareResult> {
  const parsed = selections.map((selection) => {
    if (!packageToken(selection.packageCode) || !contactToken(selection.contactId)) {
      throw new Error("That package or contact is not one this project's plan names");
    }
    return { packageCode: selection.packageCode, contactId: selection.contactId };
  });
  const unique = [...new Map(parsed.map((item) => [`${item.packageCode}:${item.contactId}`, item])).values()];
  if (!unique.length) throw new Error("Tick at least one contact to prepare an inquiry for");
  if (unique.length > 24) throw new Error("Prepare at most 24 inquiries at a time");
  const plan = await loadInquiryPlan(ctx, projectId, { modelReady: options.enabled,
    modelReason: options.enabled ? "" : "Inquiry drafting needs the model gate." });
  if (!ctx.directory.length) throw new Error(ctx.directoryError ?? "No approved trade directory contact is configured.");
  const prepared: PreparedInquiry[] = [];
  const skipped: PrepareResult["skipped"] = [];
  const returnBy = returnByDate(new Date());
  for (const selection of unique) {
    const pkg = plan.packages.find((item) => item.code === selection.packageCode);
    const contact = pkg?.contacts.find((item) => item.id === selection.contactId);
    if (!pkg || !contact) {
      skipped.push({ ...selection, reason: "That package and contact are not in this project's plan." });
      continue;
    }
    if (contact.existing) {
      skipped.push({ ...selection, reason: `An inquiry for this package was already prepared for ${contact.company}.` });
      continue;
    }
    if (pkg.blocked || !pkg.scope) {
      skipped.push({ ...selection, reason: pkg.blocked ?? "The documents give this package no scope line." });
      continue;
    }
    const envelope = inquiryEnvelope(ctx, plan.project, projectId, pkg, contact, { returnBy, rfcMessageId: `<pier-${randomUUID()}@pier.local>` });
    const { subject, bodyText } = envelope;
    const sourceKey = await projectSourceKey(ctx, projectId);
    const sha256 = canonicalHash(envelope);
    const { rows } = await ctx.db.query<{ id: string }>(
      `insert into gc_gmail_test_inquiries
         (org_id,binding_id,project_id,source_message_key,package_code,contact_id,proposal,envelope,envelope_sha256,expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,now() + interval '168 hours') returning id`,
      [ctx.binding.orgId, ctx.binding.bindingId, projectId, sourceKey, pkg.code, contact.id,
        { kind: "document_register", package: pkg.code, scope: pkg.scope, source: pkg.scopeSource }, envelope, sha256],
    ).catch((error: unknown) => {
      if ((error as { code?: string }).code === "23505") {
        throw new Error(`An inquiry for ${pkg.label} and ${contact.company} was already prepared`);
      }
      throw error;
    });
    prepared.push({ id: rows[0]!.id, packageCode: pkg.code, contactId: contact.id, recipient: contact.address,
      subject, bodyText, sha256, attachments: pkg.attachments.map((item) => item.filename) });
  }
  return { prepared, skipped };
}

/**
 * Prepare an unapproved draft again from the plan as it reads today, so a draft written under older
 * wording or an older document type is never what a person is asked to approve. Only a draft nobody has
 * approved, claimed or sent is touched; its recipient, return-by date and message identity stay as they
 * were, an approved or sent inquiry is never changed, and each rewrite leaves an audit line carrying the
 * digest it replaced and the digest that replaced it. A draft whose wording is already current is left alone.
 */
export async function refreshDraftInquiries(ctx: LiveContext, projectId: string) {
  const { rows } = await ctx.db.query<{ id: string; package_code: string; contact_id: string; envelope_sha256: string;
    envelope: { returnBy: string; rfcMessageId: string } }>(
    `select id, package_code, contact_id, envelope_sha256, envelope from gc_gmail_test_inquiries
      where (org_id,binding_id) = ($1,$2) and project_id = $3 and status = 'draft' and approved_at is null
        and attempt_id is null and expires_at > clock_timestamp()
      order by created_at, id`,
    [ctx.binding.orgId, ctx.binding.bindingId, projectId]);
  if (!rows.length) return 0;
  const plan = await loadInquiryPlan(ctx, projectId, { modelReady: true, modelReason: "" });
  let rewritten = 0;
  for (const row of rows) {
    const pkg = plan.packages.find((item) => item.code === row.package_code);
    const contact = pkg?.contacts.find((item) => item.id === row.contact_id);
    if (!pkg || !contact || !pkg.scope) continue;
    const envelope = inquiryEnvelope(ctx, plan.project, projectId, pkg, contact,
      { returnBy: row.envelope.returnBy, rfcMessageId: row.envelope.rfcMessageId });
    const sha256 = canonicalHash(envelope);
    if (sha256 === row.envelope_sha256) continue;
    const { rowCount } = await ctx.db.query(
      `update gc_gmail_test_inquiries set envelope = $2, envelope_sha256 = $3,
              proposal = jsonb_set(proposal, '{scope}', to_jsonb($4::text))
        where id = $1 and status = 'draft' and approved_at is null and attempt_id is null and envelope_sha256 = $5`,
      [row.id, envelope, sha256, pkg.scope, row.envelope_sha256]);
    if (rowCount !== 1) continue;
    await recordAudit(ctx.db, ctx.actor, { eventType: "inquiry_draft_prepared_again", entityType: "gc_gmail_test_inquiry",
      entityId: row.id, projectId, metadata: { packageCode: row.package_code, contactId: row.contact_id,
        replacedSha256: row.envelope_sha256, envelopeSha256: sha256 } });
    rewritten += 1;
  }
  return rewritten;
}

/**
 * The row identity an inquiry for this project shares: the intake message that opened or last revised
 * it, or a stable project-derived key for a project opened from an upload. Two inquiries for the same
 * message, package and contact are refused by the table's own unique index.
 */
async function projectSourceKey(ctx: LiveContext, projectId: string) {
  const { rows } = await ctx.db.query<{ source_message_key: string }>(
    `select source_message_key from gc_gmail_live_intakes
      where org_id = $1 and binding_id = $2 and project_id = $3 and decision in ('create','link')
      order by created_at desc, id limit 1`,
    [ctx.binding.orgId, ctx.binding.bindingId, projectId],
  );
  return rows[0]?.source_message_key ?? createHash("sha256").update(`project:${projectId}`).digest("hex");
}
