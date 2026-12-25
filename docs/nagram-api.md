# NaGram API notes

Unofficial, read from the website's own JavaScript on 2026-12-24. Base URL `https://nagram.cz/api`, JSON in and out.

**Verified live (no login):** `recipe`, `recipe/{guid or slug}`, `ingredient?search=`, `ingredient/{guid}`, `tag`.
**Verified with a real Premium account:** everything under *Account*, except `refresh_token`.

## Recipes: `GET recipe?status=Approved&…`

- `search`, `limit`, `offset`, `meal_types`, `difficulty`, `cooking_type` (comma-separated), `dietary_preference`, `diet_types`, `dietary_goal`
- `tags`: comma-separated, matches **any**, case-sensitive (`Lívance` works, `lívance` finds nothing)
- `calories__gte/lte`, `time_minutes__gte/lte`; unknown filters are silently ignored (e.g. `protein_in_total__gte`)
- `must_ingredients`, `exclude_ingredients`: food guids
- `order`: `created_at`, `time_minutes`, or `<nutrient>_in_total`, `-` prefix for descending. Other values return HTTP 500.
- Despite the name, `*_in_total` is **per portion**, and ingredient amounts are for **one portion**; `portion_size` is how many portions the recipe was written for.
- Responses contain authors' e-mail addresses. The server never passes them on.

## Account (`Authorization: Bearer <access>`)

- `POST login {email, password}` and `POST refresh_token {refresh}` return `{access, refresh}`. The access JWT carries `user_guid` and `is_premium`.
- Diary: `GET meal_day/{date}` (404 = empty day; the website reads `day_goals` from its body), `POST meal {meal_type, date}`, `POST meal_recipe {meal, recipe, portion_size}`, `POST meal_ingredient {meal, ingredient, amount}`, `PATCH`/`DELETE` on `meal_recipe/{guid}`, `meal_ingredient/{guid}`, `DELETE meal/{guid}`. Deleting the last entry leaves an empty meal behind.
- Own foods: `GET ingredient/personal?search=&limit=&offset=`, `POST ingredient {name, weight_units: Gram|Milliliter|Piece, amount: 100|100|1, calories, protein, …, from_source: "user", barcodes: []}`, `PATCH`/`DELETE ingredient/{guid}`. Only `sugars`, `saturated_fats` and `salt` may be null; the other nutrients need a number (the website sends 0). New ones have status Pending; NaGram's staff may approve them into the public database, after which they can't be edited or deleted.
- Shopping list: `GET cart/{user_guid}` (404 = empty), `POST cart_recipe {recipe}`, `POST cart_ingredient {ingredient, amount}`, `PATCH`/`DELETE` on `cart_recipe/{guid}`, `cart_ingredient/{guid}`
- Favourites: `GET recipe/favorites`, `POST user/{user_guid}/favorites {favorites: [guid], add}`
