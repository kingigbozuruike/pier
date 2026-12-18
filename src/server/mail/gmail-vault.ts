import type { Db } from "../db/pool";
import type { GmailAccount, GmailBinding, GmailCursor, GmailReadOnlyVault } from "./gmail-readonly";

type AccountRow = {
  provider_subject: string; sealed_refresh_token: string; history_id: string; page_token: string | null;
  resume_count: number | null; resume_prefix: string | null;
};
const fields = "provider_subject, sealed_refresh_token, history_id, page_token, resume_count, resume_prefix";
const toAccount = (row?: AccountRow): GmailAccount | null => row ? {
  subject: row.provider_subject,
  sealedRefreshToken: row.sealed_refresh_token,
  cursor: {
    historyId: row.history_id,
    ...(row.page_token ? { pageToken: row.page_token } : {}),
    ...(row.resume_count && row.resume_prefix ? { resume: { count: row.resume_count, prefix: row.resume_prefix } } : {}),
  },
} : null;

export class PostgresGmailVault implements GmailReadOnlyVault {
  constructor(private readonly db: Db, private readonly userId: string) {}

  private scope(binding: GmailBinding) {
    return [binding.orgId, binding.bindingId, this.userId, binding.email.trim().toLowerCase()];
  }

  async get(binding: GmailBinding) {
    const { rows } = await this.db.query<AccountRow>(
      `select ${fields} from gc_gmail_readonly_accounts a
       where (org_id,binding_id,user_id,mailbox_address) = ($1,$2,$3,$4)
       and exists (select 1 from memberships m where (m.org_id,m.user_id) = (a.org_id,a.user_id) and m.role = 'admin')`,
      this.scope(binding),
    );
    return toAccount(rows[0]);
  }

  async insert(binding: GmailBinding, account: GmailAccount) {
    const { rowCount } = await this.db.query(
      `insert into gc_gmail_readonly_accounts
         (org_id,binding_id,user_id,mailbox_address,provider_subject,sealed_refresh_token,history_id,page_token)
       select $1,$2,$3,$4,$5,$6,$7,$8 from memberships where (org_id,user_id) = ($1,$3) and role = 'admin'
       on conflict do nothing`,
      [...this.scope(binding), account.subject, account.sealedRefreshToken, account.cursor.historyId, account.cursor.pageToken ?? null],
    );
    return rowCount === 1;
  }

  async advance(binding: GmailBinding, previous: GmailCursor, next: GmailCursor) {
    const { rowCount } = await this.db.query(
      `update gc_gmail_readonly_accounts a set history_id = $9, page_token = $10, resume_count = $11, resume_prefix = $12
       where (org_id,binding_id,user_id,mailbox_address,history_id) = ($1,$2,$3,$4,$5)
         and page_token is not distinct from $6
         and resume_count is not distinct from $7 and resume_prefix is not distinct from $8
         and exists (select 1 from memberships m where (m.org_id,m.user_id) = (a.org_id,a.user_id) and m.role = 'admin')`,
      [
        ...this.scope(binding), previous.historyId, previous.pageToken ?? null,
        previous.resume?.count ?? null, previous.resume?.prefix ?? null,
        next.historyId, next.pageToken ?? null, next.resume?.count ?? null, next.resume?.prefix ?? null,
      ],
    );
    return rowCount === 1;
  }

  async disconnect(binding: GmailBinding) {
    const { rows } = await this.db.query<AccountRow>(
      `with removed as (
         delete from gc_gmail_readonly_accounts
         where (org_id,binding_id,user_id,mailbox_address) = ($1,$2,$3,$4)
         returning org_id,binding_id,${fields}
       ), markers as (
         delete from gc_gmail_admission_markers m using removed r
         where (m.org_id,m.binding_id) = (r.org_id,r.binding_id)
       ) select ${fields} from removed`,
      this.scope(binding),
    );
    return toAccount(rows[0]);
  }
}

export async function purgeGmailRetention(db: Db) {
  await db.query("delete from gc_gmail_admission_markers where expires_at <= now()");
}

export function scheduleGmailRetention(db: Db, onFailure: () => void) {
  let running = false;
  const purge = async () => {
    if (running) return;
    running = true;
    try {
      await purgeGmailRetention(db);
    } catch {
      onFailure();
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void purge(), 60_000);
  timer.unref();
  void purge();
  return () => clearInterval(timer);
}
