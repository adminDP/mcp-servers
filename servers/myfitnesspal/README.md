# MyFitnessPal MCP

Lets Claude (and other AI clients) read and write your [MyFitnessPal](https://www.myfitnesspal.com) food diary.

> Unofficial. MyFitnessPal has no public API; this uses the same internal requests as its website,
> which can change without notice. For personal use on your own account only, at a human pace.

## Tools

| Tool | What it does |
|---|---|
| `recent_foods` | What you logged in the last N days, grouped by food, with usual amount and meal. Claude uses this first to resolve loose names. |
| `my_foods` | Your own custom foods. |
| `search_foods` | Search the MyFitnessPal food database. |
| `get_food` | Serving sizes of a food (g, ml, slice, cup…) with nutrition per serving. |
| `list_meals` | Your diary's meal sections (Breakfast, Lunch, Dinner, Snacks, or your own names). |
| `add_food` | Log a food: e.g. 150 g, 250 ml, 2 slices. Any date, any meal. |
| `get_diary` | A day's entries, totals and goals. |
| `change_entry` / `delete_entries` | Fix a logged entry. |
| `set_water` | Set the day's water in ml. |
| `sync_kt_day` | Copy one day of the Kalorické tabulky diary into MFP (pass KT's `get_diary` meals as they are). Skips what is already there; reuses the earlier copy, your own "KT" food or a database food within 5 % of KT's values; otherwise creates a private KT copy. Remembers the KT→MFP food choice in KV. |

## How sign-in works (and why)

MyFitnessPal's login form has bot protection, so a server can't log in with your email and password.
Instead the Worker uses the **session cookie** of a browser where you're signed in:

1. Open `https://myfitnesspal-mcp.<your-subdomain>.workers.dev/session`.
2. Follow the steps on the page: sign in to myfitnesspal.com, F12 → Application → Cookies, and build one line
   `__Secure-next-auth.session-token=<value>; _mfp_session=<value>` (the session token alone is rejected:
   `/user/auth_token` also needs the `_mfp_session` cookie). Type your `OWNER_PASSPHRASE`, paste, *Save*.

The Worker stores the cookie in its own KV storage and renews it daily, so it keeps working as long as the server
is used at least once every ~30 days. Repeat the step only if MyFitnessPal signs you out (password change,
"log out of all devices", or a month without use). Tools then answer with a link back to this page.

## Secrets (set in Cloudflare after the first deploy)

| Name | Value |
|---|---|
| `OWNER_PASSPHRASE` | a long phrase you make up; you type it when connecting Claude and on `/session` |
| `STATIC_TOKEN` (optional) | a random string of 24+ characters, for clients that can't do OAuth (see below) |
| `MFP_SESSION_COOKIE` (optional) | only if you'd rather set the cookie as a secret than on `/session`; `/session` wins once used |

## Connect Claude

claude.ai → *Settings → Connectors → Add custom connector*
- Name: `MyFitnessPal`
- URL: `https://myfitnesspal-mcp.<your-subdomain>.workers.dev/mcp`

Click *Connect*, type `OWNER_PASSPHRASE`, *Allow*.

## Other AI clients (Gemini CLI, Codex, Antigravity, Cursor…)

Same as the Kalorické tabulky server: add the `/mcp` URL in clients with OAuth, or set `STATIC_TOKEN` and send
`Authorization: Bearer <STATIC_TOKEN>`. Example (Gemini CLI `settings.json`):

```json
{ "mcpServers": { "myfitnesspal": {
  "httpUrl": "https://myfitnesspal-mcp.<your-subdomain>.workers.dev/mcp",
  "headers": { "Authorization": "Bearer <STATIC_TOKEN>" } } } }
```

## Notes

- Endpoints used: `www.myfitnesspal.com/user/auth_token` (Bearer token from the cookie), `api.myfitnesspal.com/v2/diary`,
  `/v2/foods`, `/v2/nutrient-goals`, and the website's `/food/search`, `/food/diary` (meal names), `/food/water`,
  `/api/services/users/foods/mine`. Based on what the open-source
  [mfp-mcp](https://github.com/Mason-Levyy/myfitnesspal-mcp) and
  [myfitnesspal-mcp-python](https://github.com/AdamWalt/myfitnesspal-mcp-python) projects found.
- Tested 2026-12-12: requests from a Cloudflare Worker to both hosts are not blocked by MyFitnessPal's Cloudflare
  bot protection (local tools need a Chrome TLS fingerprint; a Worker doesn't).
- Energy is shown as kcal and kJ (MFP returns foods and goals in kcal but diary entries in the account's unit).
- `set_water` is untested against the live site.

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars    # fill in
npm run dev
```
