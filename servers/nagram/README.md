# NaGram MCP

Lets Claude (or any MCP client) search recipes and foods on [nagram.cz](https://nagram.cz), and use your NaGram diary and shopping list.

> Unofficial. NaGram has no public API; this uses the same internal endpoints as their website, which can
> change without notice. For personal use on your own account only, at a human pace.

## Tools

| Tool | What it does | Needs |
|---|---|---|
| `search_recipes` | About 1,800 recipes by name, meal, tag, calories, time, diet, included or excluded foods; sortable by any nutrient | nothing |
| `get_recipe` | Ingredients scaled to your portions, steps, nutrition per portion | nothing |
| `list_recipe_tags` | Tags to filter by | nothing |
| `search_foods` | Food database with nutrition | nothing |
| `list_favorite_recipes` / `set_favorite_recipe` | Your favourites | account |
| `get_diary` | A day's meals, totals and goals | Premium |
| `add_recipe_to_diary` / `add_food_to_diary` | Log a recipe or a food | Premium |
| `update_diary_entry` / `delete_diary_entries` | Fix a logged entry | Premium |
| `sync_kt_day` | Copy one day of the Kalorické tabulky diary (pass KT's `get_diary` meals as they are). Skips what is already there; reuses the earlier copy, your own food or a database food within 5 % of KT's values; otherwise creates an own food, which NaGram's staff can see and may approve into its public database | Premium |
| `get_shopping_list` | Foods and recipes on your list | Premium |
| `add_recipe_to_shopping_list` / `add_food_to_shopping_list` / `remove_from_shopping_list` | Change the list | Premium |

The website also counts drinks logged as food toward your water intake; this server does not.

## Secrets (set in Cloudflare after the first deploy)

| Name | Value |
|---|---|
| `OWNER_PASSPHRASE` | a long phrase you make up; you type it once when connecting Claude |
| `NAGRAM_EMAIL`, `NAGRAM_PASSWORD` (optional) | your NaGram login. Without them only the recipe and food search tools work. If you sign in with Google or Apple, set a password first via *forgotten password*. |
| `STATIC_TOKEN` (optional) | a random string of 24+ characters, for clients that can't do OAuth |

## Connect

claude.ai → *Settings → Connectors → Add custom connector*, name `NaGram`, URL `https://nagram-mcp.<your-subdomain>.workers.dev/mcp`.
For Gemini CLI, Codex and others see the [Kalorické tabulky README](../kaloricke-tabulky/README.md#other-ai-clients-gemini-cli-codex-antigravity-cursor); it works the same way.

API notes: [`../../docs/nagram-api.md`](../../docs/nagram-api.md).
