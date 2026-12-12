import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MfpClient, MfpError, pragueToday, shiftIso, type DiaryEntry, type Food, type Nutrition, type Serving } from "./mfp";

const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional()
  .describe("YYYY-MM-DD. Defaults to today in Prague.");
const mealSchema = z
  .string()
  .min(1)
  .describe("Meal name as the account spells it (see list_meals), e.g. Breakfast, Lunch, Dinner, Snacks.");

const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 1) }],
});

const r1 = (n: unknown) => (typeof n === "number" ? Math.round(n * 10) / 10 : undefined);
const norm = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

function macros(n: Nutrition | undefined, factor = 1) {
  if (!n) return {};
  return {
    energy: n.energy ? energyText(n.energy.value * factor, n.energy.unit) : undefined,
    protein_g: r1((n.protein ?? 0) * factor),
    carbs_g: r1((n.carbohydrates ?? 0) * factor),
    fat_g: r1((n.fat ?? 0) * factor),
    fiber_g: n.fiber == null ? undefined : r1(n.fiber * factor),
    sugar_g: n.sugar == null ? undefined : r1(n.sugar * factor),
  };
}

/** MFP mixes units (foods and goals in kcal, diary entries in the account's kJ), so always show both. */
function energyText(value: number, unit: string) {
  const kcal = unit === "kilojoules" ? value / 4.184 : value;
  return `${Math.round(kcal)} kcal (${Math.round(kcal * 4.184)} kJ)`;
}

const servingLabel = (s: Serving) => `${Math.round(s.value * 1000) / 1000} ${s.unit}`;

function entryView(e: DiaryEntry) {
  const s = e.serving_size;
  return {
    entry_id: e.id,
    name: e.food?.description,
    brand: e.food?.brand_name || undefined,
    amount: s ? `${r1(e.servings * s.value)} ${s.unit}` : `${e.servings} serving(s)`,
    food_id: e.food?.id,
    ...macros(e.nutritional_contents),
  };
}

function sum(entries: DiaryEntry[]) {
  const t = { energy: 0, unit: "", protein: 0, carbohydrates: 0, fat: 0 };
  for (const e of entries) {
    const n = e.nutritional_contents ?? {};
    t.energy += n.energy?.value ?? 0;
    t.unit ||= n.energy?.unit ?? "";
    t.protein += n.protein ?? 0;
    t.carbohydrates += n.carbohydrates ?? 0;
    t.fat += n.fat ?? 0;
  }
  return macros({ energy: { value: t.energy, unit: t.unit }, protein: t.protein, carbohydrates: t.carbohydrates, fat: t.fat });
}

/** Match a requested meal to the account's own meal names. */
function resolveMeal(wanted: string, meals: string[]): string {
  if (!meals.length) throw new MfpError("Could not read this account's meals from MyFitnessPal.");
  const w = norm(wanted);
  const exact = meals.find((m) => norm(m) === w || norm(m) === `${w}s` || `${norm(m)}s` === w);
  if (exact) return exact;
  const defaults: Record<string, number> = { breakfast: 0, snidane: 0, lunch: 1, obed: 1, dinner: 2, vecere: 2, snack: 3, snacks: 3, svacina: 3 };
  const i = defaults[w];
  if (i !== undefined && i < meals.length) return meals[i];
  throw new MfpError(`No meal called "${wanted}". This account's meals: ${meals.join(", ")}.`);
}

const GRAM_UNITS = ["g", "gram", "grams", "gramy", "gramu"];
const ML_UNITS = ["ml", "milliliter", "milliliters", "millilitre", "millilitres"];

/** Pick a serving for `unit` and turn `quantity` of that unit into MFP's servings count. */
function chooseServing(food: Food, quantity: number, unit?: string): { serving: Serving; servings: number } {
  const sizes = food.serving_sizes ?? [];
  if (!sizes.length) throw new MfpError(`Food ${food.id} has no serving sizes.`);
  if (!unit) return { serving: sizes[0], servings: quantity };
  const u = norm(unit);
  const aliases = GRAM_UNITS.includes(u) ? GRAM_UNITS : ML_UNITS.includes(u) ? ML_UNITS : [u];
  const unitOf = (s: Serving) => norm(s.unit).replace(/\(.*\)/, "").trim();
  let matches = sizes.filter((s) => aliases.includes(unitOf(s)));
  if (!matches.length) matches = sizes.filter((s) => norm(s.unit).includes(u));
  if (!matches.length) {
    throw new MfpError(`"${food.description}" has no "${unit}" serving. Available: ${sizes.map(servingLabel).join("; ")}.`);
  }
  // Prefer "1 g" over "100 g" so quantity is a literal count of the unit.
  const serving = matches.find((s) => s.value === 1) ?? matches[0];
  return { serving, servings: Math.round((quantity / serving.value) * 10000) / 10000 };
}

export function registerTools(server: McpServer, mfp: MfpClient) {
  server.registerTool(
    "get_diary",
    {
      description: "Read a day's MyFitnessPal food diary: entries grouped by meal (with entry_id and food_id), totals and the day's goals.",
      inputSchema: { date: dateSchema },
      annotations: { readOnlyHint: true },
    },
    async ({ date }) => {
      const day = date ?? pragueToday();
      const [entries, goals, meals] = await Promise.all([mfp.diary(day), mfp.goals(day), mfp.mealNames(day).catch(() => [])]);
      const byMeal: Record<string, ReturnType<typeof entryView>[]> = {};
      for (const m of meals) byMeal[m] = [];
      for (const e of entries) (byMeal[e.meal_name] ??= []).push(entryView(e));
      return json({ date: day, meals: byMeal, total: sum(entries), goal: macros(goals) });
    },
  );

  server.registerTool(
    "recent_foods",
    {
      description:
        "What the user logged in the last N days, grouped by food and serving, most frequent first, with usual amount and meal. " +
        "Use this FIRST to resolve loose names like 'my usual coffee' before searching: re-logging the same food_id is best.",
      inputSchema: { days: z.number().int().min(1).max(21).default(10) },
      annotations: { readOnlyHint: true },
    },
    async ({ days }) => {
      const today = pragueToday();
      const dates = Array.from({ length: days }, (_, i) => shiftIso(today, -i));
      const daysEntries = await Promise.all(dates.map((d) => mfp.diary(d).catch(() => [] as DiaryEntry[])));
      const groups = new Map<string, { food_id?: string; name?: string; brand?: string; unit?: string; count: number; amounts: number[]; meals: Record<string, number>; last: string }>();
      daysEntries.forEach((entries, i) => {
        for (const e of entries) {
          const key = `${e.food?.id}|${e.serving_size?.unit}`;
          const g = groups.get(key) ?? { food_id: e.food?.id, name: e.food?.description, brand: e.food?.brand_name || undefined, unit: e.serving_size?.unit, count: 0, amounts: [], meals: {}, last: dates[i] };
          g.count++;
          g.amounts.push((e.servings ?? 1) * (e.serving_size?.value ?? 1));
          g.meals[e.meal_name] = (g.meals[e.meal_name] ?? 0) + 1;
          if (dates[i] > g.last) g.last = dates[i];
          groups.set(key, g);
        }
      });
      const out = [...groups.values()]
        .sort((a, b) => b.count - a.count || b.last.localeCompare(a.last))
        .map((g) => {
          const sorted = [...g.amounts].sort((a, b) => a - b);
          return {
            food_id: g.food_id,
            name: g.name,
            brand: g.brand,
            times: g.count,
            usual_amount: `${r1(sorted[Math.floor(sorted.length / 2)])} ${g.unit ?? ""}`.trim(),
            usual_meal: Object.entries(g.meals).sort((a, b) => b[1] - a[1])[0]?.[0],
            last_logged: g.last,
          };
        });
      return json({ from: dates[dates.length - 1], to: today, foods: out });
    },
  );

  server.registerTool(
    "search_foods",
    {
      description:
        "Search the MyFitnessPal food database. Returns food_id, name and the site's one-line info (brand, serving, energy). " +
        "Check recent_foods and my_foods first: the user's own earlier choice beats a guess.",
      inputSchema: { query: z.string().min(2), limit: z.number().int().min(1).max(25).default(10) },
      annotations: { readOnlyHint: true },
    },
    async ({ query, limit }) => {
      const hits = await mfp.search(query);
      return json(hits.slice(0, limit).map((h) => ({ food_id: h.food_id, name: h.name, info: h.info, verified: h.verified || undefined })));
    },
  );

  server.registerTool(
    "my_foods",
    {
      description: "List the user's own custom foods in MyFitnessPal, optionally filtered by text.",
      inputSchema: { search: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ search }) => {
      const foods = await mfp.myFoods(search ?? "");
      return json(foods.slice(0, 50).map((f) => ({ food_id: f.id, name: f.description, brand: f.brand_name || undefined })));
    },
  );

  server.registerTool(
    "get_food",
    {
      description: "Details of one food: its serving sizes (units you can log in) and nutrition per serving.",
      inputSchema: { food_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ food_id }) => {
      const f = await mfp.food(food_id);
      return json({
        food_id: f.id,
        name: f.description,
        brand: f.brand_name || undefined,
        verified: f.verified || undefined,
        servings: (f.serving_sizes ?? []).map((s) => ({ serving: servingLabel(s), ...macros(f.nutritional_contents, s.nutrition_multiplier) })),
      });
    },
  );

  server.registerTool(
    "list_meals",
    {
      description: "The meal sections this MyFitnessPal account uses, in diary order.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => json(await mfp.mealNames(pragueToday())),
  );

  server.registerTool(
    "add_food",
    {
      description:
        "Log a food into the MyFitnessPal diary. `quantity` counts `unit` (e.g. 150 + 'g', 250 + 'ml', 2 + 'slice'); " +
        "without `unit` it counts the food's default serving. Units come from get_food. Returns the new entry_id.",
      inputSchema: {
        food_id: z.string(),
        quantity: z.number().positive(),
        unit: z.string().optional().describe("Serving unit, e.g. g, ml, slice, cup, piece. Omit for the default serving."),
        meal: mealSchema,
        date: dateSchema,
      },
    },
    async ({ food_id, quantity, unit, meal, date }) => {
      const day = date ?? pragueToday();
      const [food, meals] = await Promise.all([mfp.food(food_id), mfp.mealNames(day)]);
      const mealName = resolveMeal(meal, meals);
      const { serving, servings } = chooseServing(food, quantity, unit);
      const entryId = await mfp.addEntry({ food, serving, servings, meal: mealName, date: day });
      return json({
        logged: food.description,
        amount: `${r1(servings * serving.value)} ${serving.unit}`,
        meal: mealName,
        date: day,
        entry_id: entryId,
        ...macros(food.nutritional_contents, serving.nutrition_multiplier * servings),
      });
    },
  );

  server.registerTool(
    "change_entry",
    {
      description:
        "Change the amount (and/or meal) of a logged entry. MyFitnessPal's API has no edit, so this adds the new entry and deletes the old one.",
      inputSchema: {
        entry_id: z.string(),
        date: dateSchema.describe("The day the entry is on. Defaults to today in Prague."),
        quantity: z.number().positive(),
        unit: z.string().optional(),
        meal: mealSchema.optional(),
      },
    },
    async ({ entry_id, date, quantity, unit, meal }) => {
      const day = date ?? pragueToday();
      const old = (await mfp.diary(day)).find((e) => e.id === entry_id);
      if (!old?.food?.id) throw new MfpError(`No entry ${entry_id} on ${day}. Use get_diary for entry ids.`);
      const [food, meals] = await Promise.all([mfp.food(old.food.id), mfp.mealNames(day)]);
      const mealName = meal ? resolveMeal(meal, meals) : old.meal_name;
      const { serving, servings } = unit || !old.serving_size
        ? chooseServing(food, quantity, unit)
        : chooseServing(food, quantity, old.serving_size.unit);
      const newId = await mfp.addEntry({ food, serving, servings, meal: mealName, date: day });
      await mfp.deleteEntry(entry_id);
      return json({ changed: food.description, amount: `${r1(servings * serving.value)} ${serving.unit}`, meal: mealName, date: day, entry_id: newId });
    },
  );

  server.registerTool(
    "delete_entries",
    {
      description: "Delete diary entries by entry_id (from get_diary).",
      inputSchema: { entry_ids: z.array(z.string()).min(1) },
      annotations: { destructiveHint: true },
    },
    async ({ entry_ids }) => {
      for (const id of entry_ids) await mfp.deleteEntry(id);
      return json({ deleted: entry_ids.length });
    },
  );

  server.registerTool(
    "set_water",
    {
      description: "Set the day's total water intake in millilitres (replaces the day's value, does not add).",
      inputSchema: { milliliters: z.number().min(0).max(20000), date: dateSchema },
    },
    async ({ milliliters, date }) => {
      const day = date ?? pragueToday();
      const saved = await mfp.setWater(day, milliliters);
      return json({ date: day, water_ml: saved ?? milliliters });
    },
  );
}
