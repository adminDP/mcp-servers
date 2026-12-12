# Kalorické tabulky MCP

Lets Claude log food into your [kaloricketabulky.cz](https://www.kaloricketabulky.cz) diary without driving a browser.

> Unofficial. Kalorické tabulky (Dine4Fit) has no public API; this uses the same internal endpoints as
> their website, which can change without notice. For personal use on your own account only, at a human pace.

## Tools

| Tool | What it does |
|---|---|
| `recent_foods` | What you logged in the last N days, grouped and sorted by frequency, with usual amount and meal. Claude uses this first to resolve loose names. |
| `list_saved_meals` / `add_saved_meal` | Your "Moje jídla" (e.g. *ranní lektvar*), logged as one entry. |
| `search_foods` | Search the food database. |
| `get_food_units` | Units for a food (`kus (60 g)`, `krajíc (50 g)`, `balení`…). |
| `add_food` | Log a food: grams/ml, or N × a unit. Any date, any meal slot. |
| `get_diary` | A day's entries and totals vs. goals. |
| `update_entry_amount` / `delete_entries` | Fix a logged entry. |

Meal slots: `breakfast`, `morning_snack`, `lunch`, `afternoon_snack`, `dinner`, `second_dinner`.

## Secrets (set in Cloudflare after the first deploy)

| Name | Value |
|---|---|
| `KT_EMAIL` | your Kalorické tabulky login email |
| `KT_PASSWORD` | your Kalorické tabulky password |
| `OWNER_PASSPHRASE` | a long phrase you make up; you type it once when connecting Claude |

## Connect Claude

claude.ai → *Settings → Connectors → Add custom connector*
- Name: `Kalorické tabulky`
- URL: `https://kaloricke-tabulky-mcp.<your-subdomain>.workers.dev/mcp`

Click *Connect*. A page from your Worker asks for `OWNER_PASSPHRASE` → *Allow*. Done; it works on web, desktop and phone.

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars    # fill in
npm run dev -- --local-protocol https
```

API notes: [`../../docs/kt-api.md`](../../docs/kt-api.md).
