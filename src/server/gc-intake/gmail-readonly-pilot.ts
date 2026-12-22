import type pg from "pg";
import { MailboxBusyError } from "./mailbox-busy";
import type { Db } from "../db/pool";
import { admissionHeaders, admitGmailBatch, classifyGmailMetadata, type AdmissionPolicy } from "./gmail-admission";
import {
  GmailReadOnlyConnector, gmailRedirectUri,
  type GmailConnectorConfig, type GmailHeaderPage, type GmailOperator, type GmailProviderRequest,
} from "../mail/gmail-readonly";
import { PostgresGmailVault } from "../mail/gmail-vault";
import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import { GmailPilotStore, type GmailPilotItem } from "../mail/gmail-pilot-store";

export interface ListedParts {
  /** False when the parts could not be listed, so the page never implies a message had none. */
  listed: boolean;
  files: { filename: string; mimeType: string; size: number }[];
}

export interface RetainedPollOptions {
  /**
   * Records the page's operator-facing inbox rows in the same transaction as the cursor advance. The
   * page's declared attachment parts are listed first.
   */
  record?: (db: Db, page: GmailHeaderPage, parts: Map<string, ListedParts>) => Promise<void>;
}

export class GmailReadOnlyPilot {
  private readonly connector: GmailReadOnlyConnector;

  constructor(
    private readonly db: pg.Pool, private readonly config: GmailConnectorConfig,
    private readonly policy: AdmissionPolicy, request: GmailProviderRequest,
  ) {
    if (policy.mailboxAddress.trim().toLowerCase() !== config.binding.email.trim().toLowerCase()) {
      throw new Error("Gmail admission mailbox binding mismatch");
    }
    this.connector = new GmailReadOnlyConnector(config, new PostgresGmailVault(db, config.operator.userId), request);
  }

  begin(operator: GmailOperator) {
    return this.connector.begin(operator);
  }

  private async exclusive<T>(run: () => Promise<T>) {
    const lock = JSON.stringify(["gmail-readonly", this.config.binding.orgId, this.config.binding.bindingId]);
    const client = await this.db.connect();
    let held = false;
    let discard = false;
    try {
      const { rows } = await client.query<{ held: boolean }>("select pg_try_advisory_lock(hashtextextended($1, 0)) as held", [lock]);
      held = rows[0]?.held === true;
      if (!held) throw new MailboxBusyError();
      return await run();
    } finally {
      if (held) {
        try {
          await client.query("select pg_advisory_unlock(hashtextextended($1, 0))", [lock]);
        } catch {
          discard = true;
        }
      }
      client.release(discard);
    }
  }

  async callback(operator: GmailOperator, request: Request, signal?: AbortSignal) {
    const url = new URL(request.url);
    const expected = new URL(gmailRedirectUri);
    const state = url.searchParams.getAll("state");
    const code = url.searchParams.getAll("code");
    const error = url.searchParams.getAll("error");
    const guard = {
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Content-Type": "text/plain; charset=utf-8",
    };
    const denial = error.length === 1 && !!error[0] && /^[a-z_]{1,64}$/.test(error[0]) && code.length === 0;
    const grant = error.length === 0 && code.length === 1 && !!code[0];
    if (request.method !== "GET" || url.origin !== expected.origin || url.pathname !== expected.pathname ||
        state.length !== 1 || !state[0] || (!denial && !grant)) {
      return new Response("Gmail authorization rejected.", { status: 400, headers: guard });
    }
    const nonce = state[0];
    let terminal = false;
    try {
      if (denial) {
        this.connector.deny(operator, nonce, signal);
        return new Response("Gmail authorization was declined.", { status: 410, headers: guard });
      }
      const authCode = code[0]!;
      await this.exclusive(() => this.connector.complete(operator, nonce, authCode, signal, () => { terminal = true; }));
      return new Response("Gmail test mailbox connected.", { headers: guard });
    } catch {
      return new Response("Gmail authorization could not be completed.", { status: terminal ? 410 : 400, headers: guard });
    }
  }

  async poll(operator: GmailOperator) {
    return this.exclusive(() => this.connector.poll(operator, async (page) => {
      const selected = new Map(page.map((item) => [item.messageId, admissionHeaders(item)]));
      await admitGmailBatch(this.db, this.config.binding, {
        async getHeaders(id) {
          const item = selected.get(id);
          if (!item) throw new Error("Gmail admission metadata unavailable");
          return item;
        },
      }, page, this.policy, { retentionMinutes: 1440, dedupRetentionMinutes: 60 });
    }));
  }

  /**
   * One metadata-only poll. It classifies the page for the expiring pilot store, optionally lists the
   * attachment parts each admitted message declares (names, types and sizes — never a byte), and hands
   * the page to `record` inside the same transaction as the cursor advance, so a page is either fully
   * recorded or not consumed. The mailbox lock is taken once here; nothing inside may take it again.
   */
  async pollRetained(operator: GmailOperator, options: RetainedPollOptions = {}) {
    return this.exclusive(async () => {
      await requireGmailRetentionHealthy(this.db);
      const store = new GmailPilotStore(this.db, this.config.binding, operator.userId, this.config.encryptionKey);
      return this.connector.pollAndCommit(operator, async (page, previous, next) => {
        const items: GmailPilotItem[] = page.map((item) => {
          const decision = classifyGmailMetadata(item, admissionHeaders(item), this.policy);
          return { messageId: item.messageId, disposition: decision.tier === "exclude" ? "excluded"
            : decision.tier === "candidate" ? "candidate" : "ambiguous" };
        });
        const parts = options.record ? await this.declaredParts(operator, page) : new Map();
        if (items.length === 0 && JSON.stringify(previous) === JSON.stringify(next)) {
          await requireGmailRetentionHealthy(this.db);
          return "advanced";
        }
        return store.commitPage(previous, next, items, requireGmailRetentionHealthy, options.record
          ? async (client) => { await options.record!(client, page, parts); } : undefined);
      });
    });
  }

  /**
   * The attachment parts each admitted message declares. A message whose parts cannot be listed is
   * recorded with `listed: false` so the page says the parts were not read instead of implying none.
   */
  private async declaredParts(operator: GmailOperator, page: GmailHeaderPage) {
    const parts = new Map<string, ListedParts>();
    for (const message of page) {
      if (classifyGmailMetadata(message, admissionHeaders(message), this.policy).tier === "exclude") continue;
      try {
        parts.set(message.messageId, { listed: true, files: (await this.connector.listTestAttachments(
          operator, message, () => requireGmailRetentionHealthy(this.db),
          () => requireGmailRetentionHealthy(this.db))).map((part) => ({
          filename: part.filename, mimeType: part.mimeType, size: part.size })) });
      } catch {
        parts.set(message.messageId, { listed: false, files: [] });
      }
    }
    return parts;
  }

  liveTest<T>(run: (connector: GmailReadOnlyConnector) => Promise<T>) {
    return this.exclusive(() => run(this.connector));
  }

  async disconnect(operator: GmailOperator) {
    return this.exclusive(() => this.connector.disconnect(operator));
  }
}
