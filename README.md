# My MCP servers

Small remote MCP servers that give Claude proper tools for services that have no official connector.
Each server lives in its own folder under `servers/` and runs as its own **Cloudflare Worker** (free plan).
Pushing to `main` deploys the servers that changed, via GitHub Actions.

| Server | Folder | What it does |
|---|---|---|
| Kalorické tabulky | [`servers/kaloricke-tabulky`](servers/kaloricke-tabulky) | Search foods, log food and saved meals, read the diary |
| MyFitnessPal | [`servers/myfitnesspal`](servers/myfitnesspal) | Search foods, log food and water, read the diary (sign-in via pasted session cookie) |
| NaGram | [`servers/nagram`](servers/nagram) | Search nagram.cz recipes and foods, use the NaGram diary and shopping list |

## How it fits together

```
Claude (web / desktop / phone)
   │  1. connects once, you approve with your passphrase (OAuth)
   ▼
Cloudflare Worker  https://<server>.<you>.workers.dev/mcp
   │  2. uses your service login, stored as an encrypted Worker secret
   ▼
The service (e.g. kaloricketabulky.cz)
```

- **Code** lives here on GitHub. **Secrets** (passwords) live only in Cloudflare, never in this repo.
- **GitHub Actions** (`.github/workflows/deploy.yml`) deploys with a Cloudflare API token stored as a GitHub secret.

## One-time setup

1. **Cloudflare account**: sign up free at https://dash.cloudflare.com/sign-up, open *Workers & Pages* once and pick your `workers.dev` subdomain.
2. **API token**: Cloudflare → *My Profile → API Tokens → Create Token* → template **Edit Cloudflare Workers** → create, copy the token.
3. **Account ID**: Cloudflare → *Workers & Pages* → copy *Account ID* from the right-hand side.
4. **GitHub secrets**: this repo → *Settings → Secrets and variables → Actions → New repository secret*:
   `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
5. **First deploy**: this repo → *Actions → Deploy MCP servers → Run workflow*.

Then follow the server's own README for its secrets and for connecting Claude.

## Adding another server later

1. Copy `servers/kaloricke-tabulky` to `servers/<new-name>`.
2. Change `name` in its `wrangler.jsonc`, replace `src/kt.ts` and `src/tools.ts` with the new service's client and tools. `src/auth.ts` and most of `src/index.ts` are reusable as they are.
3. `npm install` in that folder (to refresh `package-lock.json`), commit, push. The workflow deploys only the changed server.
4. Set its secrets in Cloudflare (see below) and add it to Claude as a custom connector.

## Setting Worker secrets

Cloudflare → *Workers & Pages* → the worker → *Settings → Variables and Secrets → Add* → type **Secret**.
Or from a terminal: `npx wrangler secret put NAME` inside the server's folder.
Secrets survive redeploys.
