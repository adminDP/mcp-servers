import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  KtClient,
  MEALS,
  MEAL_NAMES,
  isoFromMs,
  ktDate,
  pragueToday,
  shiftIso,
  type DiaryItem,
  type MealKey,
} from "./kt";

const mealSchema = z
  .enum(Object.keys(MEALS) as [MealKey, ...MealKey[]])
  .describe(
    "Meal slot: breakfast (Snídaně), morning_snack (Dopolední svačina), lunch (Oběd), " +
      "afternoon_snack (Odpolední svačina), dinner (Večeře), second_dinner (Druhá večeře)",
  );
const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional()
  .describe("YYYY-MM-DD. Defaults to today in Prague.");

const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 1) }],
});

const normalize = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

function compactItem(f: DiaryItem) {
  return {
    entry_id: f.id,
    title: f.title,
    amount: f.unit,
    energy: f.energy == null ? undefined : `${f.energy} ${f.energyUnit ?? ""}`.trim(),
    protein_g: f.protein,
    carbs_g: f.carbohydrate,
    fat_g: f.fat,
    food_id: f.guidType ?? undefined,
    saved_meal_id: f.guidUserMeal ?? undefined,
  };
}

export function registerTools(server: McpServer, kt: KtClient) {
  server.registerTool(
    "search_foods",
    {
      description:
        "Search the Kalorické tabulky food database by Czech name or brand. Returns food_id, title, brand and kcal per 100 g/ml. " +
        "Before searching, check recent_foods and list_saved_meals: the user usually logs the same items, and their exact entry beats a guess.",
      inputSchema: { query: z.string().min(2) },
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => {
      const hits = await kt.searchFoods(query);
      return json(
        hits.slice(0, 20).map((h) => ({
          food_id: h.id,
          type: h.clazz,
          title: h.title,
          brand: h.brandName ?? undefined,
          kcal_per_100: `${h.value} ${h.energyUnit ?? "kcal"} / 100 ${h.unit}`,
        })),
      );
    },
  );

  server.registerTool(
    "get_food_units",
    {
      description:
        "List the units a food can be logged in (grams, 'kus (60 g)', 'krajíc (50 g)', 'balení (180 g)'…) with their unit_id. " +
        "Use it when the user gives pieces/slices/packs rather than grams.",
      inputSchema: { food_id: z.string(), date: dateSchema },
      annotations: { readOnlyHint: true },
    },
    async ({ food_id, date }) => {
      const form = await kt.getAddForm(food_id, ktDate(date));
      return json({
        title: form.title,
        default_unit_id: form.unitGuid,
        units: form.unitOptions.map((u) => ({ unit_id: u.id, title: u.title, grams_or_ml: u.multiplier })),
      });
    },
  );

  server.registerTool(
    "add_food",
    {
      description:
        "Log a food into the diary. `amount` counts units: with no unit_id it is grams (or ml for drinks); " +
        "with a unit_id from get_food_units it is the number of those units (e.g. 2 × 'krajíc (50 g)').",
      inputSchema: {
        food_id: z.string(),
        amount: z.number().positive(),
        unit_id: z.string().optional(),
        meal: mealSchema,
        date: dateSchema,
      },
    },
    async ({ food_id, amount, unit_id, meal, date }) => {
      const day = date ?? pragueToday();
      const { title, unit } = await kt.addFood({
        foodId: food_id,
        amount,
        unitId: unit_id,
        mealId: MEALS[meal],
        date: ktDate(day),
      });
      return json({ logged: title, amount: `${amount} × ${unit.title}`, meal: MEAL_NAMES[MEALS[meal]], date: day });
    },
  );

  server.registerTool(
    "list_saved_meals",
    {
      description:
        "List the user's saved meals ('Moje jídla', e.g. a breakfast drink they log every day) with their saved_meal_id.",
      inputSchema: { query: z.string().optional().describe("Optional filter by name") },
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => {
      const meals = await kt.listSavedMeals(query ?? "");
      return json(
        meals.map((m) => ({ saved_meal_id: m.guid, title: m.title, energy: m.energy, unit: m.energyUnit })),
      );
    },
  );

  server.registerTool(
    "add_saved_meal",
    {
      description: "Log one whole saved meal ('Moje jídla') into the diary as a single entry.",
      inputSchema: { saved_meal_id: z.string(), meal: mealSchema, date: dateSchema },
    },
    async ({ saved_meal_id, meal, date }) => {
      const day = date ?? pragueToday();
      const title = await kt.addSavedMeal(saved_meal_id, ktDate(day), MEALS[meal]);
      return json({ logged: title, meal: MEAL_NAMES[MEALS[meal]], date: day });
    },
  );

  server.registerTool(
    "get_diary",
    {
      description:
        "Read one day of the diary: every entry per meal (with entry_id for edits) plus the day's totals against goals.",
      inputSchema: { date: dateSchema },
      annotations: { readOnlyHint: true },
    },
    async ({ date }) => {
      const day = ktDate(date);
      const [diary, summary] = await Promise.all([kt.getDiary(day), kt.getDaySummary(day)]);
      return json({
        date: date ?? pragueToday(),
        meals: diary.times
          .filter((t) => t.foodstuff.length)
          .map((t) => ({ meal: t.title, energy: t.energyTotal, items: t.foodstuff.map(compactItem) })),
        // Energy values follow the account's unit setting (kJ or kcal); see summary.energyUnit.
        summary,
      });
    },
  );

  server.registerTool(
    "recent_foods",
    {
      description:
        "What the user has logged recently, grouped by food and sorted by how often, with the usual amount and meal. " +
        "Use this first to resolve loose names ('my usual bread', 'the salad') to the exact item they normally pick.",
      inputSchema: {
        days: z.number().int().min(1).max(30).default(14),
        query: z.string().optional().describe("Optional name filter, diacritics-insensitive"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ days, query }) => {
      const end = pragueToday();
      const energy = await kt.getEnergyRange(ktDate(shiftIso(end, 1 - days)), ktDate(end));
      const logged = energy.values
        .filter((p) => p.from != null && p.value > 0)
        .map((p) => isoFromMs(p.from!))
        .slice(-days);
      const words = query ? normalize(query).split(" ") : [];
      const groups = new Map<
        string,
        { title: string; food_id?: string; saved_meal_id?: string; times: number; last_date: string; amounts: Record<string, number>; meals: Record<string, number> }
      >();
      // Sequential and capped well under Cloudflare's per-request subrequest limit.
      for (const iso of logged) {
        const diary = await kt.getDiary(ktDate(iso));
        for (const t of diary.times) {
          for (const f of t.foodstuff) {
            if (words.length && !words.every((w) => normalize(f.title).includes(w))) continue;
            const key = f.guidType ?? f.guidUserMeal ?? `own:${f.title}`;
            const g = groups.get(key) ?? {
              title: f.title,
              food_id: f.guidType ?? undefined,
              saved_meal_id: f.guidUserMeal ?? undefined,
              times: 0,
              last_date: iso,
              amounts: {},
              meals: {},
            };
            g.times++;
            if (iso > g.last_date) g.last_date = iso;
            const amount = f.unit ?? "?";
            g.amounts[amount] = (g.amounts[amount] ?? 0) + 1;
            g.meals[t.title] = (g.meals[t.title] ?? 0) + 1;
            groups.set(key, g);
          }
        }
      }
      const top = (r: Record<string, number>) => Object.entries(r).sort((a, b) => b[1] - a[1])[0]?.[0];
      return json({
        days_with_entries: logged.length,
        foods: [...groups.values()]
          .sort((a, b) => b.times - a.times || b.last_date.localeCompare(a.last_date))
          .slice(0, 60)
          .map((g) => ({
            title: g.title,
            food_id: g.food_id,
            saved_meal_id: g.saved_meal_id,
            times: g.times,
            usual_amount: top(g.amounts),
            usual_meal: top(g.meals),
            last_date: g.last_date,
          })),
      });
    },
  );

  server.registerTool(
    "update_entry_amount",
    {
      description: "Change the amount (and optionally the unit) of an existing diary entry, by entry_id from get_diary.",
      inputSchema: { entry_id: z.string(), amount: z.number().positive(), unit_id: z.string().optional() },
    },
    async ({ entry_id, amount, unit_id }) => {
      await kt.updateAmount(entry_id, amount, unit_id);
      return json({ updated: entry_id, amount, unit_id });
    },
  );

  server.registerTool(
    "delete_entries",
    {
      description: "Delete diary entries by entry_id (from get_diary). Confirm with the user first.",
      inputSchema: { entry_ids: z.array(z.string()).min(1) },
      annotations: { destructiveHint: true },
    },
    async ({ entry_ids }) => {
      await kt.deleteEntries(entry_ids);
      return json({ deleted: entry_ids });
    },
  );
}
