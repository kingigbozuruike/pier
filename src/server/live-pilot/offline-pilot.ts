import { mkdir, readFile, writeFile } from "node:fs/promises";
import { MailboxBusyError } from "../gc-intake/mailbox-busy";
import path from "node:path";
import type pg from "pg";
import type { Db } from "../db/pool";
import type { GmailAttachmentPart, GmailHeaderPage } from "../mail/gmail-readonly";
import type { ListedParts } from "../gc-intake/gmail-readonly-pilot";
import type { LiveConnector, LiveMailbox } from "../gc-intake/gmail-live-test";
import { gmailPilotMessageKey } from "../mail/gmail-pilot-store";

/**
 * A mailbox that never leaves this machine.
 *
 * The pilot's live transport is Gmail and its model is Anthropic; the browser run and the tests use
 * this stand-in instead, so the screen, the admission rules, the interpretation record and the send
 * gates are exercised end to end without a provider call. The messages, the attachment bytes and the
 * model answers are fixtures; nothing here reaches a network or invents an outcome that a fixture did
 * not state.
 *
 * The mailbox has the same shape as the connected one: one history of messages handed out once each,
 * a body per message, declared attachment parts, and a send that records what it submitted. A send
 * files the reply the participant playbook says that counterpart sends next, into the same thread, so
 * the reply-detection path sees a real inbound message on the next poll.
 */
export interface OfflineMessage {
  messageId: string;
  threadId: string;
  from: string;
  subject: string;
  authentication: string;
  receivedAt: string;
  body: string;
  bodyFile?: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: { filename: string; path: string; mimeType: string }[];
}

export interface OfflineReply {
  /** The directory address the inquiry went to. */
  to: string;
  messageId: string;
  from: string;
  subject: string;
  authentication: string;
  bodyFile: string;
  delay: number;
}

interface OfflineState {
  delivered: string[];
  replies: (OfflineMessage & { dueAt: number })[];
  sent: { messageId: string; threadId: string; rfcMessageId: string; to: string; subject: string; at: number }[];
}

export interface OfflineFixture {
  root: string;
  mailbox: { messages: OfflineMessage[] };
  replies: OfflineReply[];
}

export class OfflinePilotError extends Error {}

const readJson = async <T>(file: string, fallback: T): Promise<T> => {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return fallback;
  }
};

/** The fixture the run was started with: messages, scripted replies and the attachment bytes beside them. */
export async function loadOfflineFixture(dir: string): Promise<OfflineFixture> {
  const mailbox = await readJson<OfflineFixture["mailbox"]>(path.join(dir, "mailbox.json"), { messages: [] });
  const replies = await readJson<OfflineReply[]>(path.join(dir, "replies.json"), []);
  if (!mailbox.messages.length) throw new OfflinePilotError("The offline mailbox has no fixture message to read.");
  return { root: dir, mailbox, replies };
}

/**
 * One mailbox state on disk beside the app's private evidence directory. It is a run's own mailbox,
 * so two tabs share it, a reload keeps what was already delivered, and a restart resumes rather than
 * replaying every message.
 */
export class OfflineStore {
  private readonly file: string;
  constructor(private readonly dir: string) {
    this.file = path.join(dir, "state.json");
  }

  async read(): Promise<OfflineState> {
    return readJson<OfflineState>(this.file, { delivered: [], replies: [], sent: [] });
  }

  private async write(state: OfflineState) {
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.file, JSON.stringify(state, null, 2), { mode: 0o600 });
  }

  async reset() {
    await this.write({ delivered: [], replies: [], sent: [] });
  }

  /**
   * A run can be held before mail arrives, so the screen's waiting state is a real state a test can
   * stand on rather than a frame it happens to catch. The hold is a file inside the run's own store.
   */
  async held(): Promise<boolean> {
    try {
      await readFile(path.join(this.dir, "hold.json"), "utf8");
      return true;
    } catch {
      return false;
    }
  }

  /** Every message the mailbox holds now, in arrival order: the fixture's own plus the replies a send filed. */
  async history(fixture: OfflineFixture): Promise<OfflineMessage[]> {
    const state = await this.read();
    const scripted = state.replies.filter((reply) => reply.dueAt <= Date.now())
      .map((reply) => {
        const { dueAt, ...message } = reply;
        void dueAt;
        return message;
      });
    return [...fixture.mailbox.messages, ...scripted].sort((left, right) =>
      left.receivedAt.localeCompare(right.receivedAt));
  }

  /** The next message this poll hands to Pier: mail arrives one at a time, as it does on a mailbox. */
  async takeUndelivered(fixture: OfflineFixture): Promise<OfflineMessage[]> {
    const state = await this.read();
    const delivered = new Set(state.delivered);
    const next = (await this.history(fixture)).find((message) => !delivered.has(message.messageId));
    if (!next) return [];
    state.delivered = [...state.delivered, next.messageId];
    await this.write(state);
    return [next];
  }

  /* Fixture paths are written from the repository root, so the bytes they name are the ones in it. */
  async bodyText(message: OfflineMessage): Promise<string> {
    return message.bodyFile ? readFile(path.resolve(process.cwd(), message.bodyFile), "utf8") : message.body;
  }

  async attachmentBytes(file: string): Promise<Buffer> {
    return readFile(path.resolve(process.cwd(), file));
  }

  /**
   * Record one outbound message and file the reply its counterpart sends next. The submission is
   * stored as the mailbox's own Sent copy, with the RFC id the message carried, so a later reply is
   * correlated against a thread and a reference that really exist.
   */
  async send(fixture: OfflineFixture, raw: string, threadId?: string) {
    const state = await this.read();
    // The transport hands the send over as base64url MIME, exactly as the connected one does.
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    const header = (name: string) => new RegExp(`^${name}:\\s*(.+)$`, "im").exec(decoded)?.[1]?.trim() ?? "";
    const to = header("To").toLowerCase();
    const subject = header("Subject");
    const sequence = state.sent.length + 1;
    const messageId = `msg_offline_sent_${String(sequence).padStart(4, "0")}`;
    // The Sent copy carries this mailbox's own Message-ID for the send, so the id a reply references and
    // the id the inquiry reads back are the same one.
    const rfcMessageId = `<${messageId}@pier.invalid>`;
    const sentThread = threadId ?? `thr_offline_${String(sequence).padStart(4, "0")}`;
    state.sent.push({ messageId, threadId: sentThread, rfcMessageId, to, subject, at: Date.now() });
    const script = fixture.replies.find((reply) => reply.to.toLowerCase() === to &&
      !state.replies.some((queued) => queued.messageId === reply.messageId));
    if (script) {
      state.replies.push({
        messageId: script.messageId, threadId: sentThread, from: script.from, subject: script.subject,
        authentication: script.authentication, receivedAt: new Date().toISOString(),
        body: "", bodyFile: script.bodyFile, inReplyTo: rfcMessageId, references: [rfcMessageId],
        dueAt: Date.now() + script.delay * 1000,
      });
    }
    await this.write(state);
    return { messageId, threadId: sentThread };
  }
}

const headersOf = (message: OfflineMessage, mailboxAddress: string) => [
  { name: "From", value: message.from },
  { name: "To", value: mailboxAddress },
  { name: "Subject", value: message.subject },
  { name: "Message-ID", value: `<${message.messageId}@pier.invalid>` },
  ...(message.inReplyTo ? [{ name: "In-Reply-To", value: message.inReplyTo }] : []),
  ...(message.references?.length ? [{ name: "References", value: message.references.join(" ") }] : []),
  { name: "Authentication-Results", value: message.authentication },
];

/** The mailbox a run reads: a fixture directory and its own delivered/received state. */
export function offlinePilot(db: pg.Pool,
  options: { dir: string; fixture: OfflineFixture; mailboxAddress: string;
    binding: { orgId: string; bindingId: string } }): LiveMailbox {
  const store = new OfflineStore(options.dir);
  const { fixture } = options;
  const binding = options.binding;
  const mailboxAddress = () => options.mailboxAddress.trim().toLowerCase();

  const exclusive = async <T>(run: () => Promise<T>): Promise<T> => {
    const client = await db.connect();
    let held = false;
    try {
      const { rows } = await client.query<{ held: boolean }>(
        "select pg_try_advisory_lock(hashtextextended($1, 0)) as held", ["piers-offline-mailbox"]);
      held = rows[0]?.held === true;
      if (!held) throw new MailboxBusyError();
      return await run();
    } finally {
      if (held) await client.query("select pg_advisory_unlock(hashtextextended($1, 0))", ["piers-offline-mailbox"])
        .catch(() => undefined);
      client.release();
    }
  };

  const page = async (): Promise<GmailHeaderPage> => (await store.history(fixture)).map((message) => ({
    messageId: message.messageId, threadId: message.threadId, labelIds: ["INBOX"],
    headers: headersOf(message, mailboxAddress()), receivedAt: new Date(message.receivedAt),
  }));

  /**
   * A message this run has looked at, from the mailbox's own history or from its Sent mail. A send is
   * readable back exactly as Gmail's Sent copy is, which is how an inquiry records the Message-ID its
   * thread answers on, and how the reply that follows is correlated to it.
   */
  const find = async (messageId: string) => {
    const message = (await store.history(fixture)).find((item) => item.messageId === messageId);
    if (message) return { message, sent: false };
    const sent = (await store.read()).sent.find((item) => item.messageId === messageId);
    if (!sent) throw new OfflinePilotError("The fixture mailbox has no such message.");
    return { message: { messageId: sent.messageId, threadId: sent.threadId, from: mailboxAddress(),
      subject: sent.subject, authentication: "", receivedAt: new Date(sent.at).toISOString(), body: "" },
      sent: true };
  };

  const connector: LiveConnector = {
    inspectTestMessage: async (_operator, messageId) => {
      const { message, sent } = await find(messageId);
      return { messageId: message.messageId, threadId: message.threadId, labelIds: [sent ? "SENT" : "INBOX"],
        headers: headersOf(message, mailboxAddress()), receivedAt: new Date(message.receivedAt) };
    },
    readTestText: async (_operator, selected) => {
      const { message } = await find(selected.messageId);
      const text = await store.bodyText(message);
      if (Buffer.byteLength(text) > 4096) throw new OfflinePilotError("The fixture message body is over the pilot bound.");
      return text;
    },
    listTestAttachments: async (_operator, selected): Promise<GmailAttachmentPart[]> => {
      const { message } = await find(selected.messageId);
      const parts: GmailAttachmentPart[] = [];
      for (const part of message.attachments ?? []) {
        const bytes = await store.attachmentBytes(part.path);
        parts.push({ filename: part.filename, mimeType: part.mimeType, size: bytes.length, attachmentId: part.path });
      }
      return parts;
    },
    readTestAttachment: async (_operator, _selected, part) => store.attachmentBytes(part.attachmentId),
    sendTestMime: async (_operator, raw, _ready, _dispatchable, threadId) => {
      const sent = await store.send(fixture, raw, threadId);
      return { id: sent.messageId, threadId: sent.threadId };
    },
  };

  return {
    pollRetained: async (_operator, options: { record?: (db: Db, page: GmailHeaderPage, parts: Map<string, ListedParts>) => Promise<void> } = {}) =>
      exclusive(async () => {
        const delivered = await store.held() ? [] : await store.takeUndelivered(fixture);
        if (!delivered.length) return "advanced" as const;
        const listed = new Map<string, ListedParts>();
        for (const message of delivered) {
          const parts = message.attachments ?? [];
          listed.set(message.messageId, { listed: true, files: (await Promise.all(parts.map(async (part) => ({
            filename: part.filename, mimeType: part.mimeType,
            size: (await store.attachmentBytes(part.path)).length,
          })))) });
        }
        // The connected store retains every admitted message as its own row, and a reply can only be
        // read back while that row and the retention lease are healthy. The fixture keeps the same
        // rows, so the reply path is exercised exactly as it runs live.
        for (const message of await page()) {
          await db.query(
            `insert into gc_gmail_pilot_items
               (org_id,binding_id,message_key,disposition,review_message_id,recorded_at,expires_at)
             values ($1,$2,$3,'ambiguous',$4,now(), now() + interval '24 hours') on conflict do nothing`,
            [binding.orgId, binding.bindingId, gmailPilotMessageKey(message.messageId), message.messageId]);
        }
        if (options.record) {
          const client = await db.connect();
          try {
            await client.query("begin");
            await options.record(client, await page(), listed);
            await client.query("commit");
          } catch (error) {
            await client.query("rollback").catch(() => undefined);
            throw error;
          } finally {
            client.release();
          }
        }
        return "advanced" as const;
      }),
    liveTest: (run) => exclusive(() => run(connector)),
  };
}
