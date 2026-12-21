import type pg from "pg";
import type { Db } from "../db/pool";
import { admissionHeaders, admitGmailBatch, classifyGmailMetadata, type AdmissionPolicy } from "./gmail-admission";
import {
  GmailReadOnlyConnector, gmailRedirectUri,
  type GmailConnectorConfig, type GmailHeaderPage, type GmailOperator, type GmailProviderRequest,
} from "../mail/gmail-readonly";
import { PostgresGmailVault } from "../mail/gmail-vault";
import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import { GmailPilotStore, type GmailPilotItem } from "../mail/gmail-pilot-store";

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
      if (!held) throw new Error("Gmail mailbox operation in progress");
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

  async pollRetained(operator: GmailOperator) {
    return this.exclusive(async () => {
      await requireGmailRetentionHealthy(this.db);
      const store = new GmailPilotStore(this.db, this.config.binding, operator.userId, this.config.encryptionKey);
      return this.connector.pollAndCommit(operator, async (page, previous, next) => {
        const items: GmailPilotItem[] = page.map((item) => {
          const decision = classifyGmailMetadata(item, admissionHeaders(item), this.policy);
          return { messageId: item.messageId, disposition: decision.tier === "exclude" ? "excluded"
            : decision.tier === "candidate" ? "candidate" : "ambiguous" };
        });
        if (items.length === 0 && JSON.stringify(previous) === JSON.stringify(next)) {
          await requireGmailRetentionHealthy(this.db);
          return "advanced";
        }
        return store.commitPage(previous, next, items, requireGmailRetentionHealthy);
      });
    });
  }

  /**
   * One metadata-only poll that also records the operator-facing inbox rows for the page it consumed.
   * `items` classifies the page for the expiring pilot store and may read declared attachment parts
   * (never their bytes); `record` writes the inbox rows in the same transaction as the cursor advance.
   */
  async pollInbox(operator: GmailOperator, options: {
    items: (page: GmailHeaderPage) => Promise<{ stored: GmailPilotItem[] }>;
    record: (db: Db, page: GmailHeaderPage) => Promise<void>;
  }) {
    return this.exclusive(async () => {
      await requireGmailRetentionHealthy(this.db);
      const store = new GmailPilotStore(this.db, this.config.binding, operator.userId, this.config.encryptionKey);
      return this.connector.pollAndCommit(operator, async (page, previous, next) => {
        const { stored } = await options.items(page);
        if (stored.length === 0 && JSON.stringify(previous) === JSON.stringify(next)) {
          await requireGmailRetentionHealthy(this.db);
          return "advanced";
        }
        return store.commitPage(previous, next, stored, requireGmailRetentionHealthy, async (client) => {
          // The retention lease is rechecked inside the transaction before any row is written.
          await options.record(client, page);
        });
      });
    });
  }

  liveTest<T>(run: (connector: GmailReadOnlyConnector) => Promise<T>) {
    return this.exclusive(() => run(this.connector));
  }

  async disconnect(operator: GmailOperator) {
    return this.exclusive(() => this.connector.disconnect(operator));
  }
}
