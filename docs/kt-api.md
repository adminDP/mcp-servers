# kaloricketabulky.cz internal API notes

Unofficial and can change at any time. Compiled from public community projects
(MartyJRE/tabulky-mcp `docs/api.md`, stany9g/kt-mcp, nikopol666/kaloricke-tabulky-MCP), not from any official source.

- Base `https://www.kaloricketabulky.cz`, append `format=json`. Response `{code, message, data}`, `code 0` = OK.
- Send `Accept: application/json, text/plain, */*` and `X-Requested-With: XMLHttpRequest`.
- Logged-out calls answer `302 → /login`. Dates in paths are `dd.mm.yyyy`.

| What | Request |
|---|---|
| Login | `POST /login/create` `{email, password: md5(password)}` → session cookies (skip `kaloricketabulky_token`) |
| Search (public) | `GET /autocomplete/foodstuff?query=` |
| Add form | `GET /user/foodstuff/add/form/{foodId}/{date}/get` (its `date` is always today) |
| Add food | `POST /user/foodstuff/add` with the add form + `date`, `diaryTimeGuid`, `multiplier`, `unitGuid` |
| Diary | `GET /user/diary/{date}/get`, totals `GET /user/diary/summary/{date}/get` |
| Edit amount | `GET /user/diary/foodstuff/unit/form/{entryId}`, `POST /user/diary/foodstuff/unit/edit` |
| Delete | `GET /user/diary/foodstuff/delete/{id,id}` |
| Saved meals | `GET /user/settings/meal/list?limit=100&query=` |
| Log saved meal | `GET /user/meal/add/form/{guid}`, then `POST /user/meal/add` (one source says `/user/recipe/add`; the client tries both) |
| kcal per day | `GET /statistic/energy/{from}/{to}/get` |

Meal slot ids: 1 Snídaně, 2 Dopolední svačina, 3 Oběd, 4 Odpolední svačina, 5 Večeře, 6 Druhá večeře.
