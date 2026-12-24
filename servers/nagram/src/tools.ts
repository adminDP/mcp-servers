import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MEALS, NagramClient, SITE, addNutrition, nutrition, type Meal } from "./nagram";

type Json = Record<string, any>;

const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 1) }],
});

const pragueToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague" }).format(new Date());

const dateSchema = z.iso.date().optional().describe("YYYY-MM-DD. Defaults to today in Prague.");
const mealSchema = z
  .enum(MEALS)
  .describe(
    "Meal slot: Breakfast (Snídaně), Snack (Dopolední svačina), Soup (Polévka), Lunch (Oběd), Dessert (Dezert), " +
      "Late_snack (Odpolední svačina), Dinner (Večeře), Late_dinner (Druhá večeře), Drinks (Nápoje), Supplements (Doplňky)",
  );
const recipeRef = z
  .string()
  .regex(/^[\w-]+$/)
  .describe("recipe_id or slug from search_recipes");

const UNITS: Record<string, string> = { Gram: "g", Milliliter: "ml", Piece: "pc" };
const unit = (u: unknown) => UNITS[String(u)] ?? String(u ?? "g");

function recipeSummary(r: Json) {
  return {
    recipe_id: r.guid,
    name: r.name,
    url: `${SITE}/recepty/${r.slug}`,
    time_minutes: r.time_minutes ?? undefined,
    difficulty: r.difficulty ?? undefined,
    meal_types: r.meal_types,
    recipe_makes_portions: r.portion_size ?? undefined,
    per_portion: nutrition(r),
  };
}

function foodSummary(f: Json) {
  return {
    food_id: f.guid,
    name: f.name,
    unit: unit(f.weight_units),
    nutrition_per: `${Number(f.amount)} ${unit(f.weight_units)}`,
    nutrition: nutrition(f),
    package_size: f.package_size ? Number(f.package_size) : undefined,
    servings: f.serving_options?.length
      ? f.serving_options.map((s: Json) => `${s.kind} = ${s.grams} g`)
      : undefined,
  };
}

const diaryRecipe = (r: Json) => ({
  entry_id: r.guid,
  type: "recipe" as const,
  name: r.name,
  portions: Number(r.portion_size),
  recipe_id: r.recipe_guid,
  nutrition: nutrition(r),
});
const diaryFood = (f: Json) => ({
  entry_id: f.guid,
  type: "food" as const,
  name: f.name,
  amount: `${Number(f.amount)} ${unit(f.weight_units)}`,
  food_id: f.ingredient_guid,
  nutrition: nutrition(f),
});

function daySummary(day: Json, date: string) {
  const meals = ((day.meals ?? []) as Json[])
    .toSorted((a, b) => MEALS.indexOf(a.meal_type) - MEALS.indexOf(b.meal_type))
    .map((m) => {
      const items = [...(m.recipes ?? []).map(diaryRecipe), ...(m.ingredients ?? []).map(diaryFood)];
      return { meal: m.meal_type as Meal, items, total: addNutrition(items.map((i) => i.nutrition)) };
    });
  return {
    date,
    meals,
    total: addNutrition(meals.map((m) => m.total)),
    goals: day.day_goals ? nutrition(day.day_goals) : undefined,
    note: day.note || undefined,
  };
}

const cartFood = (i: Json) => ({ item_id: i.guid, name: i.name, amount: `${Number(i.amount)} ${unit(i.weight_units)}` });

export function registerTools(server: McpServer, nagram: NagramClient) {
  // ---- recipes and foods: no account needed ----------------------------------

  server.registerTool(
    "search_recipes",
    {
      description:
        "Search about 1,800 Czech recipes on nagram.cz. Nutrition is per portion. All filters combine. Search words are Czech " +
        "and match the recipe name; if nothing fits, use fewer words or filters. " +
        "For 'high protein' sort by protein, highest first, and cap calories. For 'what can I cook with X' get the food_id from search_foods and use with_foods.",
      inputSchema: {
        query: z.string().optional().describe("Czech words, e.g. 'kuřecí kari'"),
        meal_types: z
          .array(z.enum(["Breakfast", "Snack", "Lunch", "Dinner", "Dessert", "Soup", "Drinks"]))
          .optional()
          .describe("Any of these"),
        tags: z.array(z.string()).optional().describe("Any of these tags, spelled exactly as in list_recipe_tags"),
        min_kcal: z.number().int().positive().optional(),
        max_kcal: z.number().int().positive().optional(),
        max_minutes: z.number().int().positive().optional(),
        difficulty: z.array(z.enum(["Easy", "Medium", "Difficult"])).optional(),
        served: z.enum(["Warm", "Cold"]).optional(),
        preference: z.enum(["Pescetarian", "Vegetarian", "Vegan"]).optional(),
        diet: z
          .enum([
            "Sparing",
            "Restricted fat",
            "Restricted remains",
            "Diabetic",
            "Gluten free",
            "Lactose intolerant",
            "Cow protein allergy",
            "Dysphagia",
            "Nutritional",
            "Diet for gout",
            "For high cholesterol",
            "For pregnant and breastfeeding",
          ])
          .optional()
          .describe("Recipes NaGram marks as suitable for this diet"),
        goal: z.enum(["Weight loss", "Weight gain"]).optional(),
        with_foods: z.array(z.uuid()).optional().describe("food_ids the recipe must contain"),
        without_foods: z.array(z.uuid()).optional().describe("food_ids the recipe must not contain"),
        sort_by: z
          .enum(["created_at", "calories", "protein", "carbohydrates", "fat", "sugars", "salt", "fiber", "time_minutes"])
          .optional(),
        highest_first: z.boolean().optional().describe("Sort direction. Default false: lowest (or oldest) first."),
        limit: z.number().int().min(1).max(50).default(10),
        offset: z.number().int().min(0).default(0),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      const field = a.sort_by && (["created_at", "time_minutes"].includes(a.sort_by) ? a.sort_by : `${a.sort_by}_in_total`);
      const page = await nagram.searchRecipes({
        search: a.query?.trim(),
        meal_types: a.meal_types?.join(","),
        tags: a.tags?.join(","),
        calories__gte: a.min_kcal,
        calories__lte: a.max_kcal,
        time_minutes__lte: a.max_minutes,
        difficulty: a.difficulty?.join(","),
        cooking_type: a.served,
        dietary_preference: a.preference,
        diet_types: a.diet,
        dietary_goal: a.goal,
        must_ingredients: a.with_foods?.join(","),
        exclude_ingredients: a.without_foods?.join(","),
        order: field && `${a.highest_first ? "-" : ""}${field}`,
        limit: a.limit,
        offset: a.offset || undefined,
      });
      return json({ total_found: page.count, recipes: page.results.map(recipeSummary) });
    },
  );

  server.registerTool(
    "get_recipe",
    {
      description:
        "Full recipe: ingredients, steps, tags and nutrition per portion. Ingredient amounts are scaled to `portions` " +
        "(default: the number the recipe was written for).",
      inputSchema: { recipe: recipeRef, portions: z.number().positive().max(100).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ recipe, portions }) => {
      const r = await nagram.getRecipe(recipe);
      // The API stores ingredient amounts for one portion.
      const count = portions ?? (Number(r.portion_size) || 1);
      return json({
        ...recipeSummary(r),
        resting_minutes: r.resting_time ?? undefined,
        author: r.creator?.username,
        tags: r.tags,
        suitable_for_diets: r.diet_types,
        ingredients_for_portions: count,
        ingredients: (r.ingredients as Json[]).map((i) => ({
          food_id: i.ingredient,
          name: i.name,
          amount: `${Math.round(Number(i.amount) * count * 100) / 100} ${unit(i.weight_units)}`,
          part: i.segment && i.segment !== "Main" ? i.segment : undefined,
        })),
        steps: Object.entries((r.steps ?? {}) as Record<string, Json>)
          .sort(([a], [b]) => Number(a) - Number(b))
          .map(([, s]) => s.step_text)
          .filter(Boolean),
      });
    },
  );

  server.registerTool(
    "list_recipe_tags",
    {
      description: "All recipe tags (cuisines, seasons, Airfryer, Do krabičky…) usable in search_recipes.",
      annotations: { readOnlyHint: true },
    },
    async () => json(await nagram.listTags()),
  );

  server.registerTool(
    "search_foods",
    {
      description: "Search NaGram's food database (about 70,000 Czech foods) by name or brand, with nutrition.",
      inputSchema: { query: z.string().min(2), limit: z.number().int().min(1).max(30).default(10) },
      annotations: { readOnlyHint: true },
    },
    async ({ query, limit }) => json((await nagram.searchFoods(query, limit)).results.slice(0, limit).map(foodSummary)),
  );

  // ---- account ---------------------------------------------------------------

  server.registerTool(
    "get_diary",
    {
      description: "The user's NaGram diary (Jídelníček) for a day: meals, entries with entry_id, totals and goals. Needs Premium.",
      inputSchema: { date: dateSchema },
      annotations: { readOnlyHint: true },
    },
    async ({ date = pragueToday() }) => json(daySummary(await nagram.getDay(date), date)),
  );

  server.registerTool(
    "add_recipe_to_diary",
    {
      description: "Log a NaGram recipe into the user's NaGram diary. Needs Premium.",
      inputSchema: { recipe: recipeRef, portions: z.number().positive().default(1), meal: mealSchema, date: dateSchema },
    },
    async ({ recipe, portions, meal, date = pragueToday() }) => {
      const r = await nagram.getRecipe(recipe);
      const entry = await nagram.addToDiary(date, meal, "meal_recipe", { recipe: r.guid, portion_size: portions });
      return json({ logged: r.name, portions, meal, date, entry_id: entry.guid });
    },
  );

  server.registerTool(
    "add_food_to_diary",
    {
      description:
        "Log a food into the user's NaGram diary. `amount` is in the food's own unit from search_foods (g, ml or pieces). Needs Premium.",
      inputSchema: { food_id: z.uuid(), amount: z.number().positive(), meal: mealSchema, date: dateSchema },
    },
    async ({ food_id, amount, meal, date = pragueToday() }) => {
      const food = await nagram.getFood(food_id);
      const entry = await nagram.addToDiary(date, meal, "meal_ingredient", { ingredient: food_id, amount });
      return json({ logged: food.name, amount: `${amount} ${unit(food.weight_units)}`, meal, date, entry_id: entry.guid });
    },
  );

  // Entry ids alone don't say whether they are recipes or foods, so look them up in the day.
  async function findEntries(date: string, ids: string[]) {
    const entries = daySummary(await nagram.getDay(date), date).meals.flatMap((m) => m.items);
    return ids.map((id) => {
      const entry = entries.find((e) => e.entry_id === id);
      if (!entry) throw new Error(`No entry ${id} in the diary on ${date}. Nothing was changed.`);
      return { ...entry, kind: entry.type === "recipe" ? ("meal_recipe" as const) : ("meal_ingredient" as const) };
    });
  }

  server.registerTool(
    "update_diary_entry",
    {
      description: "Change how much of an entry was eaten: portions for a recipe, or the amount in g/ml/pieces for a food.",
      inputSchema: { entry_id: z.uuid(), amount: z.number().positive(), date: dateSchema },
      annotations: { idempotentHint: true },
    },
    async ({ entry_id, amount, date = pragueToday() }) => {
      const [entry] = await findEntries(date, [entry_id]);
      await nagram.updateDiaryItem(entry.kind, entry_id, entry.type === "recipe" ? { portion_size: amount } : { amount });
      return json({ updated: entry.name, [entry.type === "recipe" ? "portions" : "amount"]: amount, date });
    },
  );

  server.registerTool(
    "delete_diary_entries",
    {
      description: "Delete entries from the NaGram diary by entry_id (from get_diary).",
      inputSchema: { entry_ids: z.array(z.uuid()).min(1).max(30), date: dateSchema },
      annotations: { destructiveHint: true },
    },
    async ({ entry_ids, date = pragueToday() }) => {
      const entries = await findEntries(date, [...new Set(entry_ids)]);
      for (const e of entries) await nagram.deleteDiaryItem(e.kind, e.entry_id);
      return json({ deleted: entries.map((e) => e.name), date });
    },
  );

  server.registerTool(
    "list_favorite_recipes",
    {
      description: "The user's favourite recipes (Oblíbené) on NaGram.",
      inputSchema: { limit: z.number().int().min(1).max(50).default(20), offset: z.number().int().min(0).default(0) },
      annotations: { readOnlyHint: true },
    },
    async ({ limit, offset }) => {
      const page = await nagram.favoriteRecipes(limit, offset);
      return json({ total_found: page.count, recipes: page.results.map(recipeSummary) });
    },
  );

  server.registerTool(
    "set_favorite_recipe",
    {
      description: "Add a recipe to the user's favourites, or remove it with favorite=false.",
      inputSchema: { recipe: recipeRef, favorite: z.boolean().default(true) },
      annotations: { idempotentHint: true },
    },
    async ({ recipe, favorite }) => {
      const r = await nagram.getRecipe(recipe);
      await nagram.setFavorite(r.guid, favorite);
      return json({ recipe: r.name, favorite });
    },
  );

  server.registerTool(
    "get_shopping_list",
    {
      description: "The user's NaGram shopping list (Nákupní seznam): single foods, and recipes with their ingredients. Needs Premium.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const cart = await nagram.getCart();
      return json({
        foods: cart.ingredients.map(cartFood),
        recipes: cart.recipes.map((r) => ({
          item_id: r.guid,
          name: r.name,
          portions: Number(r.portion_size),
          ingredients: ((r.ingredients ?? []) as Json[]).map(({ name, amount, weight_units }) => ({
            name,
            amount: `${Number(amount)} ${unit(weight_units)}`,
          })),
        })),
      });
    },
  );

  server.registerTool(
    "add_recipe_to_shopping_list",
    {
      description: "Put a recipe's ingredients on the NaGram shopping list. Needs Premium.",
      inputSchema: { recipe: recipeRef, portions: z.number().positive().optional() },
    },
    async ({ recipe, portions }) => {
      const r = await nagram.getRecipe(recipe);
      await nagram.addRecipeToCart(r.guid, portions);
      return json({ added: r.name, portions: portions ?? "NaGram default" });
    },
  );

  server.registerTool(
    "add_food_to_shopping_list",
    {
      description:
        "Put a food on the NaGram shopping list; if it is already there, the amount is added to it. " +
        "`amount` is in the food's own unit from search_foods. Needs Premium.",
      inputSchema: { food_id: z.uuid(), amount: z.number().positive() },
    },
    async ({ food_id, amount }) => {
      const food = await nagram.getFood(food_id);
      await nagram.addFoodToCart(food_id, amount);
      return json({ added: food.name, amount: `${amount} ${unit(food.weight_units)}` });
    },
  );

  server.registerTool(
    "remove_from_shopping_list",
    {
      description: "Remove whole items (a food, or a recipe with all its ingredients) from the shopping list by item_id.",
      inputSchema: { item_ids: z.array(z.uuid()).min(1).max(50) },
      annotations: { destructiveHint: true },
    },
    async ({ item_ids }) => {
      const cart = await nagram.getCart();
      const items = [...new Set(item_ids)].map((id) => {
        const recipe = cart.recipes.find((r) => r.guid === id);
        const found = recipe ?? cart.ingredients.find((i) => i.guid === id);
        if (!found) throw new Error(`No item ${id} on the shopping list. Nothing was removed.`);
        return { id, name: found.name, kind: recipe ? ("cart_recipe" as const) : ("cart_ingredient" as const) };
      });
      for (const i of items) await nagram.deleteCartItem(i.kind, i.id);
      return json({ removed: items.map((i) => i.name) });
    },
  );
}
