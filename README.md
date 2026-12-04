# Qadhely — the backend

The API for a shared shopping list: a group has one list, everyone adds items and
marks them found, and the Group Creator and admins manage the group. Node.js,
Express, and MongoDB (mongoose); the AI suggestions come from a model trained
offline in `ml/`.

The app is the repo next to this one (`Qadhely_Frontend`).

## Requirements

- Node.js and npm
- A MongoDB database (Atlas)
- For the Telegram bot: `cloudflared` (`winget install Cloudflare.cloudflared`)
- For the ML pipeline only: Python 3 with `ml/requirements.txt`

## Run it

```powershell
cd Qadhely_Backend\scripts
.\cold_and_dark.cmd              # backend + tunnel + Telegram bot
.\cold_and_dark.cmd -NoBot        # backend + tunnel, without the bot
.\cold_and_dark.cmd -BackendOnly  # backend only
.\Shutdown.cmd                    # stop what it started
```

On macOS the same steps are `scripts/cold_and_dark.sh` with `--no-bot`,
`--backend-only`, `--log` and `--stop`.

It is safe to run again: whatever still works is kept and the rest is started
again, which is also what to do after changing networks. The backend runs in its own
window on Windows and in the background on macOS; `--log` follows its log there.

The script starts a `cloudflared` tunnel and **writes its address into both `.env`
files**: `INVITE_LINK_DEV` here and `EXPO_PUBLIC_API_URL` in the app. A chat app
only turns a real domain into a link that can be tapped, not
`http://192.168.x.x:3000`, so the app and a shared invite link both use the
tunnel's domain. When the address changed, the script restarts the backend, because
the running process read `src/.env` at start and nodemon does not watch it. The app
needs a reload, because `EXPO_PUBLIC_` values are inlined when it is bundled.

For the app, run `npx expo start --dev-client` in the frontend repo. Not
`--tunnel`: the app then falls back to an address a phone cannot reach.

## Settings

`src/.env` is not committed. Copy `src/.env.example` and fill it in.

| key | what it is |
| --- | --- |
| `PORT` | the port to listen on (3000) |
| `MONGO_URI` | the database |
| `JWT_SECRET`, `JWT_EXPIRE` | the token the app sends as `Authorization: Bearer` |
| `AUTHENTICA_API_KEY` | the provider that sends the login and deletion codes |
| `FRONTEND_URL` | the app's origin, for CORS |
| `INVITE_LINK_DEV` / `INVITE_LINK_PROD` | the address a shared invite link starts with |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` | the bot and the secret it must send |
| `PUSH_NOTIFY_SELF` | testing with one phone: also notify the person who added the items (development only) |

`NODE_ENV` picks the pair that matters: `production` reads `INVITE_LINK_PROD`, and
`PUSH_NOTIFY_SELF` only works under `development`, so it is dead in every deploy. `LOCAL_IP`, `EMULATOR_IP` and `DNS_SERVERS` are for
development only.

## The API

All routes are under `/api`. Every one but the invite page and the auth routes
needs `Authorization: Bearer <token>`.

**Signing in** — a phone number and a one-time code from Authentica:

| method | path |
| --- | --- |
| POST | `/api/auth/register` |
| POST | `/api/auth/verify-otp` |
| POST | `/api/auth/loginSendOTP` |
| POST | `/api/auth/loginRecieveOTP` |
| POST | `/api/account/delete/send-otp` |
| POST | `/api/account/delete/verify` |

**Groups** — the creator and admins manage, everyone reads:

| method | path | who |
| --- | --- | --- |
| POST | `/api/groups` | anyone |
| GET | `/api/groups` | anyone (own groups only) |
| DELETE | `/api/groups/:groupId` | creator |
| POST | `/api/groups/:groupId/leave` | any member |
| POST | `/api/groups/:groupId/members` | creator, admin |
| POST | `/api/groups/:groupId/members/:memberId/promote` | creator, admin |
| GET | `/api/groups/:groupId/members` | any member |
| POST | `/api/groups/:groupId/invite` | creator, admin |
| GET | `/api/groups/join/:inviteToken` | **anyone** (the page a shared link opens) |
| POST | `/api/groups/join/:inviteToken` | anyone signed in |

**The list** — the app's tabs:

| method | path | who |
| --- | --- | --- |
| POST | `/api/groups/:groupId/items` | creator, admin |
| GET | `/api/groups/:groupId/items` | any member |
| PATCH | `/api/groups/:groupId/items/:itemId` | creator, admin |
| DELETE | `/api/groups/:groupId/items/:itemId` | creator, admin |
| PATCH | `/api/groups/:groupId/items/:itemId/status` | any member |
| POST | `/api/groups/:groupId/items/:itemId/replace` | creator, admin |
| POST | `/api/groups/:groupId/complete-list` | creator, admin |
| GET | `/api/groups/:groupId/suggestions` | creator, admin |

**Everything else:**

| method | path | what |
| --- | --- | --- |
| GET | `/` | health check, answers 200 |
| POST | `/api/contacts/match` | which phone numbers are registered |
| GET | `/api/catalog/search` | the product catalog |
| POST | `/api/devices` | link a phone for push |
| DELETE | `/api/devices/:pushToken` | unlink it on logout |
| POST | `/webhooks/telegram` | the bot (secret in a header, not a token) |

One rule the server enforces rather than the app: a list holds **one live row per
catalog product**. A second one gets `409`, and the member edits the row instead.
It is a partial unique index, built at startup.

## The scripts

| file | what it does |
| --- | --- |
| `scripts/cold_and_dark.cmd` | the Windows entry point, runs the `.ps1` |
| `scripts/cold_and_dark.ps1` | backend, tunnel, bot, and the address in both `.env` files |
| `scripts/cold_and_dark.sh` | the same steps for macOS |
| `scripts/Shutdown.cmd`, `shutdown.sh` | stop what the script started |

## The ML pipeline

The suggestions tab answers one question: **will this item be on the group's next
list?** The model is a logistic regression trained offline, exported as
`ml/out/model.json`, and **the server never runs Python**: `src/services/suggestions.js`
scores with the numbers in `src/services/suggestions.model.json`.

`ml/features.py` is the single definition of the nine features, and the Node service
implements the same nine; `tests/us23.suggestions.parity.test.js` fails if they
disagree. A feature change lands in both files in the same commit.

```powershell
cd Qadhely_Backend\ml
py -3 generate_data.py    # synthetic households -> out/history.csv and the fixtures
py -3 train.py            # -> out/model.json, src/services/suggestions.model.json,
                          #    out/parity_fixture.json, out/validation.json
py -3 evaluate.py         # -> out/metrics.json, out/figures/
```

To retrain on real trips, `py -3 export_history.py --uri <mongo uri> --db qadhely`,
raise `VERSION` in `train.py`, then train and evaluate again. **Restart the backend
afterwards**: it reads the model once at startup. `ml/README.md` has the metrics, the
per-feature checks and the reasoning about the coefficients.

## Tests

```powershell
cd Qadhely_Backend\src
npm test                   # every suite
npm test -- us12           # the suites whose name matches
```

Jest runs against an in-memory MongoDB by default; set `TEST_MONGO_URI` to use
another **test** database instead. The suites are named after the story they cover
(`us12.add-item`, `us23.suggestions.parity`, `telegram-add-items`, …).

## Deploying (Render)

1. **Root Directory `src`** — that is where `package.json` lives. Build `npm ci`,
   start `npm start` (`node index.js`), health check path `/`.
   The Node version is pinned in `engines` there (`>=24 <25`), so Render does not
   move to a new major version on its own. An unbounded range would: Render resolves
   it to the latest release, which changes over time.
2. **Set every key from the table above** in Render's environment, because `.env` is
   not committed. Use `NODE_ENV=production` and `INVITE_LINK_PROD=https://<service>.onrender.com`.
   Do not set `PORT` (Render supplies it), `LOCAL_IP`, `EMULATOR_IP`, `DNS_SERVERS`
   or `PUSH_NOTIFY_SELF`.
3. **Allow Render in Atlas.** Free instances have dynamic egress addresses, so the
   network access list is normally `0.0.0.0/0`, with a strong database password.
4. **Point the Telegram webhook at Render once** — `cold_and_dark` does this locally
   and does not run on Render:
   ```powershell
   curl.exe -s "https://api.telegram.org/bot<token>/setWebhook" `
     -d "url=https://<service>.onrender.com/webhooks/telegram" `
     -d "secret_token=<secret>"
   ```
   Then check `getWebhookInfo`. The tunnel and `cloudflared` are not needed.
5. **Build the app against it** — `EXPO_PUBLIC_API_URL=https://<service>.onrender.com`
   in the EAS build, or the app keeps calling a development address.
6. **Check the index first.** `src/config/db.js` builds the one-row-per-product index
   at startup; if the deployed database still holds duplicate rows it logs the aggregate
   that finds them and keeps running without the index. Run it once before deploying.
