// Copy one day of the Kalorické tabulky (KT) diary into NaGram.
//
// The caller passes the KT day exactly as the Kalorické tabulky connector's get_diary
// returns it. For every KT item this tool:
//   1. skips it if the NaGram diary already has the same food, meal and amount (safe to re-run);
//   2. otherwise finds a NaGram food for it: the one used last time (remembered in KV), the
//      user's own copy, or a database food with a similar name and nutrition within 5 % of KT's;
//   3. creates an own food with KT's values when nothing fits;
//   4. logs it.
// The rules mirror servers/myfitnesspal/src/sync.ts; servers deploy separately, so nothing is shared.
// Cloudflare's free plan allows 50 outgoing requests per call, so a day with many new
// foods may need two calls; the answer says when ("pending").

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { NagramError, type Meal, type NagramClient } from "./nagram";

type Json = Record<string, any>;

const KJ_PER_KCAL = 4.184;
const REQUEST_LIMIT = 46; // of 50, leaving room for a new sign-in and the final check
const REQUESTS_PER_ITEM = 5; // at most: own foods, database, create food, create meal, log
const TOLERANCE = 0.05;
const mapKey = (ktFoodId: string) => `kt2nagram:v1:${ktFoodId}`;

/** NaGram's unit for an amount. Saved KT meals and amounts without grams are counted in pieces (portions). */
type Unit = "Gram" | "Milliliter" | "Piece";
interface Amount {
  qty: number;
  unit: Unit;
}
interface Nutrients {
  kcal: number;
  protein: number;
  carbohydrates: number;
  fat: number;
}
interface Mapping {
  id: string;
  unit: Unit;
  kcal: number; // KT's, per g/ml/piece, to notice when KT's values change
}

const norm = (s: string) =>
  s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
const r1 = (n: number) => Math.round(n * 10) / 10;

/** "4 x plátek (14 g)" → 56 g, "0,5 x balení (180 g)" → 90 g, "27 x 1 g" → 27 g, "porce" → 1 piece. */
export function parseAmount(text: string, isSavedMeal: boolean): Amount {
  const t = text.replace(/\u00a0/g, " ").replace(/,/g, ".").trim();
  const m = t.match(/^(?:([\d.]+)\s*x\s*)?(.*)$/i)!;
  const mult = m[1] ? parseFloat(m[1]) : 1;
  const rest = m[2].trim();
  if (isSavedMeal) return { qty: mult, unit: "Piece" };
  const mass = rest.match(/\(([\d.]+)\s*(g|ml)\)\s*$/i) ?? rest.match(/^([\d.]+)\s*(g|ml)$/i);
  if (mass) return { qty: mult * parseFloat(mass[1]), unit: mass[2].toLowerCase() === "ml" ? "Milliliter" : "Gram" };
  const n = rest.match(/^([\d.]+)/);
  return { qty: n ? mult * parseFloat(n[1]) : mult, unit: "Piece" };
}

export function parseKcal(energy: string | number): number {
  if (typeof energy === "number") return energy / KJ_PER_KCAL;
  const v = parseFloat(energy.replace(/kj|kcal/gi, "").replace(/\s/g, "").replace(/,/g, "."));
  if (!Number.isFinite(v)) throw new NagramError(`Can't read the energy "${energy}".`);
  return /kcal/i.test(energy) ? v : v / KJ_PER_KCAL;
}

const MEAL_SLOTS: Record<string, Meal> = {
  snidane: "Breakfast",
  "dopoledni svacina": "Snack",
  obed: "Lunch",
  "odpoledni svacina": "Late_snack",
  vecere: "Dinner",
  "druha vecere": "Late_dinner",
};

const close = (a: number, b: number, slack: number) => Math.abs(a - b) <= Math.max(TOLERANCE * Math.max(a, b), slack) + 1e-9;
const sameAmount = (a: number, b: number, unit: Unit) =>
  Math.abs(a - b) <= (unit === "Piece" ? 0.02 * b + 0.001 : Math.max(0.02 * b, 0.5));

/** Nutrition per g/ml/piece. */
function perUnit(food: Json): Nutrients | undefined {
  const amount = Number(food.amount);
  if (!(amount > 0)) return undefined;
  const of = (key: string) => Number(food[key] ?? 0) / amount;
  return { kcal: of("calories"), protein: of("protein"), carbohydrates: of("carbohydrates"), fat: of("fat") };
}

/** Within 5 %, with a little absolute slack: 2 kcal and 1 g per 100 g, or 2 kcal and 0.5 g per piece. */
function fits(food: Json, unit: Unit, want: Nutrients): boolean {
  const got = food.weight_units === unit ? perUnit(food) : undefined;
  if (!got) return false;
  const slack = unit === "Piece" ? 0.5 : 0.01;
  return (
    close(got.kcal, want.kcal, unit === "Piece" ? 2 : 0.02) &&
    close(got.protein, want.protein, slack) &&
    close(got.carbohydrates, want.carbohydrates, slack) &&
    close(got.fat, want.fat, slack)
  );
}

// Words that say little about what the food is.
const GENERIC = new Set(["bez", "cukru", "cukrem", "tuku", "the", "and", "with", "obsah", "obsahem", "vysokym", "high", "protein"]);
const words = (t: string) => norm(t).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !GENERIC.has(w));

/**
 * How well a database name fits a KT title, or 0 when it doesn't: the title's first meaningful word
 * and at least half of all its meaningful words must be there. Extra words count against it.
 */
export function nameScore(ktTitle: string, name: string, needAll: boolean): number {
  const want = [...new Set(words(ktTitle))];
  const have = new Set(words(name));
  const joined = norm(name).replace(/[^a-z0-9]/g, "");
  const has = (w: string) => have.has(w) || (w.length >= 6 && joined.includes(w)); // "Penthapro" = "Pentha Pro"
  if (!want.length || !has(want[0])) return 0;
  const shared = want.filter(has).length;
  if (shared < want.length * (needAll ? 1 : 0.5)) return 0;
  return (2 * shared) / (want.length + have.size);
}

const ktItemSchema = z.object({
  title: z.string(),
  amount: z.string(),
  energy: z.union([z.string(), z.number()]),
  protein_g: z.number().nullable().optional(),
  carbs_g: z.number().nullable().optional(),
  fat_g: z.number().nullable().optional(),
  food_id: z.string(),
  saved_meal_id: z.string().nullable().optional(),
});
type KtItem = z.infer<typeof ktItemSchema>;

const ownName = (item: KtItem) => `${item.title} (KT ${item.food_id.slice(0, 6)})`;

export function registerSyncTool(server: McpServer, nagram: NagramClient, kv: KVNamespace) {
  server.registerTool(
    "sync_kt_day",
    {
      description:
        "Copy one day of the Kalorické tabulky diary into NaGram. Pass `meals` exactly as the Kalorické tabulky " +
        "get_diary tool returns them. Items already in NaGram (same food, meal, amount) are skipped, so re-running is safe. " +
        "Foods are matched to the previous copy, the user's own foods or a database food within 5 % of KT's values; " +
        "otherwise an own food is created. If the answer has pending, call again with the same input. " +
        "Use dry_run to see the plan without writing anything. Needs Premium.",
      inputSchema: {
        date: z.iso.date().describe("The diary day, YYYY-MM-DD."),
        meals: z.array(z.object({ meal: z.string(), items: z.array(ktItemSchema) })),
        dry_run: z.boolean().default(false),
      },
    },
    async ({ date, meals, dry_run }) => {
      const day = await nagram.getDay(date);
      const mealIds = new Map<Meal, string>();
      const existing: { meal: Meal; entry: Json }[] = [];
      for (const m of (day.meals ?? []) as Json[]) {
        if (!mealIds.has(m.meal_type)) mealIds.set(m.meal_type, m.guid);
        for (const entry of m.ingredients ?? []) existing.push({ meal: m.meal_type, entry });
      }
      const used = new Set<string>();
      const planned = new Set<string>(); // foods a dry run has already listed as new
      const known = new Map<string, Mapping>();
      const report = {
        already_there: [] as string[],
        added: [] as string[],
        created_foods: [] as string[],
        matched_database: [] as string[],
        pending: [] as string[],
        extra_in_nagram: [] as string[],
        problems: [] as string[],
      };
      let ktKcal = 0;

      for (const { meal: ktMeal, items } of meals) {
        for (const item of items) {
          const label = `${item.title} ${item.amount} → ${ktMeal}`;
          try {
            const slot = MEAL_SLOTS[norm(ktMeal)];
            if (!slot) throw new NagramError(`Unknown meal "${ktMeal}".`);
            const a = parseAmount(item.amount, !!item.saved_meal_id);
            if (!(a.qty > 0)) throw new NagramError(`Can't read the amount "${item.amount}".`);
            const kcal = parseKcal(item.energy);
            ktKcal += kcal;
            const want: Nutrients = {
              kcal: kcal / a.qty,
              protein: (item.protein_g ?? 0) / a.qty,
              carbohydrates: (item.carbs_g ?? 0) / a.qty,
              fat: (item.fat_g ?? 0) / a.qty,
            };

            let mapping = known.get(item.food_id) ?? (await kv.get<Mapping>(mapKey(item.food_id), "json")) ?? undefined;
            if (mapping && (mapping.unit !== a.unit || !close(mapping.kcal, want.kcal, a.unit === "Piece" ? 2 : 0.02))) {
              mapping = undefined; // KT's values or unit changed: look again
            }

            const names = new Set([norm(item.title), norm(ownName(item))]);
            const alreadyLogged = (foodId?: string) => {
              const dup = existing.find(
                ({ meal, entry }) =>
                  !used.has(entry.guid) &&
                  meal === slot &&
                  (entry.ingredient_guid === foodId || names.has(norm(entry.name ?? ""))) &&
                  entry.weight_units === a.unit &&
                  sameAmount(Number(entry.amount), a.qty, a.unit),
              );
              if (!dup) return false;
              used.add(dup.entry.guid);
              report.already_there.push(label);
              return true;
            };
            if (alreadyLogged(mapping?.id)) continue;

            if (nagram.requests + (mapping ? 2 : REQUESTS_PER_ITEM) > REQUEST_LIMIT) {
              report.pending.push(label);
              continue;
            }
            if (!mapping) {
              mapping = await findOrCreate(nagram, item, a.unit, want, dry_run, planned, report);
              if (mapping) {
                known.set(item.food_id, mapping);
                if (!dry_run) await kv.put(mapKey(item.food_id), JSON.stringify(mapping));
                // KV can lag behind a call made seconds ago, so the food may be in the diary after all.
                if (alreadyLogged(mapping.id)) continue;
              }
            }
            if (!dry_run) {
              let mealId = mealIds.get(slot);
              if (!mealId) mealIds.set(slot, (mealId = await nagram.createMeal(date, slot)));
              await nagram.addMealFood(mealId, mapping!.id, Math.round(a.qty * 100) / 100);
            }
            report.added.push(label);
          } catch (e) {
            report.problems.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      }

      // Entries that aren't in KT; with pending items a leftover could still be one of them.
      if (!report.pending.length) {
        for (const { meal, entry } of existing) {
          if (!used.has(entry.guid)) {
            report.extra_in_nagram.push(`${entry.name} ${Number(entry.amount)} (${meal}, entry_id ${entry.guid})`);
          }
        }
      }
      const lists = Object.fromEntries(Object.entries(report).filter(([, v]) => v.length));
      const totals: Json = { kt_kcal: r1(ktKcal) };
      if (!dry_run) {
        const after = (await nagram.getDay(date)).meals ?? [];
        const entries = after.flatMap((m: Json) => [...(m.ingredients ?? []), ...(m.recipes ?? [])]);
        totals.nagram_kcal = r1(entries.reduce((sum: number, e: Json) => sum + Number(e.calories ?? e.calories_in_total ?? 0), 0));
      }
      const out = { date, ...(dry_run && { dry_run }), ...lists, ...totals };
      return { content: [{ type: "text" as const, text: JSON.stringify(out, null, 1) }] };
    },
  );
}

/** Returns undefined only in a dry run, when the food would have to be created. */
async function findOrCreate(
  nagram: NagramClient,
  item: KtItem,
  unit: Unit,
  want: Nutrients,
  dryRun: boolean,
  planned: Set<string>,
  report: { created_foods: string[]; matched_database: string[] },
): Promise<Mapping | undefined> {
  const toMapping = (food: Json): Mapping => ({ id: food.guid, unit, kcal: want.kcal });

  // The user's own copy with the same name and (nearly) the same values.
  const own = (await nagram.ownFoods(item.title)).filter((f) => [norm(item.title), norm(ownName(item))].includes(norm(f.name)));
  const mine = own.find((f) => fits(f, unit, want));
  if (mine) return toMapping(mine);

  // A database food. For 0 kcal items any other 0 kcal food fits, so those always get their own copy.
  const isZero = !want.kcal && !want.protein && !want.carbohydrates && !want.fat;
  if (!isZero && unit !== "Piece") {
    const query = item.title.replace(/\(.*?\)/g, " ").replace(/\s+/g, " ").trim() || item.title;
    const nearZero = want.kcal < 0.05; // diet drinks: only the name tells them apart
    const best = (await nagram.searchFoods(query, 30)).results
      .filter((f) => fits(f, unit, want))
      .map((f) => ({ f, score: nameScore(query, f.name, nearZero) }))
      .filter((c) => c.score > 0)
      .sort((x, y) => y.score - x.score)[0]?.f;
    if (best) {
      report.matched_database.push(`${item.title} → ${best.name}`);
      return toMapping(best);
    }
  }

  const name = own.length ? ownName(item) : item.title;
  const per = unit === "Piece" ? 1 : 100;
  if (dryRun && planned.has(item.food_id)) return undefined;
  planned.add(item.food_id);
  const label = `${name} (${per} ${unit}: ${Math.round(want.kcal * per)} kcal)`;
  if (dryRun) {
    report.created_foods.push(label);
    return undefined;
  }
  const food = await nagram.createFood({
    name,
    weight_units: unit,
    amount: per,
    package_size: null,
    portion_size: null,
    from_source: "user",
    barcodes: [],
    calories: r1(want.kcal * per),
    protein: r1(want.protein * per),
    carbohydrates: r1(want.carbohydrates * per),
    fat: r1(want.fat * per),
    // KT's diary doesn't return these, so leave them unknown. NaGram refuses an unknown fiber; its website sends 0.
    saturated_fats: null,
    sugars: null,
    salt: null,
    fiber: 0,
  });
  if (!food?.guid) throw new NagramError("NaGram returned no id for the new food; its API may have changed.");
  report.created_foods.push(label);
  return toMapping(food);
}
