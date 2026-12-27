import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { BridgeState, type Env } from "../src/index.ts";

const GROUP = -1001;
const USER = "111";

function setup() {
  const calls: { url: string; body: any }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    calls.push({ url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    if (url.endsWith("/getWebhookInfo")) return new Response(JSON.stringify({ ok: true, result: { url: "https://w.example/tg", allowed_updates: [] } }));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
  }) as typeof fetch;
  const kv = new Map<string, unknown>();
  const storage = {
    async get(k: string) { return kv.get(k); },
    async put(k: string, v: unknown) { kv.set(k, structuredClone(v)); },
    async delete(k: string | string[]) { for (const x of Array.isArray(k) ? k : [k]) kv.delete(x); },
    async list({ prefix = "" }: { prefix?: string } = {}) {
      const out = new Map<string, unknown>();
      for (const k of [...kv.keys()].sort()) if (k.startsWith(prefix)) out.set(k, kv.get(k));
      return out;
    },
  };
  const obj = new BridgeState({ storage } as any, {} as Env);
  const env = {
    TG_WEBHOOK_SECRET: "s", REPLY_KEY: "k", GROK_WEBHOOK_URL: "https://grok.example/hook", GROK_WEBHOOK_SECRET: "g",
    TELEGRAM_BOT_TOKEN: "t", ALLOWED_USER_ID: USER, ALLOWED_GROUP_IDS: String(GROUP), BOT_USERNAME: "example_bot", BOT_USER_ID: "222",
    BRIDGE_STATE: { idFromName: (n: string) => n, get: () => ({ fetch: (u: string, init: any) => obj.fetch(new Request(u, init)) }) },
  } as unknown as Env;
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  const req = async (r: Request) => { const res = await worker.fetch(r, env, ctx); await Promise.all(pending.splice(0)); return res; };
  const tgPost = (b: unknown) => req(new Request("https://w.example/tg", { method: "POST", headers: { "x-telegram-bot-api-secret-token": "s" }, body: JSON.stringify(b) }));
  const wakes = () => calls.filter((c) => c.url.includes("grok.example")).length;
  const state = async () => (await req(new Request(`https://w.example/group-state?chat_id=${GROUP}`, { headers: { authorization: "Bearer k" } }))).json() as Promise<any>;
  return { calls, req, tgPost, wakes, state, restore: () => (globalThis.fetch = realFetch) };
}
const gm = (id: number, extra: any) => ({ update_id: id, message: { message_id: id, date: id, chat: { id: GROUP, type: "supergroup" }, from: { id: 5, first_name: "A" }, ...extra } });

test("DM forwarded with typing; stranger ignored", async () => {
  const s = setup();
  try {
    await s.tgPost({ update_id: 1, message: { message_id: 1, date: 1, chat: { id: 111, type: "private" }, from: { id: 111 }, text: "hi" } });
    assert.equal(s.wakes(), 1);
    assert.ok(s.calls.some((c) => c.url.endsWith("/sendChatAction")));
    await s.tgPost({ update_id: 2, message: { message_id: 2, date: 1, chat: { id: 999, type: "private" }, from: { id: 999 }, text: "hi" } });
    assert.equal(s.wakes(), 1);
  } finally { s.restore(); }
});

test("group chatter silent but remembered; mention forwarded", async () => {
  const s = setup();
  try {
    await s.tgPost(gm(1, { text: "hello all" }));
    assert.equal(s.wakes(), 0);
    await s.tgPost(gm(2, { text: "@example_bot status?" }));
    assert.equal(s.wakes(), 1);
    assert.equal((await s.state()).messages.length, 2);
  } finally { s.restore(); }
});

test("poll votes, change, retract", async () => {
  const s = setup();
  try {
    await s.tgPost(gm(3, { poll: { id: "p", question: "Q?", options: [{ text: "a" }, { text: "b" }], is_anonymous: false } }));
    const ans = (ids: number[]) => ({ update_id: 9, poll_answer: { poll_id: "p", user: { id: 5, first_name: "A" }, option_ids: ids } });
    await s.tgPost(ans([0]));
    await s.tgPost(ans([1]));
    let st = await s.state();
    assert.deepEqual(st.polls[0].votes.map((v: any) => v.option_texts), [["b"]]);
    await s.tgPost(ans([]));
    st = await s.state();
    assert.equal(st.polls[0].votes.length, 0);
    assert.equal(s.wakes(), 0);
  } finally { s.restore(); }
});

test("reply_markup passes through; sync-webhook keeps secret", async () => {
  const s = setup();
  try {
    const kb = { inline_keyboard: [[{ text: "OK", callback_data: "ok" }]] };
    await s.req(new Request("https://w.example/reply", { method: "POST", headers: { authorization: "Bearer k" }, body: JSON.stringify({ chat_id: 111, text: "x", reply_markup: kb }) }));
    assert.deepEqual(s.calls.find((c) => c.url.endsWith("/sendMessage"))!.body.reply_markup, kb);
    assert.equal((await s.req(new Request("https://w.example/admin/sync-webhook", { method: "POST" }))).status, 401);
    await s.req(new Request("https://w.example/admin/sync-webhook", { method: "POST", headers: { authorization: "Bearer k" } }));
    const set = s.calls.find((c) => c.url.endsWith("/setWebhook"))!;
    assert.equal(set.body.secret_token, "s");
    assert.ok(set.body.allowed_updates.includes("poll_answer"));
  } finally { s.restore(); }
});
