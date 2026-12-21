import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import type pg from "pg";
import type { Db } from "../db/pool";
import type { GmailBinding, GmailCursor } from "./gmail-readonly";
import { PostgresGmailVault } from "./gmail-vault";

const maxBytes = 2 * 1024 * 1024;
const hour = 60 * 60 * 1000;
const durations = { excluded: hour, candidate: 24 * hour, ambiguous: 24 * hour, matched_evidence: 168 * hour };

export type GmailPilotItem =
  | { messageId: string; disposition: "excluded" | "candidate" | "ambiguous" }
  | { messageId: string; disposition: "matched_evidence"; bytes: Uint8Array };

type Stored = {
  disposition: GmailPilotItem["disposition"];
  review_message_id: string | null;
  sealed_evidence: Buffer | null;
  evidence_digest: string | null;
  expires_at: Date;
};

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const gmailPilotMessageKey = (id: string) => {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid Gmail pilot item");
  return hash(id);
};
const checkpoint = (cursor: GmailCursor) => [cursor.historyId, cursor.pageToken, cursor.resume?.count, cursor.resume?.prefix];

export class GmailPilotStore {
  private readonly sealKey: Buffer;
  private readonly digestKey: Buffer;

  constructor(
    private readonly db: pg.Pool, private readonly binding: GmailBinding,
    private readonly userId: string, key: Uint8Array,
    private readonly now = () => new Date(),
  ) {
    if (key.byteLength !== 32) throw new Error("Invalid Gmail pilot store key");
    this.sealKey = createHmac("sha256", key).update("gmail-pilot-store:seal:v1").digest();
    this.digestKey = createHmac("sha256", key).update("gmail-pilot-store:replay:v1").digest();
  }

  private scope() {
    return [this.binding.orgId, this.binding.bindingId, this.userId, this.binding.email.trim().toLowerCase()];
  }

  private aad(id: string, expiresAt: Date) {
    return Buffer.from(JSON.stringify(["gmail-pilot-store:v1", ...this.scope(), id, expiresAt.toISOString()]));
  }

  private seal(id: string, expiresAt: Date, bytes: Uint8Array) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.sealKey, iv);
    cipher.setAAD(this.aad(id, expiresAt));
    const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
  }

  /**
   * `record` runs inside the same transaction as the cursor advance and the item inserts, so a page's
   * admitted rows and the cursor that consumed them commit together or not at all.
   */
  async commitPage(previous: GmailCursor, next: GmailCursor, items: readonly GmailPilotItem[],
    ready?: (db: Db) => Promise<void>, record?: (db: Db) => Promise<void>) {
    if (![previous.historyId, next.historyId].every((id) => /^\d{1,32}$/.test(id)) ||
        BigInt(next.historyId) < BigInt(previous.historyId) ||
        (next.historyId === previous.historyId && !next.pageToken && !next.resume) ||
        items.length > 50 || JSON.stringify(checkpoint(previous)) === JSON.stringify(checkpoint(next)) ||
        items.some((item) => item.disposition === "matched_evidence" && (item.bytes.length < 1 || item.bytes.length > maxBytes)) ||
        items.reduce((total, item) => total + (item.disposition === "matched_evidence" ? item.bytes.length : 0), 0) > maxBytes * 4) {
      throw new Error("Gmail pilot page outside limits");
    }
    const keys = items.map((item) => gmailPilotMessageKey(item.messageId));
    if (new Set(keys).size !== keys.length) throw new Error("Duplicate Gmail pilot item");
    const client = await this.db.connect().catch(() => { throw new Error("Gmail pilot page not committed"); });
    let discard = false;
    const onClientError = () => { discard = true; };
    client.on("error", onClientError);
    try {
      await client.query("begin");
      const advanced = await new PostgresGmailVault(client, this.userId).advance(this.binding, previous, next);
      if (!advanced) {
        await client.query("rollback");
        return "cursor_conflict";
      }
      const recordedAt = this.now();
      for (const [index, item] of items.entries()) {
        const key = keys[index]!;
        const expiresAt = new Date(recordedAt.getTime() + durations[item.disposition]);
        const reviewId = item.disposition === "candidate" || item.disposition === "ambiguous" ? item.messageId : null;
        const digest = item.disposition === "matched_evidence"
          ? createHmac("sha256", this.digestKey).update(key).update(item.bytes).digest("hex") : null;
        const evidence = item.disposition === "matched_evidence" ? this.seal(key, expiresAt, item.bytes) : null;
        const inserted = await client.query(
          `insert into gc_gmail_pilot_items
           (org_id,binding_id,message_key,disposition,review_message_id,sealed_evidence,evidence_digest,recorded_at,expires_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict do nothing`,
          [this.binding.orgId, this.binding.bindingId, key, item.disposition, reviewId, evidence, digest, recordedAt, expiresAt],
        );
        if (!inserted.rowCount) {
          const { rows } = await client.query<Stored>(
            `select disposition, review_message_id, evidence_digest from gc_gmail_pilot_items
             where (org_id,binding_id,message_key) = ($1,$2,$3)`,
            [this.binding.orgId, this.binding.bindingId, key],
          );
          const prior = rows[0];
          if (!prior || prior.disposition !== item.disposition || prior.review_message_id !== reviewId || prior.evidence_digest !== digest) {
            throw new Error("Gmail pilot replay conflict");
          }
        }
      }
      await ready?.(client);
      await record?.(client);
      await client.query("commit");
      return "advanced";
    } catch {
      if (!discard) await client.query("rollback").catch(() => { discard = true; });
      throw new Error("Gmail pilot page not committed");
    } finally {
      client.release(discard);
      client.off("error", onClientError);
    }
  }

  async get(messageId: string) {
    const id = gmailPilotMessageKey(messageId);
    try {
      const { rows } = await this.db.query<Stored>(
        `select i.disposition, i.review_message_id, i.sealed_evidence, i.expires_at
         from gc_gmail_pilot_items i join gc_gmail_readonly_accounts a using (org_id,binding_id)
         join memberships m on (m.org_id,m.user_id) = (a.org_id,a.user_id)
         where (i.org_id,i.binding_id,a.user_id,a.mailbox_address,i.message_key) = ($1,$2,$3,$4,$5)
           and m.role = 'admin' and i.expires_at > $6 and i.disposition <> 'excluded'`,
        [...this.scope(), id, this.now()],
      );
      const row = rows[0];
      if (!row) return null;
      if (!row.sealed_evidence) return { disposition: row.disposition, reviewMessageId: row.review_message_id };
      const data = row.sealed_evidence;
      const decipher = createDecipheriv("aes-256-gcm", this.sealKey, data.subarray(0, 12));
      decipher.setAAD(this.aad(id, row.expires_at));
      decipher.setAuthTag(data.subarray(12, 28));
      return { disposition: row.disposition, bytes: Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]) };
    } catch {
      throw new Error("Gmail pilot item unavailable");
    }
  }

  async remove(messageId: string) {
    const id = gmailPilotMessageKey(messageId);
    try {
      const { rowCount } = await this.db.query(
        `delete from gc_gmail_pilot_items i using gc_gmail_readonly_accounts a, memberships m
         where (a.org_id,a.binding_id) = (i.org_id,i.binding_id)
           and (m.org_id,m.user_id) = (a.org_id,a.user_id) and m.role = 'admin'
           and (i.org_id,i.binding_id,a.user_id,a.mailbox_address,i.message_key) = ($1,$2,$3,$4,$5)`,
        [...this.scope(), id],
      );
      return rowCount === 1;
    } catch {
      throw new Error("Gmail pilot item could not be removed");
    }
  }
}
