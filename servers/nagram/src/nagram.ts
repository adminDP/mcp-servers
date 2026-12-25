// Client for nagram.cz's unofficial web API (https://nagram.cz/api).
//
// There is no public API documentation. These are the JSON endpoints the website
// itself calls, see docs/nagram-api.md. Recipes and foods are readable without an
// account; the diary and shopping list need a login and NaGram Premium.

const API = "https://nagram.cz/api";
export const SITE = "https://nagram.cz";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;

export const MEALS = [
  "Breakfast",
  "Snack",
  "Soup",
  "Lunch",
  "Dessert",
  "Late_snack",
  "Dinner",
  "Late_dinner",
  "Drinks",
  "Supplements",
] as const;
export type Meal = (typeof MEALS)[number];

const NUTRIENTS = {
  calories: "kcal",
  kilojoules: "kj",
  protein: "protein_g",
  carbohydrates: "carbs_g",
  sugars: "sugars_g",
  fat: "fat_g",
  saturated_fats: "saturated_fat_g",
  fiber: "fiber_g",
  salt: "salt_g",
} as const;
export type Nutrition = Partial<Record<(typeof NUTRIENTS)[keyof typeof NUTRIENTS], number>>;

/** Reads nutrients from an API object. Recipes carry an `_in_total` suffix, foods don't. */
export function nutrition(source: Record<string, unknown> | null | undefined): Nutrition {
  const out: Nutrition = {};
  for (const [key, name] of Object.entries(NUTRIENTS)) {
    const raw = source?.[key] ?? source?.[`${key}_in_total`];
    if (raw == null || raw === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value)) out[name] = Math.round(value * 10) / 10;
  }
  return out;
}

export function addNutrition(items: Nutrition[]): Nutrition {
  const out: Nutrition = {};
  for (const item of items) {
    for (const [name, value] of Object.entries(item) as [keyof Nutrition, number][]) {
      out[name] = Math.round(((out[name] ?? 0) + value) * 10) / 10;
    }
  }
  return out;
}

type Json = Record<string, any>;
export interface Page {
  count: number;
  results: Json[];
}

interface Session {
  access: string;
  refresh: string;
}

interface Claims {
  exp?: number;
  user_guid?: string;
  is_premium?: boolean;
}

export class NagramError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: Json,
  ) {
    super(message);
  }
}

function claims(token: string): Claims {
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(part), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as Claims;
  } catch {
    return {};
  }
}

const isFresh = (token: string) => (claims(token).exp ?? 0) * 1000 > Date.now() + 60_000;

async function readFailure(res: Response): Promise<{ message: string; body?: Json }> {
  const text = await res.text();
  try {
    const body = JSON.parse(text) as Json;
    return { message: String(body.message ?? body.detail ?? body.code ?? text).slice(0, 300), body };
  } catch {
    // NaGram answers unknown filter values with an HTML error page.
    return { message: res.status >= 500 ? "server error (often an unsupported parameter value)" : `HTTP ${res.status}` };
  }
}

export class NagramClient {
  private session?: Session;
  /** Requests sent so far; Cloudflare's free plan allows 50 per call. */
  requests = 0;

  constructor(
    private readonly email: string | undefined,
    private readonly password: string | undefined,
    private readonly kv: KVNamespace,
  ) {}

  // ---- transport -----------------------------------------------------------

  private send(method: string, path: string, opts: { query?: Json; body?: unknown; token?: string } = {}) {
    this.requests++;
    const url = new URL(`${API}/${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "nagram-mcp" };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    return fetch(url, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  }

  private async parse(res: Response): Promise<any> {
    if (!res.ok) {
      const { message, body } = await readFailure(res);
      throw new NagramError(`NaGram: ${message} (HTTP ${res.status})`, res.status, body);
    }
    return res.status === 204 ? null : res.json();
  }

  private async publicGet(path: string, query?: Json): Promise<any> {
    return this.parse(await this.send("GET", path, { query }));
  }

  private async authed(method: string, path: string, opts: { query?: Json; body?: unknown } = {}): Promise<any> {
    let res = await this.send(method, path, { ...opts, token: (await this.getSession()).access });
    if (res.status === 401) {
      // Revoked early: a 401 means nothing was done, so one retry with a new login is safe.
      res = await this.send(method, path, { ...opts, token: (await this.login()).access });
    }
    return this.parse(res);
  }

  // ---- session -------------------------------------------------------------

  private get cacheKey() {
    return `nagram-session:${this.email?.trim().toLowerCase()}`;
  }

  private async getSession(): Promise<Session> {
    if (!this.email || !this.password) {
      throw new NagramError(
        "This tool needs a NaGram account. Set the NAGRAM_EMAIL and NAGRAM_PASSWORD secrets on the Worker in Cloudflare. " +
          "Recipe and food search work without them.",
      );
    }
    this.session ??= (await this.kv.get<Session>(this.cacheKey, "json")) ?? undefined;
    if (this.session && isFresh(this.session.access)) return this.session;
    if (this.session && isFresh(this.session.refresh)) {
      const res = await this.send("POST", "refresh_token", { body: { refresh: this.session.refresh } });
      if (res.ok) return this.store((await res.json()) as Partial<Session>);
    }
    return this.login();
  }

  private async login(): Promise<Session> {
    const res = await this.send("POST", "login", { body: { email: this.email, password: this.password } });
    if (!res.ok) {
      throw new NagramError(
        `NaGram sign-in failed: ${(await readFailure(res)).message}. Check NAGRAM_EMAIL and NAGRAM_PASSWORD; ` +
          "an account created with Google or Apple needs a password first (nagram.cz, forgotten password).",
        res.status,
      );
    }
    return this.store((await res.json()) as Partial<Session>);
  }

  private async store(next: Partial<Session>): Promise<Session> {
    const session = { access: next.access ?? "", refresh: next.refresh ?? this.session?.refresh ?? "" };
    if (!session.access) throw new NagramError("NaGram sign-in returned no access token; its API may have changed.");
    this.session = session;
    await this.kv.put(this.cacheKey, JSON.stringify(session), { expirationTtl: SESSION_TTL_SECONDS });
    return session;
  }

  private async userGuid(): Promise<string> {
    const guid = claims((await this.getSession()).access).user_guid;
    if (!guid) throw new NagramError("NaGram's sign-in token has no user id; its API may have changed.");
    return guid;
  }

  /** The website offers the diary and shopping list to Premium members only; keep to the same rule. */
  private async requirePremium() {
    if (claims((await this.getSession()).access).is_premium === false) {
      throw new NagramError("This NaGram account has no active Premium, which the diary and shopping list need.");
    }
  }

  // ---- recipes and foods (public) --------------------------------------------

  searchRecipes(query: Json): Promise<Page> {
    return this.publicGet("recipe", { status: "Approved", ...query });
  }

  getRecipe(idOrSlug: string): Promise<Json> {
    return this.publicGet(`recipe/${encodeURIComponent(idOrSlug)}`);
  }

  async listTags(): Promise<string[]> {
    return (await this.publicGet("tag")).tags;
  }

  searchFoods(search: string, limit: number): Promise<Page> {
    return this.publicGet("ingredient", { search, limit });
  }

  getFood(id: string): Promise<Json> {
    return this.publicGet(`ingredient/${encodeURIComponent(id)}`);
  }

  // ---- account ---------------------------------------------------------------

  async favoriteRecipes(limit: number, offset: number): Promise<Page> {
    return this.authed("GET", "recipe/favorites", { query: { limit, offset } });
  }

  async setFavorite(recipeId: string, add: boolean): Promise<void> {
    await this.authed("POST", `user/${await this.userGuid()}/favorites`, { body: { favorites: [recipeId], add } });
  }

  async getDay(date: string): Promise<Json> {
    await this.requirePremium();
    try {
      return await this.authed("GET", `meal_day/${date}`);
    } catch (error) {
      // An empty day is a 404 whose body still carries the day's goals.
      if (error instanceof NagramError && error.status === 404) {
        return { date, meals: [], day_goals: error.body?.day_goals };
      }
      throw error;
    }
  }

  /** Adds one item to a meal, creating the meal first when the day doesn't have it yet. */
  async addToDiary(date: string, meal: Meal, kind: "meal_recipe" | "meal_ingredient", item: Json): Promise<Json> {
    const day = await this.getDay(date);
    const existing = (day.meals ?? []).find((m: Json) => m.meal_type === meal);
    const mealGuid: string = existing?.guid ?? (await this.authed("POST", "meal", { body: { meal_type: meal, date } })).guid;
    try {
      return await this.authed("POST", kind, { body: { ...item, meal: mealGuid } });
    } catch (error) {
      // Don't leave behind the empty meal we just made.
      if (!existing) await this.authed("DELETE", `meal/${mealGuid}`).catch(() => undefined);
      throw error;
    }
  }

  /** Creates a meal the day doesn't have yet and returns its id. */
  async createMeal(date: string, meal: Meal): Promise<string> {
    return (await this.authed("POST", "meal", { body: { meal_type: meal, date } })).guid;
  }

  addMealFood(mealGuid: string, foodId: string, amount: number): Promise<Json> {
    return this.authed("POST", "meal_ingredient", { body: { meal: mealGuid, ingredient: foodId, amount } });
  }

  /** Foods this account created itself. */
  async ownFoods(search: string): Promise<Json[]> {
    return (await this.authed("GET", "ingredient/personal", { query: { search, limit: 24, offset: 0 } })).results ?? [];
  }

  /** NaGram may later approve an own food into its public database; until then only this account can use it. */
  createFood(food: Json): Promise<Json> {
    return this.authed("POST", "ingredient", { body: food });
  }

  updateDiaryItem(kind: "meal_recipe" | "meal_ingredient", id: string, body: Json): Promise<Json> {
    return this.authed("PATCH", `${kind}/${id}`, { body });
  }

  /** Deletes entries, then any meal this left empty (NaGram keeps those as blank slots). */
  async deleteDiaryItems(date: string, items: { kind: "meal_recipe" | "meal_ingredient"; entry_id: string }[]): Promise<void> {
    const ids = new Set(items.map((i) => i.entry_id));
    const contents = (m: Json): Json[] => [...(m.recipes ?? []), ...(m.ingredients ?? [])];
    const touched = new Set(
      ((await this.getDay(date)).meals as Json[]).filter((m) => contents(m).some((i) => ids.has(i.guid))).map((m) => m.guid),
    );
    for (const { kind, entry_id } of items) await this.authed("DELETE", `${kind}/${entry_id}`);
    for (const meal of (await this.getDay(date)).meals as Json[]) {
      if (touched.has(meal.guid) && !contents(meal).length) await this.authed("DELETE", `meal/${meal.guid}`);
    }
  }

  async getCart(): Promise<{ ingredients: Json[]; recipes: Json[] }> {
    await this.requirePremium();
    try {
      const cart = await this.authed("GET", `cart/${await this.userGuid()}`);
      return { ingredients: cart.ingredients ?? [], recipes: cart.recipes ?? [] };
    } catch (error) {
      if (error instanceof NagramError && error.status === 404) return { ingredients: [], recipes: [] };
      throw error;
    }
  }

  async addRecipeToCart(recipeId: string, portions?: number): Promise<void> {
    await this.requirePremium();
    const added = await this.authed("POST", "cart_recipe", { body: { recipe: recipeId } });
    if (portions !== undefined && Number(added.portion_size) !== portions) {
      await this.authed("PATCH", `cart_recipe/${added.guid}`, { body: { portion_size: portions } });
    }
  }

  /** Adds to the amount already on the list, like the website does. */
  async addFoodToCart(foodId: string, amount: number): Promise<void> {
    const existing = (await this.getCart()).ingredients.find((i) => i.ingredient === foodId);
    if (existing) {
      const total = Math.round((Number(existing.amount) + amount) * 100) / 100;
      await this.authed("PATCH", `cart_ingredient/${existing.guid}`, { body: { amount: total } });
    } else {
      await this.authed("POST", "cart_ingredient", { body: { ingredient: foodId, amount } });
    }
  }

  async deleteCartItem(kind: "cart_recipe" | "cart_ingredient", id: string): Promise<void> {
    await this.authed("DELETE", `${kind}/${id}`);
  }
}
