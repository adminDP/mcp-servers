// Copy one day of the Kalorické tabulky (KT) diary into MyFitnessPal.
//
// The caller passes the KT day exactly as the Kalorické tabulky connector's get_diary
// returns it. For every KT item this tool:
//   1. skips it if the MFP diary already has the same food, meal and amount (safe to re-run);
//   2. otherwise finds an MFP food for it: the one used last time (remembered in KV), the
//      user's own "KT" copy, or one of the first 5 database results whose name shares at
//      least half of the KT title's words and whose nutrition is within 5 % of KT's;
//   3. creates a private KT copy (brand "KT") when nothing fits;
//   4. logs everything in one request.
// Cloudflare's free plan allows 50 outgoing requests per call, so a day with many new
// foods may need two calls; the answer says when ("pending").

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MfpError, type DiaryEntry, type Food, type MfpClient, type Serving } from "./mfp";

const KJ_PER_KCAL = 4.184;
const REQUEST_BUDGET = 44; // keep a few of the 50 for logging and errors
const TOLERANCE = 0.05;
const BRAND = "KT";
const mapKey = (ktFoodId: string) => `kt2mfp:v1:${ktFoodId}`;

type Kind = "mass" | "portion";
interface Amount {
  kind: Kind;
  qty: number; // grams/ml for mass, number of portions for portion
  unit: string; // g | ml | porce
}
interface PerUnit {
  kcal: number;
  protein: number;
  carbohydrates: number;
  fat: number;
}
interface Mapping {
  id: string;
  version: string;
  serving: Serving;
  kind: Kind;
  unit: string;
  kcal: number; // per gram/ml or per portion, to notice when KT's values change
}
interface KtItem {
  title: string;
  amount: string;
  energy: string | number;
  protein_g?: number | null;
  carbs_g?: number | null;
  fat_g?: number | null;
  food_id: string;
  saved_meal_id?: string | null;
}

const norm = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
const r1 = (n: number) => Math.round(n * 10) / 10;

/** "4 x plátek (14 g)" → 56 g, "0,5 x balení (180 g)" → 90 g, "27 x 1 g" → 27 g, "porce" → 1 portion. */
export function parseAmount(text: string, isSavedMeal: boolean): Amount {
  const t = text.replace(/ /g, " ").replace(/,/g, ".").trim();
  const m = t.match(/^(?:([\d.]+)\s*x\s*)?(.*)$/i)!;
  const mult = m[1] ? parseFloat(m[1]) : 1;
  const rest = m[2].trim();
  // A saved meal ("Moje jídla") is one portion whatever its weight; that's how it was copied before.
  if (isSavedMeal) return { kind: "portion", qty: mult, unit: "porce" };
  const inBrackets = rest.match(/\(([\d.]+)\s*(g|ml)\)\s*$/i);
  if (inBrackets) return { kind: "mass", qty: mult * parseFloat(inBrackets[1]), unit: inBrackets[2].toLowerCase() };
  const plain = rest.match(/^([\d.]+)\s*(g|ml)$/i);
  if (plain) return { kind: "mass", qty: mult * parseFloat(plain[1]), unit: plain[2].toLowerCase() };
  const n = rest.match(/^([\d.]+)\s*(.*)$/);
  if (n) return { kind: "portion", qty: mult * parseFloat(n[1]), unit: "porce" };
  return { kind: "portion", qty: mult, unit: "porce" };
}

export function parseKj(energy: string | number): number {
  if (typeof energy === "number") return energy;
  const isKcal = /kcal/i.test(energy);
  const v = parseFloat(energy.replace(/kj|kcal/gi, "").replace(/[\s ]/g, "").replace(/,/g, "."));
  if (!Number.isFinite(v)) throw new MfpError(`Can't read the energy "${energy}".`);
  return isKcal ? v * KJ_PER_KCAL : v;
}

/** KT meal → MFP meal position (Breakfast, Lunch, Dinner, Snacks). */
function mealIndex(ktMeal: string): number {
  const m = norm(ktMeal);
  if (m.startsWith("snidan")) return 0;
  if (m.startsWith("obed")) return 1;
  if (m === "vecere") return 2;
  return 3; // svačiny, druhá večeře
}

const GRAM = ["g", "gram", "grams"];
const ML = ["ml", "milliliter", "milliliters"];
const PORTION = ["porce", "portion", "serving", "porci"];

function unitMatches(serving: Serving, a: Amount): boolean {
  const u = norm(serving.unit).replace(/\(.*\)/, "").trim();
  if (a.kind === "portion") return serving.value === 1 && PORTION.includes(u);
  return (a.unit === "ml" ? ML : GRAM).includes(u);
}

/** Nutrition of a food per gram/ml or per portion, using a serving that fits the amount's unit. */
function perUnitOf(food: Food, a: Amount): { serving: Serving; per: PerUnit } | undefined {
  const serving = (food.serving_sizes ?? []).find((s) => unitMatches(s, a));
  if (!serving) return undefined;
  const n = food.nutritional_contents ?? {};
  const k = serving.nutrition_multiplier / serving.value;
  const e = n.energy ? (n.energy.unit === "kilojoules" ? n.energy.value / KJ_PER_KCAL : n.energy.value) : 0;
  return {
    serving,
    per: { kcal: e * k, protein: (n.protein ?? 0) * k, carbohydrates: (n.carbohydrates ?? 0) * k, fat: (n.fat ?? 0) * k },
  };
}

function close(a: number, b: number, absSlack: number) {
  return Math.abs(a - b) <= Math.max(TOLERANCE * Math.max(a, b), absSlack);
}

/** Within 5 %: energy tightly, macros with a little absolute slack (1 g per 100 g, 0.5 g per portion). */
function fits(food: Food, a: Amount, want: PerUnit) {
  const got = perUnitOf(food, a);
  if (!got) return undefined;
  const slack = a.kind === "mass" ? 0.01 : 0.5;
  const ok =
    close(got.per.kcal, want.kcal, a.kind === "mass" ? 0.02 : 2) &&
    close(got.per.protein, want.protein, slack) &&
    close(got.per.carbohydrates, want.carbohydrates, slack) &&
    close(got.per.fat, want.fat, slack);
  return ok ? got.serving : undefined;
}

// Words that say little about what the food is ("bez cukru" matched Kofola for black tea).
const GENERIC = new Set(["bez", "cukru", "cukrem", "tuku", "the", "and", "with", "obsah", "obsahem", "vysokym", "high", "protein"]);

/**
 * The KT title's first meaningful word appears in the MFP name, and so do at least half of its
 * meaningful words (3+ letters, without diacritics, generic words left out).
 */
export function similarName(ktTitle: string, mfpName: string) {
  const words = (t: string) => norm(t).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !GENERIC.has(w));
  const want = words(ktTitle);
  if (!want.length) return false;
  const have = new Set(words(mfpName));
  return have.has(want[0]) && want.filter((w) => have.has(w)).length * 2 >= want.length;
}

/** Water, plain tea and the like: any 0 kcal food "fits", so only the name can tell them apart. */
const isZero = (per: PerUnit) => per.kcal === 0 && per.protein === 0 && per.carbohydrates === 0 && per.fat === 0;

function entryAmount(e: DiaryEntry): { qty: number; unit: string; portion: boolean } | undefined {
  const s = e.serving_size;
  if (!s) return undefined;
  const u = norm(s.unit).replace(/\(.*\)/, "").trim();
  if (GRAM.includes(u)) return { qty: e.servings * s.value, unit: "g", portion: false };
  if (ML.includes(u)) return { qty: e.servings * s.value, unit: "ml", portion: false };
  return { qty: e.servings * s.value, unit: u, portion: true };
}

function sameAmount(e: DiaryEntry, a: Amount) {
  const got = entryAmount(e);
  if (!got) return false;
  if (a.kind === "portion") return got.portion && Math.abs(got.qty - a.qty) <= 0.02 * a.qty + 0.001;
  return !got.portion && got.unit === a.unit && Math.abs(got.qty - a.qty) <= Math.max(0.02 * a.qty, 0.5);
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

export function registerSyncTool(server: McpServer, mfp: MfpClient, kv: KVNamespace) {
  server.registerTool(
    "sync_kt_day",
    {
      description:
        "Copy one day of the Kalorické tabulky diary into MyFitnessPal. Pass `meals` exactly as the Kalorické tabulky " +
        "get_diary tool returns them. Items already in MFP (same food, meal, amount) are skipped, so re-running is safe. " +
        "Foods are matched to the previous copy, the user's own 'KT' foods or a database food within 5 % of KT's values; " +
        "otherwise a private KT copy is created. If the answer has pending > 0, call again with the same input. " +
        "Use dry_run to see the plan without writing anything.",
      inputSchema: {
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("The diary day, YYYY-MM-DD."),
        meals: z.array(z.object({ meal: z.string(), items: z.array(ktItemSchema) })),
        dry_run: z.boolean().default(false),
      },
    },
    async ({ date, meals: ktMeals, dry_run }) => {
      const [existing, mfpMeals] = await Promise.all([mfp.diary(date), mfp.mealNames(date)]);
      if (mfpMeals.length < 4) throw new MfpError(`Expected 4 MFP meals, found: ${mfpMeals.join(", ")}.`);
      const used = new Set<string>();
      const known = new Map<string, Mapping>();
      const report = {
        date,
        dry_run: dry_run || undefined,
        already_there: [] as string[],
        added: [] as string[],
        created_foods: [] as string[],
        matched_database: [] as string[],
        pending: [] as string[],
        extra_in_mfp: [] as string[],
        problems: [] as string[],
      };
      const toLog: { food: { id: string; version: string }; serving: Serving; servings: number; meal: string; date: string }[] = [];
      const labels: string[] = [];

      for (const { meal: ktMeal, items } of ktMeals) {
        const meal = mfpMeals[mealIndex(ktMeal)];
        for (const item of items) {
          const label = `${item.title} ${item.amount} → ${meal}`;
          try {
            const a = parseAmount(item.amount, !!item.saved_meal_id);
            const per: PerUnit = {
              kcal: parseKj(item.energy) / KJ_PER_KCAL / a.qty,
              protein: (item.protein_g ?? 0) / a.qty,
              carbohydrates: (item.carbs_g ?? 0) / a.qty,
              fat: (item.fat_g ?? 0) / a.qty,
            };
            const suffixed = `${item.title} (KT ${item.food_id.slice(0, 6)})`;
            // The diary shows own foods as "<brand> - <name>".
            const names = new Set([item.title, suffixed].flatMap((n) => [norm(n), norm(`${BRAND} - ${n}`)]));

            // 1. Already logged? Match by name first (costs nothing), then by remembered food id.
            let mapping = known.get(item.food_id);
            if (!mapping) {
              const stored = await kv.get(mapKey(item.food_id));
              mapping = stored ? (JSON.parse(stored) as Mapping) : undefined;
            }
            // A remembered 0 kcal match may be a wrong database food (found by values alone): look again.
            if (mapping && isZero(per) && !known.has(item.food_id)) mapping = undefined;
            if (mapping && (mapping.kind !== a.kind || mapping.unit !== a.unit || !close(mapping.kcal, per.kcal, a.kind === "mass" ? 0.02 : 2))) {
              mapping = undefined; // KT's values changed or the unit differs: look again
            }
            const dup = existing.find(
              (e) =>
                !used.has(e.id) &&
                e.meal_name === meal &&
                (e.food?.id === mapping?.id || names.has(norm(e.food?.description ?? ""))) &&
                sameAmount(e, a),
            );
            if (dup) {
              used.add(dup.id);
              report.already_there.push(label);
              if (!mapping && dup.food?.id && dup.food.version && dup.serving_size && !dry_run) {
                const m: Mapping = { id: dup.food.id, version: dup.food.version, serving: dup.serving_size, kind: a.kind, unit: a.unit, kcal: per.kcal };
                await kv.put(mapKey(item.food_id), JSON.stringify(m));
              }
              continue;
            }

            if (!mapping) {
              if (mfp.requests >= REQUEST_BUDGET) {
                report.pending.push(label);
                continue;
              }
              mapping = await findOrCreate(mfp, item, a, per, suffixed, dry_run, report);
              if (!mapping) {
                labels.push(label); // dry run: the food would be created first
                continue;
              }
              known.set(item.food_id, mapping);
              if (!dry_run) await kv.put(mapKey(item.food_id), JSON.stringify(mapping));
            }
            const servings = Math.round((a.qty / mapping.serving.value) * 10000) / 10000;
            toLog.push({ food: { id: mapping.id, version: mapping.version }, serving: mapping.serving, servings, meal, date });
            labels.push(label);
          } catch (e) {
            report.problems.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      }

      if (dry_run) {
        report.added = labels.map((l) => `(would add) ${l}`);
      } else if (toLog.length) {
        await mfp.addEntries(toLog);
        report.added = labels;
      }
      if (!report.pending.length) {
        for (const e of existing) {
          if (!used.has(e.id)) {
            const amt = entryAmount(e);
            report.extra_in_mfp.push(`${e.food?.description} ${amt ? `${r1(amt.qty)} ${amt.unit}` : ""} (${e.meal_name}, entry_id ${e.id})`);
          }
        }
      }
      const out = Object.fromEntries(Object.entries(report).filter(([, v]) => (Array.isArray(v) ? v.length : v !== undefined)));
      return { content: [{ type: "text" as const, text: JSON.stringify(out, null, 1) }] };
    },
  );
}

async function findOrCreate(
  mfp: MfpClient,
  item: KtItem,
  a: Amount,
  per: PerUnit,
  suffixed: string,
  dryRun: boolean,
  report: { created_foods: string[]; matched_database: string[] },
): Promise<Mapping | undefined> {
  const toMapping = (food: Food, serving: Serving): Mapping => ({
    id: String(food.id),
    version: String(food.version ?? food.id),
    serving: { value: serving.value, unit: serving.unit, nutrition_multiplier: serving.nutrition_multiplier },
    kind: a.kind,
    unit: a.unit,
    kcal: per.kcal,
  });

  // 2. The user's own KT copy with the same name and (nearly) the same values.
  let nameTaken = false;
  const mine = (await mfp.myFoods(item.title)).filter(
    (f) => (f.brand_name ?? "") === BRAND && [norm(item.title), norm(suffixed)].includes(norm(f.description)),
  );
  for (const f of mine.slice(0, 3)) {
    const food = await mfp.food(String(f.id)).catch(() => undefined);
    if (!food) continue;
    if (norm(food.description) === norm(item.title)) nameTaken = true;
    const serving = fits(food, a, per);
    if (serving) return toMapping(food, serving);
  }

  // 3. A database food whose nutrition is within 5 % of KT's (not for 0 kcal items, where values prove nothing).
  const hits = isZero(per) ? [] : await mfp.search(item.title).catch(() => []);
  for (const h of hits.slice(0, 5)) {
    if (!h.food_id || mfp.requests >= REQUEST_BUDGET) break;
    if (!similarName(item.title, `${h.name} ${h.info}`)) continue; // no fetch for an unrelated hit
    const food = await mfp.food(h.food_id).catch(() => undefined);
    const serving = food && fits(food, a, per);
    if (food && serving) {
      report.matched_database.push(`${item.title} → ${food.description}${food.brand_name ? ` (${food.brand_name})` : ""}`);
      return toMapping(food, serving);
    }
  }

  // 4. Create a private KT copy: per 100 g/ml, or per portion.
  const description = nameTaken ? suffixed : item.title;
  const servingDef = a.kind === "mass" ? { value: 100, unit: a.unit } : { value: 1, unit: "porce" };
  const f = servingDef.value;
  report.created_foods.push(`${description} (${servingDef.value} ${servingDef.unit}: ${Math.round(per.kcal * f)} kcal)`);
  if (dryRun) return undefined;
  const food = await mfp.createFood({
    description,
    brand: BRAND,
    serving: servingDef,
    nutrition: { kcal: per.kcal * f, protein: per.protein * f, carbohydrates: per.carbohydrates * f, fat: per.fat * f },
  });
  const serving = food.serving_sizes?.[0] ?? { ...servingDef, nutrition_multiplier: 1 };
  return toMapping(food, serving);
}
