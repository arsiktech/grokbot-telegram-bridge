// Telegram <-> Grok Bot bridge (Cloudflare Worker, no framework).
//
// - DMs from the single allowed user are forwarded to a Grok Bot webhook routine.
// - In allowlisted groups, only messages that @mention the bot, reply to it, or use a command are forwarded.
// - Every message in an allowlisted group is remembered silently (rolling buffer) together with polls,
//   non-anonymous votes and reactions, readable via GET /group-state. Nothing is forwarded for those.
// - Replies go out through POST /reply or POST /tg/<method> (allowlisted Bot API methods).

export interface Env {
  TG_WEBHOOK_SECRET?: string;
  REPLY_KEY?: string;
  GROK_WEBHOOK_URL?: string;
  GROK_WEBHOOK_SECRET?: string;
  TELEGRAM_BOT_TOKEN?: string;
  ALLOWED_USER_ID?: string;
  ALLOWED_GROUP_IDS?: string;
  BOT_USERNAME?: string;
  BOT_USER_ID?: string;
  GROUP_WEBHOOK_URL?: string;
  GROUP_WEBHOOK_SECRET?: string;
  BRIDGE_STATE?: DurableObjectNamespace;
}

const TG_MAX = 4096;
export const GROUP_MEMORY_MAX_MESSAGES = 200;
const GROUP_TEXT_MAX = 2000;

export const ALLOWED_UPDATES = [
  "message",
  "edited_message",
  "callback_query",
  "message_reaction",
  "poll",
  "poll_answer",
];

export const ALLOWED_TG_METHODS = new Set([
  "sendMessage", "editMessageText", "deleteMessage", "sendChatAction", "setMessageReaction",
  "sendPhoto", "sendDocument", "sendVideo", "sendAudio", "sendVoice", "sendAnimation",
  "sendPoll", "stopPoll", "answerCallbackQuery",
]);
const NO_CHAT_ID_METHODS = new Set(["answerCallbackQuery"]);

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const notFound = (): Response => new Response("Not found", { status: 404 });

export async function safeEqual(a: string | null | undefined, b: string | undefined): Promise<boolean> {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function bearerOk(req: Request, key: string | undefined): Promise<boolean> {
  const m = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "");
  return safeEqual(m ? m[1] : null, key);
}

export function splitText(text: string, max = TG_MAX): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf(" ", max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest.length > 0) out.push(rest);
  return out;
}

function tg(env: Env, method: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function typing(env: Env, ctx: ExecutionContext, chatId: unknown): void {
  if (chatId === undefined || chatId === null || !env.TELEGRAM_BOT_TOKEN) return;
  ctx.waitUntil(tg(env, "sendChatAction", { chat_id: chatId as number, action: "typing" }).then(() => undefined, () => undefined));
}

function compactObj(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) out[k] = v;
  return out;
}

function compactUser(u: any): Record<string, unknown> | undefined {
  if (!u || typeof u !== "object") return undefined;
  return compactObj({ id: u.id, first_name: u.first_name, last_name: u.last_name, username: u.username });
}

function attachmentTypes(msg: any): string[] {
  const out: string[] = [];
  for (const k of ["photo", "video", "voice", "audio", "document", "sticker", "animation", "video_note", "location", "venue", "contact", "dice"]) {
    if (msg?.[k]) out.push(k);
  }
  if (msg?.poll) out.push("poll");
  return out;
}

function largestPhotoId(msg: any): string | undefined {
  if (!Array.isArray(msg?.photo) || msg.photo.length === 0) return undefined;
  return msg.photo[msg.photo.length - 1]?.file_id;
}

/** Compact payload forwarded to Grok Bot. */
export function normalizeMessage(updateId: number | undefined, updateType: string, msg: any): Record<string, unknown> {
  const atts = attachmentTypes(msg);
  const fileId =
    largestPhotoId(msg) ?? msg?.document?.file_id ?? msg?.voice?.file_id ?? msg?.audio?.file_id ??
    msg?.video?.file_id ?? msg?.animation?.file_id ?? msg?.video_note?.file_id ?? msg?.sticker?.file_id;
  const payload: Record<string, unknown> = compactObj({
    update_id: updateId,
    update_type: updateType,
    chat_id: msg.chat?.id,
    from_id: msg.from?.id,
    from: compactUser(msg.from),
    message_id: msg.message_id,
    date: msg.date,
    edit_date: msg.edit_date,
    text: typeof msg.text === "string" ? msg.text : undefined,
    caption: typeof msg.caption === "string" ? msg.caption : undefined,
    attachments: atts.length ? atts : undefined,
    file_id: fileId,
    poll: msg.poll ? compactObj({ id: msg.poll.id, question: msg.poll.question, options: msg.poll.options?.map((o: any) => o?.text) }) : undefined,
    reply_to_message_id: msg.reply_to_message?.message_id,
    reply_to_text: msg.reply_to_message?.text ?? msg.reply_to_message?.caption,
    media_group_id: msg.media_group_id,
  });
  const kind = updateType === "edited_message" ? "edited " : "";
  payload.summary = `[${kind}${atts[0] ?? (msg.poll ? "poll" : "text")}]`;
  return payload;
}

function forwardToGrok(env: Env, ctx: ExecutionContext, chatId: unknown, payload: Record<string, unknown>): void {
  typing(env, ctx, chatId);
  ctx.waitUntil((async () => {
    try {
      const r = await fetch(env.GROK_WEBHOOK_URL ?? "", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${env.GROK_WEBHOOK_SECRET}` },
        body: JSON.stringify(payload),
      });
      if (!r.ok) {
        await tg(env, "sendMessage", { chat_id: chatId, text: `Could not reach Grok Bot (webhook returned ${r.status}).` }).catch(() => undefined);
      }
    } catch {
      await tg(env, "sendMessage", { chat_id: chatId, text: "Could not reach Grok Bot. Please try again later." }).catch(() => undefined);
    }
  })());
}

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Signature header for group forwards: `t=<unix>,v1=<hex hmac of "<t>.<body>">`. */
export async function signGroupBody(secret: string, body: string, ts = Math.floor(Date.now() / 1000)): Promise<string> {
  return "t=" + ts + ",v1=" + (await hmacHex(secret.trim(), ts + "." + body));
}

function forwardToGroup(env: Env, ctx: ExecutionContext, payload: Record<string, unknown>): void {
  const url = env.GROUP_WEBHOOK_URL || env.GROK_WEBHOOK_URL;
  const secret = env.GROUP_WEBHOOK_URL ? env.GROUP_WEBHOOK_SECRET : env.GROK_WEBHOOK_SECRET;
  if (!url || !secret) return;
  typing(env, ctx, payload.chat_id);
  ctx.waitUntil((async () => {
    try {
      const body = JSON.stringify(payload);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (env.GROUP_WEBHOOK_URL) headers["x-tg-group-signature"] = await signGroupBody(secret, body);
      else headers.authorization = `Bearer ${secret}`;
      const r = await fetch(url, { method: "POST", headers, body });
      if (!r.ok) console.error("group webhook failed", r.status);
    } catch (err) {
      console.error("group webhook error", String(err));
    }
  })());
}

// ---------------- Groups ----------------

function allowedGroupIdList(env: Env): string[] {
  return String(env.ALLOWED_GROUP_IDS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
}

export function isAllowedGroup(chatId: unknown, env: Env): boolean {
  if (chatId === undefined || chatId === null) return false;
  return allowedGroupIdList(env).includes(String(chatId).trim());
}

function isAllowedChat(chatId: unknown, env: Env): boolean {
  if (chatId === undefined || chatId === null) return false;
  if (env.ALLOWED_USER_ID && String(chatId) === String(env.ALLOWED_USER_ID)) return true;
  return isAllowedGroup(chatId, env);
}

/**
 * Upgrading a Telegram group to a supergroup changes its chat id to a -100... id.
 * Keep the old id in ALLOWED_GROUP_IDS. When Telegram sends migrate_to_chat_id
 * or migrate_from_chat_id, the new id is stored as an alias in BRIDGE_STATE.
 * If that service message was missed, add the new -100... id to ALLOWED_GROUP_IDS and redeploy.
 */
async function migrationSource(env: Env, chatId: unknown): Promise<string | null> {
  if (chatId === undefined || chatId === null || !env.BRIDGE_STATE) return null;
  try {
    const out = await stateCall(env, "/gm/migrate-get", { chat_id: String(chatId).trim() });
    if (out?.from_chat_id === undefined || out?.from_chat_id === null) return null;
    const source = String(out.from_chat_id).trim();
    return allowedGroupIdList(env).includes(source) ? source : null;
  } catch {
    return null;
  }
}

async function isAllowedGroupResolved(chatId: unknown, env: Env): Promise<boolean> {
  if (isAllowedGroup(chatId, env)) return true;
  return (await migrationSource(env, chatId)) !== null;
}

async function isAllowedChatResolved(chatId: unknown, env: Env): Promise<boolean> {
  if (chatId === undefined || chatId === null) return false;
  if (env.ALLOWED_USER_ID && String(chatId) === String(env.ALLOWED_USER_ID)) return true;
  return isAllowedGroupResolved(chatId, env);
}

async function recordGroupMigration(env: Env, oldId: unknown, newId: unknown): Promise<void> {
  if (oldId === undefined || oldId === null || newId === undefined || newId === null) return;
  const from = String(oldId).trim();
  const to = String(newId).trim();
  if (!from || !to || from === to || !isAllowedGroup(from, env)) return;
  console.log(JSON.stringify({ evt: "group_migrated", from_chat_id: from, to_chat_id: to }));
  if (!env.BRIDGE_STATE) return;
  try {
    await stateCall(env, "/gm/migrate", { from_chat_id: from, to_chat_id: to });
  } catch {
    console.error("group migration alias write failed");
  }
}

async function noteGroupMigration(env: Env, msg: any): Promise<void> {
  if (!msg?.chat) return;
  // Old basic group: service message carries migrate_to_chat_id = new supergroup id.
  if (msg.migrate_to_chat_id !== undefined && msg.migrate_to_chat_id !== null) {
    await recordGroupMigration(env, msg.chat.id, msg.migrate_to_chat_id);
  }
  // New supergroup: service message carries migrate_from_chat_id = old group id.
  if (msg.migrate_from_chat_id !== undefined && msg.migrate_from_chat_id !== null) {
    await recordGroupMigration(env, msg.migrate_from_chat_id, msg.chat.id);
  }
}

const isGroupChat = (chat: any): boolean => chat?.type === "group" || chat?.type === "supergroup";

/** True when a group message @mentions the bot, replies to the bot, or is a command for it. */
export function isAddressedToBot(msg: any, env: Env): boolean {
  const uname = String(env.BOT_USERNAME ?? "").toLowerCase().replace(/[^a-z0-9_]/g, "");
  const texts: [string | undefined, any[] | undefined][] = [[msg?.text, msg?.entities], [msg?.caption, msg?.caption_entities]];
  if (uname) {
    for (const [t, ents] of texts) {
      if (typeof t !== "string") continue;
      if (new RegExp("@" + uname + "(?![a-z0-9_])", "i").test(t)) return true;
      for (const e of ents ?? []) {
        if (e?.type === "mention" && t.substr(e.offset, e.length).toLowerCase() === "@" + uname) return true;
      }
    }
  }
  if (typeof msg?.text === "string") {
    const m = /^\/[A-Za-z0-9_]+(?:@([A-Za-z0-9_]+))?(?:\s|$)/.exec(msg.text);
    if (m && (!m[1] || (uname && m[1].toLowerCase() === uname))) return true;
  }
  const rf = msg?.reply_to_message?.from;
  if (rf) {
    if (env.BOT_USER_ID && Number(rf.id) === Number(env.BOT_USER_ID)) return true;
    if (rf.is_bot && uname && String(rf.username ?? "").toLowerCase() === uname) return true;
  }
  return false;
}

function groupMeta(chat: any): Record<string, unknown> {
  return compactObj({ chat_type: chat?.type, chat_title: chat?.title });
}

// ---------------- Silent group memory (Durable Object) ----------------

type GroupMsgRow = {
  chat_id: number | string; message_id: number; date?: number; edited?: boolean;
  from_id?: number | string; username?: string; first_name?: string; last_name?: string;
  text?: string; reply_to_message_id?: number; attachments?: string[]; poll_id?: string;
};
type PollRow = {
  poll_id: string; chat_id?: number | string; message_id?: number; question?: string;
  options: { text: string; voter_count?: number }[]; is_anonymous?: boolean;
  allows_multiple_answers?: boolean; is_closed?: boolean; total_voter_count?: number; updated_at: number;
};
type VoteRow = { poll_id: string; user_id: number | string; username?: string; first_name?: string; last_name?: string; option_ids: number[]; updated_at: number };
type ReactionRow = { chat_id: number | string; message_id: number; user_id: number | string; username?: string; first_name?: string; new_reaction: string[]; updated_at: number };

const padId = (n: unknown): string => String(n ?? 0).padStart(16, "0");

function reactionList(arr: any): string[] {
  return Array.isArray(arr)
    ? arr.map((r: any) => (r?.type === "emoji" ? String(r.emoji) : r?.type === "custom_emoji" ? "custom:" + String(r.custom_emoji_id) : String(r?.type ?? "")))
    : [];
}

function pollRowFrom(poll: any, chatId?: unknown, messageId?: unknown): PollRow {
  const row: PollRow = {
    poll_id: String(poll.id),
    options: Array.isArray(poll.options)
      ? poll.options.map((o: any) => compactObj({ text: String(o?.text ?? ""), voter_count: o?.voter_count }) as { text: string; voter_count?: number })
      : [],
    updated_at: Date.now(),
  };
  if (chatId !== undefined && chatId !== null) row.chat_id = chatId as number | string;
  if (typeof messageId === "number") row.message_id = messageId;
  for (const k of ["question", "is_anonymous", "allows_multiple_answers", "is_closed", "total_voter_count"] as const) {
    if (poll[k] !== undefined) (row as any)[k] = poll[k];
  }
  return row;
}

function groupMsgRow(updateType: string, msg: any): GroupMsgRow {
  const row: GroupMsgRow = { chat_id: msg.chat.id, message_id: msg.message_id };
  if (typeof msg.date === "number") row.date = msg.date;
  if (updateType === "edited_message") row.edited = true;
  const from = msg.from;
  if (from?.id !== undefined) row.from_id = from.id;
  if (from?.username) row.username = from.username;
  if (from?.first_name) row.first_name = from.first_name;
  if (from?.last_name) row.last_name = from.last_name;
  const atts = attachmentTypes(msg);
  let text: string | undefined = typeof msg.text === "string" ? msg.text : typeof msg.caption === "string" ? msg.caption : undefined;
  if (msg.poll) {
    row.poll_id = String(msg.poll.id);
    if (text === undefined) text = "[poll] " + String(msg.poll.question ?? "");
  }
  if (text === undefined && atts.length > 0) text = "[" + atts.join(", ") + "]";
  if (text !== undefined) row.text = text.slice(0, GROUP_TEXT_MAX);
  if (typeof msg.reply_to_message?.message_id === "number") row.reply_to_message_id = msg.reply_to_message.message_id;
  if (atts.length > 0) row.attachments = atts;
  return row;
}

function stateStub(env: Env): DurableObjectStub | undefined {
  if (!env.BRIDGE_STATE) return undefined;
  return env.BRIDGE_STATE.get(env.BRIDGE_STATE.idFromName("bridge"));
}

async function stateCall(env: Env, path: string, body: unknown): Promise<any> {
  const stub = stateStub(env);
  if (!stub) return undefined;
  const r = await stub.fetch("https://bridge-state" + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return r.json();
}

async function remember(env: Env, path: string, body: unknown): Promise<void> {
  if (!env.BRIDGE_STATE) return;
  try {
    await stateCall(env, path, body);
  } catch {
    console.error("group memory write failed", path);
  }
}

async function rememberGroupMessage(env: Env, updateType: string, msg: any): Promise<void> {
  if (typeof msg?.message_id !== "number") return;
  await remember(env, "/gm/message", { row: groupMsgRow(updateType, msg) });
  if (msg.poll?.id !== undefined) await remember(env, "/gm/poll", { poll: pollRowFrom(msg.poll, msg.chat.id, msg.message_id) });
}

/** Bots never receive their own messages, so remember what the bot sends to a group from the API response. */
async function rememberBotSend(env: Env, result: any): Promise<void> {
  if (!result?.chat || !isGroupChat(result.chat) || !(await isAllowedGroupResolved(result.chat.id, env))) return;
  await rememberGroupMessage(env, "message", result);
}

/**
 * SQLite-backed Durable Object holding the rolling group memory.
 * Uses the KV API (stored in SQLite), keyed by gm:/gp:/gv:/gr:.
 */
export class BridgeState {
  private state: DurableObjectState;
  constructor(state: DurableObjectState, _env: Env) {
    this.state = state;
  }

  async fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const body: any = await req.json().catch(() => ({}));
    const s = this.state.storage;
    if (path === "/gm/message") {
      const row = body.row as GroupMsgRow;
      const prefix = "gm:" + String(row.chat_id) + ":";
      const key = prefix + padId(row.message_id);
      const prev = await s.get<GroupMsgRow>(key);
      if (prev?.edited && !row.edited) row.edited = true;
      await s.put(key, row);
      const keys = [...(await s.list({ prefix })).keys()];
      if (keys.length > GROUP_MEMORY_MAX_MESSAGES) await s.delete(keys.slice(0, keys.length - GROUP_MEMORY_MAX_MESSAGES));
      return json({ ok: true });
    }
    if (path === "/gm/poll") {
      const incoming = body.poll as PollRow;
      const key = "gp:" + incoming.poll_id;
      const prev = await s.get<PollRow>(key);
      // A bare `poll` update has no chat/message; keep what the original poll message recorded.
      const merged: PollRow = { ...(prev ?? {}), ...incoming };
      await s.put(key, merged);
      return json({ ok: true });
    }
    if (path === "/gm/vote") {
      const key = "gv:" + String(body.poll_id) + ":" + String(body.user_id);
      const ids = Array.isArray(body.option_ids) ? body.option_ids.map(Number) : [];
      if (ids.length === 0) {
        await s.delete(key);
        return json({ ok: true, retracted: true });
      }
      const vote: VoteRow = { poll_id: String(body.poll_id), user_id: body.user_id, option_ids: ids, updated_at: Date.now() };
      if (body.username) vote.username = String(body.username);
      if (body.first_name) vote.first_name = String(body.first_name);
      if (body.last_name) vote.last_name = String(body.last_name);
      await s.put(key, vote);
      return json({ ok: true });
    }
    if (path === "/gm/reaction") {
      const key = "gr:" + String(body.chat_id) + ":" + padId(body.message_id) + ":" + String(body.user_id);
      const list = Array.isArray(body.new_reaction) ? body.new_reaction.map(String) : [];
      if (list.length === 0) {
        await s.delete(key);
        return json({ ok: true, removed: true });
      }
      const rec: ReactionRow = { chat_id: body.chat_id, message_id: body.message_id, user_id: body.user_id, new_reaction: list, updated_at: Date.now() };
      if (body.username) rec.username = String(body.username);
      if (body.first_name) rec.first_name = String(body.first_name);
      await s.put(key, rec);
      return json({ ok: true });
    }
    if (path === "/gm/migrate") {
      const from = String(body.from_chat_id ?? "").trim();
      const to = String(body.to_chat_id ?? "").trim();
      if (!from || !to) return json({ ok: false, error: "chat ids required" }, 400);
      await s.put("gmx:" + to, from);
      return json({ ok: true });
    }
    if (path === "/gm/migrate-get") {
      const from = (await s.get<string>("gmx:" + String(body.chat_id ?? "").trim())) ?? null;
      return json({ from_chat_id: from });
    }
    if (path === "/gm/state") {
      const chat = String(body.chat_id);
      const limit = Math.min(Math.max(Number(body.limit) || 50, 1), GROUP_MEMORY_MAX_MESSAGES);
      const messages = [...(await s.list<GroupMsgRow>({ prefix: "gm:" + chat + ":" })).values()].slice(-limit);
      const polls = [];
      for (const p of [...(await s.list<PollRow>({ prefix: "gp:" })).values()].filter((p) => String(p.chat_id) === chat)) {
        const votes = [...(await s.list<VoteRow>({ prefix: "gv:" + p.poll_id + ":" })).values()].map((v) => compactObj({
          user_id: v.user_id, username: v.username, first_name: v.first_name, last_name: v.last_name,
          option_ids: v.option_ids,
          option_texts: v.option_ids.map((i) => p.options[i]?.text).filter((t) => t !== undefined),
          updated_at: v.updated_at,
        }));
        polls.push({ ...p, votes });
      }
      const reactions = [...(await s.list<ReactionRow>({ prefix: "gr:" + chat + ":" })).values()];
      return json({ messages, polls, reactions });
    }
    return notFound();
  }
}

async function handleGroupState(req: Request, env: Env): Promise<Response> {
  if (!(await bearerOk(req, env.REPLY_KEY))) return new Response("Unauthorized", { status: 401 });
  const url = new URL(req.url);
  const chatId = (url.searchParams.get("chat_id") ?? "").trim();
  if (!chatId) return json({ ok: false, error: "chat_id required" }, 400);
  if (!(await isAllowedGroupResolved(chatId, env))) return json({ ok: false, error: "chat_id not allowed" }, 403);
  if (!env.BRIDGE_STATE) return json({ ok: false, error: "state not configured" }, 503);
  const out = await stateCall(env, "/gm/state", { chat_id: chatId, limit: Number(url.searchParams.get("limit") ?? "50") }).catch(() => undefined);
  if (!out) return json({ ok: false, error: "state unavailable" }, 502);
  return json({ ok: true, chat_id: chatId, messages: out.messages ?? [], polls: out.polls ?? [], reactions: out.reactions ?? [] });
}

// ---------------- Telegram webhook ----------------

async function handleTelegram(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!(await safeEqual(req.headers.get("x-telegram-bot-api-secret-token"), env.TG_WEBHOOK_SECRET))) {
    return new Response("Unauthorized", { status: 401 });
  }
  let update: any;
  try {
    update = await req.json();
  } catch {
    return new Response("ok");
  }
  const ok = new Response("ok");

  if (update?.poll) {
    ctx.waitUntil(remember(env, "/gm/poll", { poll: pollRowFrom(update.poll) }));
    return ok;
  }
  if (update?.poll_answer) {
    const pa = update.poll_answer;
    const user = pa.user ?? pa.voter_chat;
    if (pa.poll_id !== undefined && user?.id !== undefined) {
      ctx.waitUntil(remember(env, "/gm/vote", {
        poll_id: String(pa.poll_id), user_id: user.id, username: user.username,
        first_name: user.first_name ?? user.title, last_name: user.last_name,
        option_ids: Array.isArray(pa.option_ids) ? pa.option_ids : [],
      }));
    }
    return ok;
  }
  if (update?.message_reaction) {
    const mr = update.message_reaction;
    if (isGroupChat(mr?.chat)) {
      const actor = mr.user ?? mr.actor_chat;
      if ((await isAllowedGroupResolved(mr.chat.id, env)) && actor?.id !== undefined) {
        ctx.waitUntil(remember(env, "/gm/reaction", {
          chat_id: mr.chat.id, message_id: mr.message_id, user_id: actor.id,
          username: actor.username, first_name: actor.first_name ?? actor.title, new_reaction: reactionList(mr.new_reaction),
        }));
      }
      return ok;
    }
    if (mr?.chat?.type === "private" && env.ALLOWED_USER_ID && String(mr?.user?.id) === String(env.ALLOWED_USER_ID)) {
      const newR = reactionList(mr.new_reaction);
      forwardToGrok(env, ctx, mr.chat.id, {
        update_id: update.update_id, update_type: "message_reaction", chat_id: mr.chat.id, from_id: mr.user.id,
        message_id: mr.message_id, date: mr.date,
        reaction: { old_reaction: reactionList(mr.old_reaction), new_reaction: newR },
        summary: `[reaction ${newR.length ? newR.join(" ") : "removed"}]`,
      });
    }
    return ok;
  }
  if (update?.callback_query) {
    const cq = update.callback_query;
    const chat = cq?.message?.chat;
    if (cq?.id) ctx.waitUntil(tg(env, "answerCallbackQuery", { callback_query_id: cq.id }).then(() => undefined, () => undefined));
    const payload = compactObj({
      update_id: update.update_id, update_type: "callback_query", chat_id: chat?.id ?? cq?.from?.id, from_id: cq?.from?.id,
      from: compactUser(cq?.from), message_id: cq?.message?.message_id, callback_query_id: cq?.id,
      callback_data: cq?.data, summary: "[button: " + String(cq?.data ?? "").slice(0, 60) + "]",
    });
    if (isGroupChat(chat)) {
      if (await isAllowedGroupResolved(chat.id, env)) forwardToGroup(env, ctx, { ...payload, ...groupMeta(chat) });
    } else if (env.ALLOWED_USER_ID && String(cq?.from?.id) === String(env.ALLOWED_USER_ID)) {
      forwardToGrok(env, ctx, payload.chat_id, payload);
    }
    return ok;
  }

  const updateType = update?.message ? "message" : update?.edited_message ? "edited_message" : null;
  const msg = updateType ? update[updateType] : null;
  if (!msg) return ok;

  if (isGroupChat(msg.chat)) {
    await noteGroupMigration(env, msg);
    if (!(await isAllowedGroupResolved(msg.chat.id, env))) return ok;
    ctx.waitUntil(rememberGroupMessage(env, updateType!, msg));
    if (!msg.from || !isAddressedToBot(msg, env)) return ok;
    forwardToGroup(env, ctx, { ...normalizeMessage(update.update_id, updateType!, msg), ...groupMeta(msg.chat) });
    return ok;
  }

  if (msg.chat?.type !== "private" || !msg.from) return ok;
  const fromId = String(msg.from.id);
  if (!env.ALLOWED_USER_ID) {
    // First-run helper: tell the sender their numeric id so it can be set as ALLOWED_USER_ID.
    if (env.TELEGRAM_BOT_TOKEN) {
      ctx.waitUntil(tg(env, "sendMessage", { chat_id: msg.chat.id, text: `${fromId}\nSend this id to your bot setup as ALLOWED_USER_ID` }).then(() => undefined, () => undefined));
    }
    return ok;
  }
  if (fromId !== String(env.ALLOWED_USER_ID)) return ok;
  forwardToGrok(env, ctx, msg.chat.id, normalizeMessage(update.update_id, updateType!, msg));
  return ok;
}

// ---------------- Outbound ----------------

async function handleReply(req: Request, env: Env): Promise<Response> {
  if (!(await bearerOk(req, env.REPLY_KEY))) return new Response("Unauthorized", { status: 401 });
  const body: any = await req.json().catch(() => undefined);
  if (!body) return json({ ok: false, error: "invalid json" }, 400);
  if (typeof body.text !== "string" || body.text.trim() === "") return json({ ok: false, error: "text required" }, 400);
  if (!(await isAllowedChatResolved(body.chat_id, env))) return json({ ok: false, error: "chat_id not allowed" }, 403);
  if (!env.TELEGRAM_BOT_TOKEN) return json({ ok: false, error: "bot token not configured" }, 503);
  const chatId = (await isAllowedGroupResolved(body.chat_id, env)) ? String(body.chat_id) : String(env.ALLOWED_USER_ID);
  const parts = splitText(body.text);
  const messageIds: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    const msgBody: Record<string, unknown> = {
      chat_id: chatId, text: parts[i],
      link_preview_options: body.link_preview_options ?? { is_disabled: true },
    };
    if (body.parse_mode) msgBody.parse_mode = body.parse_mode;
    if (i === 0 && body.reply_to_message_id !== undefined) msgBody.reply_to_message_id = body.reply_to_message_id;
    if (i === parts.length - 1 && body.reply_markup !== undefined) msgBody.reply_markup = body.reply_markup;
    const r = await tg(env, "sendMessage", msgBody).catch(() => undefined);
    const j: any = r ? await r.json().catch(() => undefined) : undefined;
    if (!r || !r.ok || j?.ok === false) {
      return json({ ok: false, error: j?.description ?? "telegram error", sent: i }, 502);
    }
    if (typeof j?.result?.message_id === "number") messageIds.push(j.result.message_id);
    if (j?.result) await rememberBotSend(env, j.result);
  }
  return json({ ok: true, sent: parts.length, message_ids: messageIds });
}

async function handleTgProxy(req: Request, env: Env, method: string): Promise<Response> {
  if (!(await bearerOk(req, env.REPLY_KEY))) return new Response("Unauthorized", { status: 401 });
  if (!ALLOWED_TG_METHODS.has(method)) return json({ ok: false, error: `method ${method} not allowed` }, 403);
  if (!env.TELEGRAM_BOT_TOKEN) return json({ ok: false, error: "bot token not configured" }, 503);
  const body: any = await req.json().catch(() => undefined);
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, error: "json object required" }, 400);
  if (!NO_CHAT_ID_METHODS.has(method) && !(await isAllowedChatResolved(body.chat_id, env))) return json({ ok: false, error: "chat_id not allowed" }, 403);
  const out = { ...body };
  if (!NO_CHAT_ID_METHODS.has(method)) out.chat_id = (await isAllowedGroupResolved(body.chat_id, env)) ? String(body.chat_id) : String(env.ALLOWED_USER_ID);
  const r = await tg(env, method, out).catch(() => undefined);
  if (!r) return json({ ok: false, error: "telegram unreachable" }, 502);
  const j: any = await r.json().catch(() => ({ ok: false }));
  if (j?.ok && j.result && typeof j.result === "object") await rememberBotSend(env, j.result);
  return json(j, r.status);
}

/** Registers <worker>/tg as the Telegram webhook, keeping secret_token = TG_WEBHOOK_SECRET. Never drops pending updates. */
async function handleSyncWebhook(req: Request, env: Env): Promise<Response> {
  if (!(await bearerOk(req, env.REPLY_KEY))) return new Response("Unauthorized", { status: 401 });
  if (!env.TELEGRAM_BOT_TOKEN || !env.TG_WEBHOOK_SECRET) return json({ ok: false, error: "bot token or webhook secret not configured" }, 503);
  try {
    const r = await tg(env, "setWebhook", {
      url: new URL(req.url).origin + "/tg",
      secret_token: env.TG_WEBHOOK_SECRET,
      allowed_updates: ALLOWED_UPDATES,
      drop_pending_updates: false,
    });
    const set: any = await r.json().catch(() => ({ ok: false }));
    const info: any = await (await tg(env, "getWebhookInfo", {})).json().catch(() => undefined);
    const a = info?.result ?? {};
    return json({
      ok: Boolean(set?.ok),
      webhook: { url: a.url, pending_update_count: a.pending_update_count, allowed_updates: a.allowed_updates, last_error_message: a.last_error_message },
    }, r.ok ? 200 : 502);
  } catch {
    return json({ ok: false, error: "telegram unreachable" }, 502);
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (pathname === "/group-state" && req.method === "GET") return handleGroupState(req, env);
    if (req.method !== "POST") return notFound();
    if (pathname === "/tg") return handleTelegram(req, env, ctx);
    if (pathname.startsWith("/tg/") && pathname.length > 4) return handleTgProxy(req, env, pathname.slice(4));
    if (pathname === "/reply") return handleReply(req, env);
    if (pathname === "/setup" || pathname === "/admin/sync-webhook") return handleSyncWebhook(req, env);
    return notFound();
  },
} satisfies ExportedHandler<Env>;
