// Minimal MyFitnessPal client for Cloudflare Workers.
//
// MyFitnessPal has no public API. This uses the same requests as its own website:
//   - www.myfitnesspal.com, authenticated with the NextAuth session cookie
//     (`__Secure-next-auth.session-token`), for the access token, food search,
//     meal names and water;
//   - api.myfitnesspal.com/v2, authenticated with a Bearer token that the
//     website hands out at /user/auth_token, for the diary, foods and goals.
//
// Password login is not possible from a server (MFP's login form has bot
// protection), so you paste the session cookie once on this Worker's /session
// page. The Worker keeps it alive: MFP re-issues the cookie (valid 30 days from
// last use) and the Worker stores the new one in KV.

export const WWW = "https://www.myfitnesspal.com";
export const API = "https://api.myfitnesspal.com";
export const SESSION_COOKIE = "__Secure-next-auth.session-token";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const BROWSER_HEADERS = { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" };

const KV_COOKIES = "mfp:cookies";
const KV_TOKEN = "mfp:token";
const KV_RENEWED = "mfp:renewed";
const KV_MEALS = "mfp:meals";
// Cookies tied to one TLS connection or one page view; never worth keeping.
const TRANSIENT_COOKIES = new Set(["__cf_bm", "_cfuvid"]);

export class MfpError extends Error {}
export class SessionExpired extends MfpError {
  constructor(setupUrl?: string, detail?: string) {
    super(
      "MyFitnessPal session is missing or expired. Sign in to myfitnesspal.com in a browser, copy the " +
        `${SESSION_COOKIE} cookie and paste it on ${setupUrl ?? "this server's /session page"}.` +
        (detail ? ` (Details: ${detail})` : ""),
    );
  }
}

type Cookies = Record<string, string>;
interface Token {
  access_token: string;
  user_id: string;
  exp: number;
}

export interface Serving {
  value: number;
  unit: string;
  nutrition_multiplier: number;
  index?: number;
}
export interface Nutrition {
  energy?: { value: number; unit: string };
  protein?: number;
  carbohydrates?: number;
  fat?: number;
  fiber?: number;
  sugar?: number;
  sodium?: number;
  [k: string]: unknown;
}
export interface Food {
  id: string;
  version: string;
  description: string;
  brand_name?: string;
  verified?: boolean;
  serving_sizes: Serving[];
  nutritional_contents: Nutrition;
}
export interface DiaryEntry {
  id: string;
  type: string;
  date: string;
  meal_name: string;
  servings: number;
  deleted?: boolean;
  food?: { id: string; description?: string; brand_name?: string; version?: string };
  serving_size?: Serving;
  nutritional_contents?: Nutrition;
}
export interface SearchHit {
  food_id: string | null;
  name: string;
  info: string;
  verified: boolean;
}

/** Parse what the user pasted: a bare cookie value, `name=value`, or a whole Cookie header. */
export function parseCookieInput(text: string): Cookies {
  let t = text.trim();
  if (/^cookie:/i.test(t)) t = t.slice(7).trim();
  // A bare value (what DevTools shows in the Value column) has no "=" in it.
  if (!t.includes("=")) return { [SESSION_COOKIE]: t };
  const out: Cookies = {};
  for (const part of t.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export class MfpClient {
  private cookies: Cookies | null = null;
  private cookiesChanged = false;
  private token: Token | null = null;
  /** Outgoing requests made so far (Workers allow 50 per request on the free plan). */
  requests = 0;

  constructor(
    private readonly kv: KVNamespace,
    private readonly fallbackCookie?: string,
    private readonly setupUrl?: string,
  ) {}

  // ---- Session ---------------------------------------------------------------

  /** Replace the stored session with a freshly pasted cookie and check it works. */
  async setSession(input: string): Promise<{ user_id: string; username?: string }> {
    const cookies = parseCookieInput(input);
    if (!cookies[SESSION_COOKIE] && !Object.keys(cookies).some((k) => k.startsWith(`${SESSION_COOKIE}.`))) {
      throw new MfpError(`That doesn't contain the ${SESSION_COOKIE} cookie.`);
    }
    this.cookies = cookies;
    this.token = null;
    const token = await this.fetchToken();
    await this.kv.put(KV_COOKIES, JSON.stringify(this.cookies));
    await this.kv.put(KV_TOKEN, JSON.stringify(token), { expirationTtl: ttl(token) });
    await this.kv.delete(KV_MEALS);
    const profile = await this.api<{ item?: { username?: string } }>(`/v2/users/${token.user_id}?fields[]=account`).catch(
      () => ({}) as { item?: { username?: string } },
    );
    return { user_id: token.user_id, username: profile.item?.username };
  }

  private async loadCookies(): Promise<Cookies> {
    if (this.cookies) return this.cookies;
    const stored = await this.kv.get(KV_COOKIES);
    if (stored) this.cookies = JSON.parse(stored) as Cookies;
    else if (this.fallbackCookie) this.cookies = parseCookieInput(this.fallbackCookie);
    if (!this.cookies) throw new SessionExpired(this.setupUrl);
    return this.cookies;
  }

  private cookieHeader(c: Cookies): string {
    return Object.entries(c)
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  /** Merge Set-Cookie from a www response (MFP rotates the session cookie). */
  private absorb(res: Response) {
    if (!this.cookies) return;
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(";");
      const i = pair.indexOf("=");
      if (i <= 0) continue;
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (TRANSIENT_COOKIES.has(name)) continue;
      const gone =
        value === "" ||
        attrs.some((a) => /^\s*max-age\s*=\s*0\s*$/i.test(a)) ||
        attrs.some((a) => /^\s*expires\s*=/i.test(a) && Date.parse(a.split("=")[1]) < Date.now());
      if (gone) {
        if (name in this.cookies) {
          delete this.cookies[name];
          this.cookiesChanged = true;
        }
      } else if (this.cookies[name] !== value) {
        this.cookies[name] = value;
        this.cookiesChanged = true;
      }
    }
  }

  /** Save a rotated cookie. Call at the end of a request. */
  async persist(): Promise<void> {
    if (this.cookiesChanged && this.cookies && hasSession(this.cookies)) {
      await this.kv.put(KV_COOKIES, JSON.stringify(this.cookies));
      this.cookiesChanged = false;
    }
  }

  /** Steps of the last www request, for error messages: "302 /a -> 200 /b". No cookie values. */
  private trace: string[] = [];

  /**
   * GET/POST on www.myfitnesspal.com with the session cookie. Follows same-site redirects
   * (re-sending the possibly rotated cookie); a redirect to the login page becomes SessionExpired.
   */
  async www(path: string, init: RequestInit = {}): Promise<Response> {
    const cookies = await this.loadCookies();
    this.trace = [];
    let url = `${WWW}${path}`;
    let req: RequestInit = init;
    for (let hop = 0; ; hop++) {
      this.requests++;
      const res = await fetch(url, {
        ...req,
        redirect: "manual",
        headers: { ...BROWSER_HEADERS, ...(req.headers as Record<string, string>), Cookie: this.cookieHeader(cookies) },
      });
      this.absorb(res);
      const loc = res.headers.get("Location") ?? "";
      this.trace.push(`${res.status} ${new URL(url).pathname}${loc ? ` -> ${new URL(loc, url).pathname}` : ""}`);
      if (res.status >= 300 && res.status < 400 && loc) {
        const next = new URL(loc, url);
        if (/\/(account\/)?login|\/signin/i.test(next.pathname)) throw new SessionExpired(this.setupUrl, this.traceText());
        if (!next.hostname.endsWith("myfitnesspal.com") || hop >= 5) return res;
        url = next.toString();
        req = { headers: init.headers }; // a redirect turns into a plain GET
        continue;
      }
      if (res.status === 401) throw new SessionExpired(this.setupUrl, this.traceText());
      if (res.status === 403) {
        const mitigated = res.headers.get("cf-mitigated");
        throw new MfpError(
          mitigated
            ? `MyFitnessPal's bot protection (Cloudflare, ${mitigated}) blocked the request from this server.`
            : `MyFitnessPal refused ${path} (${this.traceText()}).`,
        );
      }
      return res;
    }
  }

  private traceText() {
    return this.trace.join(", ");
  }

  private async fetchToken(): Promise<Token> {
    const res = await this.www("/user/auth_token?refresh=true", { headers: { Accept: "application/json" } });
    const type = res.headers.get("Content-Type") ?? "";
    const text = await res.text();
    const why = () => `${this.traceText()}, ${type || "no content type"}, answer starts "${text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120)}"`;
    let body: { access_token?: string; user_id?: string | number; expires_in?: number } = {};
    try {
      body = JSON.parse(text);
    } catch {
      throw new SessionExpired(this.setupUrl, why());
    }
    if (!body.access_token || !body.user_id) throw new SessionExpired(this.setupUrl, why());
    return {
      access_token: body.access_token,
      user_id: String(body.user_id),
      exp: Date.now() + Math.max(300, (body.expires_in ?? 3600) - 120) * 1000,
    };
  }

  private async getToken(force = false): Promise<Token> {
    if (!force && this.token && this.token.exp > Date.now()) return this.token;
    if (!force) {
      const cached = await this.kv.get(KV_TOKEN);
      if (cached) {
        const t = JSON.parse(cached) as Token;
        if (t.exp > Date.now()) return (this.token = t);
      }
    }
    this.token = await this.fetchToken();
    await this.kv.put(KV_TOKEN, JSON.stringify(this.token), { expirationTtl: ttl(this.token) });
    await this.renewSessionDaily();
    return this.token;
  }

  /** Reading the NextAuth session re-issues the cookie for another 30 days. Once a day is plenty. */
  private async renewSessionDaily() {
    if (await this.kv.get(KV_RENEWED)) return;
    try {
      const res = await this.www("/api/auth/session", { headers: { Accept: "application/json" } });
      await res.text();
      await this.kv.put(KV_RENEWED, "1", { expirationTtl: 60 * 60 * 20 });
    } catch {
      // Not fatal: the session still works until it expires.
    }
  }

  async userId(): Promise<string> {
    return (await this.getToken()).user_id;
  }

  // ---- v2 JSON API -------------------------------------------------------------

  async api<T>(path: string, init: RequestInit = {}, retried = false): Promise<T> {
    const token = await this.getToken(retried);
    this.requests++;
    const res = await fetch(`${API}${path}`, {
      ...init,
      headers: {
        ...BROWSER_HEADERS,
        Accept: "application/json",
        Authorization: `Bearer ${token.access_token}`,
        "mfp-client-id": "mfp-main-js",
        "mfp-user-id": token.user_id,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers as Record<string, string>),
      },
    });
    if (res.status === 401 && !retried) return this.api<T>(path, init, true);
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    if (!res.ok) {
      let detail = text.slice(0, 300);
      try {
        const b = JSON.parse(text) as { error_description?: string; error?: string; error_details?: { item_error?: string } };
        detail = b.error_details?.item_error ?? b.error_description ?? b.error ?? detail;
      } catch {}
      throw new MfpError(`MyFitnessPal ${path.split("?")[0]} answered HTTP ${res.status}: ${detail}`);
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async diary(date: string): Promise<DiaryEntry[]> {
    const body = await this.api<{ items?: DiaryEntry[] }>(`/v2/diary?entry_date=${date}&types=food_entry`);
    return (body.items ?? []).filter((e) => e.type === "food_entry" && !e.deleted);
  }

  async food(id: string): Promise<Food> {
    const body = await this.api<{ items?: Food[] }>(`/v2/foods?ids=${encodeURIComponent(id)}`);
    const food = body.items?.[0];
    if (!food) throw new MfpError(`No MyFitnessPal food with id ${id}.`);
    return food;
  }

  async goals(date: string): Promise<Nutrition | undefined> {
    const body = await this.api<{ items?: { daily_goals?: (Nutrition & { day_of_week?: string })[]; default_goal?: Nutrition }[] }>(
      `/v2/nutrient-goals?date=${date}`,
    ).catch(() => ({ items: [] }));
    const item = body.items?.[0];
    if (!item) return undefined;
    const weekday = new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" }).toLowerCase();
    return item.daily_goals?.find((g) => g.day_of_week?.toLowerCase() === weekday) ?? item.default_goal;
  }

  async addEntry(input: { food: Food; serving: Serving; servings: number; meal: string; date: string }): Promise<string | undefined> {
    const entry = {
      type: "food_entry",
      date: input.date,
      meal_name: input.meal,
      servings: input.servings,
      food: { id: String(input.food.id), version: String(input.food.version) },
      serving_size: {
        value: input.serving.value,
        unit: input.serving.unit,
        nutrition_multiplier: input.serving.nutrition_multiplier,
      },
    };
    const body = await this.api<{ items?: { id?: string }[] }>("/v2/diary", {
      method: "POST",
      body: JSON.stringify({ items: [entry] }),
    });
    return body?.items?.[0]?.id;
  }

  /** Log several entries in one request. Returns the new entry ids in order. */
  async addEntries(
    entries: { food: { id: string; version: string }; serving: Serving; servings: number; meal: string; date: string }[],
  ): Promise<(string | undefined)[]> {
    if (!entries.length) return [];
    const items = entries.map((e) => ({
      type: "food_entry",
      date: e.date,
      meal_name: e.meal,
      servings: e.servings,
      food: { id: String(e.food.id), version: String(e.food.version) },
      serving_size: { value: e.serving.value, unit: e.serving.unit, nutrition_multiplier: e.serving.nutrition_multiplier },
    }));
    const body = await this.api<{ items?: { id?: string }[] }>("/v2/diary", { method: "POST", body: JSON.stringify({ items }) });
    return items.map((_, i) => body?.items?.[i]?.id);
  }

  /**
   * Create a private custom food. `nutrition` is per one `serving` (energy in kcal).
   * Same request the MFP apps use; verified 2026-12-12.
   */
  async createFood(input: {
    description: string;
    brand: string;
    serving: { value: number; unit: string };
    nutrition: { kcal: number; protein: number; carbohydrates: number; fat: number; fiber?: number; sugar?: number };
  }): Promise<Food> {
    const n = input.nutrition;
    const item = {
      description: input.description,
      brand_name: input.brand,
      public: false,
      serving_sizes: [{ value: input.serving.value, unit: input.serving.unit, nutrition_multiplier: 1 }],
      nutritional_contents: {
        energy: { unit: "calories", value: round(n.kcal, 3) },
        protein: round(n.protein, 3),
        carbohydrates: round(n.carbohydrates, 3),
        fat: round(n.fat, 3),
        ...(n.fiber != null ? { fiber: round(n.fiber, 3) } : {}),
        ...(n.sugar != null ? { sugar: round(n.sugar, 3) } : {}),
      },
    };
    const body = await this.api<{ items?: Food[] }>("/v2/foods", { method: "POST", body: JSON.stringify({ item }) });
    const food = body?.items?.[0];
    if (!food?.id) throw new MfpError(`Creating the food "${input.description}" returned no id.`);
    return food;
  }

  async deleteEntry(id: string): Promise<void> {
    await this.api(`/v2/diary/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  // ---- Website pages -------------------------------------------------------------

  /** The account's meal names in diary order, spelled as the account has them. Cached for a day. */
  async mealNames(date: string): Promise<string[]> {
    const cached = await this.kv.get(KV_MEALS);
    if (cached) return JSON.parse(cached) as string[];
    const { meals } = await this.diaryPage(date);
    if (meals.length) await this.kv.put(KV_MEALS, JSON.stringify(meals), { expirationTtl: 60 * 60 * 24 });
    return meals;
  }

  private async diaryPage(date: string): Promise<{ meals: string[]; csrf?: string }> {
    const res = await this.www(`/food/diary?date=${date}`, { headers: { Accept: "text/html" } });
    const meals: string[] = [];
    let csrf: string | undefined;
    let current: string | null = null;
    await new HTMLRewriter()
      .on('meta[name="csrf-token"]', {
        element(el) {
          csrf = el.getAttribute("content") ?? undefined;
        },
      })
      .on("tr.meal_header > td:first-child", {
        element(el) {
          current = "";
          el.onEndTag(() => {
            const name = (current ?? "").replace(/\s+/g, " ").trim();
            if (name) meals.push(decodeEntities(name));
            current = null;
          });
        },
        text(t) {
          if (current !== null) current += t.text;
        },
      })
      .transform(res)
      .text();
    if (!meals.length && !csrf) throw new SessionExpired(this.setupUrl);
    return { meals, csrf };
  }

  /** MFP's website food search. `food_id` is the id the v2 API and add_food use. */
  async search(query: string): Promise<SearchHit[]> {
    const res = await this.www(`/food/search?search=${encodeURIComponent(query)}&page=1`, { headers: { Accept: "text/html" } });
    const hits: SearchHit[] = [];
    let cur: SearchHit | null = null;
    let field: "name" | "info" | null = null;
    let sawResultsBlock = false;
    await new HTMLRewriter()
      .on("#sort-block", {
        element() {
          sawResultsBlock = true;
        },
      })
      .on("li.matched-food", {
        element(el) {
          cur = { food_id: null, name: "", info: "", verified: false };
          hits.push(cur);
        },
      })
      .on("li.matched-food div.search-title-container a", {
        element(el) {
          if (!cur) return;
          cur.food_id = el.getAttribute("data-external-id");
          field = "name";
          el.onEndTag(() => {
            field = null;
          });
        },
        text(t) {
          if (cur && field === "name") cur.name += t.text;
        },
      })
      .on("li.matched-food p.search-nutritional-info", {
        element(el) {
          field = "info";
          el.onEndTag(() => {
            field = null;
          });
        },
        text(t) {
          if (cur && field === "info") cur.info += t.text;
        },
      })
      .on("li.matched-food div.verified", {
        element() {
          if (cur) cur.verified = true;
        },
      })
      .transform(res)
      .text();
    if (!hits.length && !sawResultsBlock) {
      throw new MfpError("MyFitnessPal did not return a search results page; the session may have expired.");
    }
    return hits
      .filter((h) => h.food_id)
      .map((h) => ({ ...h, name: decodeEntities(h.name.replace(/\s+/g, " ").trim()), info: decodeEntities(h.info.replace(/\s+/g, " ").trim()) }));
  }

  /** The user's own custom foods. */
  async myFoods(search = ""): Promise<{ id: string; description: string; brand_name?: string }[]> {
    const res = await this.www(`/api/services/users/foods/mine?search=${encodeURIComponent(search)}`, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw new MfpError(`Could not list your own foods (HTTP ${res.status}).`);
    const body = (await res.json()) as unknown;
    const list = (Array.isArray(body) ? body : ((body as { items?: unknown[] }).items ?? [])) as {
      id: string;
      description: string;
      brand_name?: string;
    }[];
    return list;
  }

  /** Set the day's water total (ml). */
  async setWater(date: string, milliliters: number): Promise<number | undefined> {
    const { csrf } = await this.diaryPage(date);
    if (!csrf) throw new MfpError("Could not read the diary page's CSRF token.");
    const res = await this.www("/food/water", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-CSRF-Token": csrf,
        "X-Requested-With": "XMLHttpRequest",
        Accept: "application/json",
        Origin: WWW,
        Referer: `${WWW}/food/diary?date=${date}`,
      },
      body: new URLSearchParams({ milliliters: String(milliliters), date }),
    });
    if (!res.ok) throw new MfpError(`Setting water failed (HTTP ${res.status}).`);
    const body = (await res.json().catch(() => ({}))) as { item?: { milliliters?: number } };
    return body.item?.milliliters;
  }
}

function hasSession(c: Cookies) {
  return Object.keys(c).some((k) => k === SESSION_COOKIE || k.startsWith(`${SESSION_COOKIE}.`));
}

function round(n: number, digits: number) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function ttl(t: Token) {
  return Math.max(60, Math.floor((t.exp - Date.now()) / 1000));
}

function decodeEntities(s: string) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

// ---- Date helpers -----------------------------------------------------------

export function pragueToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague" }).format(new Date());
}

export function shiftIso(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
