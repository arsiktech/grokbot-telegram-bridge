# Telegram ↔ Grok Bot bridge

A small Cloudflare Worker that connects a Telegram bot to a Grok Bot webhook routine.

- **DMs**: messages from your own Telegram account are forwarded to Grok Bot; everyone else is ignored.
- **Groups**: the bot only wakes Grok Bot when someone @mentions it, replies to it, or uses a command.
- **Silent group memory**: every message in an allowlisted group is stored in a rolling buffer (latest 200 per group) without waking Grok Bot.
- **Live polls**: polls, non-anonymous votes, vote changes, retractions and reactions are tracked. `GET /group-state?chat_id=<id>` returns messages, polls with per-person votes, and reactions.
- **Typing indicator**: the bot shows "typing…" as soon as a message is forwarded.
- **Inline buttons**: `/reply` and `/tg/sendMessage` pass `reply_markup.inline_keyboard`; button taps come back as `callback_query`.

## Setup (about 5 minutes)

1. **Create the bot.** In Telegram, message [@BotFather](https://t.me/BotFather), send `/newbot`, and copy the token. For groups, send `/setprivacy` → Disable, so the bot can see all group messages (needed for silent memory and polls).
2. **Create a Grok Bot webhook routine** that handles incoming Telegram messages and replies through this Worker. Copy its webhook URL and secret.
3. **Deploy.**
   ```bash
   npm install
   cp wrangler.toml.example wrangler.toml   # fill in GROK_WEBHOOK_URL, BOT_USERNAME, BOT_USER_ID, ALLOWED_GROUP_IDS
   npx wrangler deploy
   ```
4. **Set secrets** (each prompts for the value; nothing is stored in the repo):
   ```bash
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   openssl rand -hex 32 | npx wrangler secret put TG_WEBHOOK_SECRET
   openssl rand -hex 32 | npx wrangler secret put REPLY_KEY
   npx wrangler secret put GROK_WEBHOOK_SECRET
   ```
5. **Register the webhook.** The Worker calls Telegram `setWebhook` itself, using its own `TG_WEBHOOK_SECRET`, so the secret never leaves Cloudflare:
   ```bash
   curl -X POST https://<your-worker>.workers.dev/admin/sync-webhook -H "Authorization: Bearer <REPLY_KEY>"
   ```
6. **Allow yourself.** DM the bot; while `ALLOWED_USER_ID` is unset it replies with your numeric id. Then:
   ```bash
   npx wrangler secret put ALLOWED_USER_ID
   ```
7. **Groups (optional).** Add the bot to a group, get the group's negative chat id, put it in `ALLOWED_GROUP_IDS`, and redeploy.

   Upgrading a Telegram group to a supergroup changes its chat id. The new id starts with `-100`. If the bot stops seeing an allowlisted group after that upgrade, add the new `-100...` id to `ALLOWED_GROUP_IDS` and redeploy. When Telegram delivers the migration service message (`migrate_to_chat_id` in the old group, or `migrate_from_chat_id` in the new supergroup) and the old id is already allowlisted, the Worker stores the new id as an alias and keeps accepting that group. If that service message was missed, add the new id yourself.

## Endpoints

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /tg` | Telegram secret header | Telegram webhook |
| `POST /reply` | `Bearer REPLY_KEY` | Send text: `{chat_id, text, reply_to_message_id?, reply_markup?, parse_mode?}` |
| `POST /tg/<method>` | `Bearer REPLY_KEY` | Allowlisted Bot API calls, e.g. `sendPoll`, `sendPhoto`, `editMessageText`, `setMessageReaction` |
| `GET /group-state?chat_id=<id>&limit=<n>` | `Bearer REPLY_KEY` | Recent group messages, polls with votes, reactions |
| `POST /admin/sync-webhook` | `Bearer REPLY_KEY` | (Re)register the webhook with the current `allowed_updates` |

### Inline buttons example

```bash
curl -X POST https://<your-worker>.workers.dev/reply \
  -H "Authorization: Bearer <REPLY_KEY>" -H "content-type: application/json" \
  -d '{"chat_id": <chat_id>, "text": "Book it?", "reply_markup": {"inline_keyboard": [[{"text": "Approve", "callback_data": "approve"}, {"text": "Reject", "callback_data": "reject"}]]}}'
```

### Polls

Send with `POST /tg/sendPoll`. Use `"is_anonymous": false` if you want per-person votes; Telegram only reports who voted for non-anonymous polls. Anonymous polls still report option counts.

## Notes

- Group forwards to `GROUP_WEBHOOK_URL` are signed with `X-TG-Group-Signature: t=<unix>,v1=<hmac-sha256(secret, "<t>.<body>")>`. Without `GROUP_WEBHOOK_URL`, they go to `GROK_WEBHOOK_URL` with its bearer secret.
- The bot does not receive its own messages, so messages and polls it sends to a group are recorded from the send response.
- `npm test` runs unit tests with a mocked network.
