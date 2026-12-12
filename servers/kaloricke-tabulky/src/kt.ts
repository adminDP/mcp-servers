// Client for kaloricketabulky.cz's unofficial web API.
//
// There is no public API. These are the JSON endpoints the website itself calls
// (append `format=json`, get back `{code, message, data}` where code 0 = success).
// Endpoint notes come from community reverse-engineering, see docs/kt-api.md.

import { md5 } from "js-md5";

const BASE = "https://www.kaloricketabulky.cz";
// Session cookies expire server-side after some idle time; we refresh on demand
// anyway, the TTL just keeps stale cookies from piling up.
const SESSION_TTL_SECONDS = 60 * 60 * 12;
// The long-lived "remember me" cookie makes KT silently rebuild a half-configured
// session (energy unit falls back to kJ), so we never send it.
const REMEMBER_ME_COOKIE = "kaloricketabulky_token";
const AJAX_HEADERS = {
  Accept: "application/json, text/plain, */*",
  "X-Requested-With": "XMLHttpRequest",
};

export const MEALS = {
  breakfast: "1",
  morning_snack: "2",
  lunch: "3",
  afternoon_snack: "4",
  dinner: "5",
  second_dinner: "6",
} as const;
export type MealKey = keyof typeof MEALS;
export const MEAL_NAMES: Record<string, string> = {
  "1": "Snídaně",
  "2": "Dopolední svačina",
  "3": "Oběd",
  "4": "Odpolední svačina",
  "5": "Večeře",
  "6": "Druhá večeře",
};

export interface SearchHit {
  clazz: string;
  id: string;
  title: string;
  unit: string;
  value: string;
  energyUnit?: string;
  brandName?: string | null;
  isLiquid?: boolean;
}

export interface UnitOption {
  id: string;
  title: string;
  multiplier: number;
}

export interface AddForm {
  guid: string;
  title: string;
  date: string;
  time: string | null;
  diaryTimeGuid: string;
  multiplier: number;
  unitGuid: string;
  unitOptions: UnitOption[];
  [key: string]: unknown;
}

export interface DiaryItem {
  id: string;
  guidType: string | null;
  guidUserMeal: string | null;
  title: string;
  unit: string | null;
  energy: string | null;
  energyUnit?: string;
  protein: number | null;
  carbohydrate: number | null;
  fat: number | null;
  time: string | null;
  [key: string]: unknown;
}

export interface Diary {
  times: { id: string; title: string; energyTotal?: string; foodstuff: DiaryItem[] }[];
  [key: string]: unknown;
}

export interface SavedMeal {
  guid: string;
  title: string;
  energy?: string | number | null;
  energyUnit?: string;
  [key: string]: unknown;
}

export class KtError extends Error {}
class AuthExpired extends Error {}

export class KtClient {
  private cookie: string | null = null;

  constructor(
    private readonly email: string,
    private readonly password: string,
    private readonly kv: KVNamespace,
    // One cached KT session per user, so a multi-user mode can reuse this client as is.
    private readonly sessionKey = "kt:session:v1:owner",
  ) {}

  // ---- Food database -------------------------------------------------------

  async searchFoods(query: string): Promise<SearchHit[]> {
    // Public endpoint, works without a session.
    const res = await fetch(
      `${BASE}/autocomplete/foodstuff?query=${encodeURIComponent(query)}&format=json`,
      { headers: AJAX_HEADERS },
    );
    if (!res.ok) throw new KtError(`Food search failed with HTTP ${res.status}`);
    const body = (await res.json()) as unknown;
    if (Array.isArray(body)) return body as SearchHit[];
    const data = (body as { data?: unknown }).data;
    return Array.isArray(data) ? (data as SearchHit[]) : [];
  }

  /** The "add to diary" form for a food: its title, nutrients and unit options. */
  getAddForm(foodId: string, date: string): Promise<AddForm> {
    return this.get(`/user/foodstuff/add/form/${encodeURIComponent(foodId)}/${date}/get`);
  }

  // ---- Diary ---------------------------------------------------------------

  getDiary(date: string): Promise<Diary> {
    return this.get(`/user/diary/${date}/get`);
  }

  getDaySummary(date: string): Promise<unknown> {
    return this.get(`/user/diary/summary/${date}/get`);
  }

  getEnergyRange(from: string, to: string): Promise<{ values: { from: number | null; value: number }[] }> {
    return this.get(`/statistic/energy/${from}/${to}/get`);
  }

  async addFood(input: {
    foodId: string;
    date: string;
    mealId: string;
    amount: number;
    unitId?: string;
  }): Promise<{ title: string; unit: UnitOption }> {
    const form = await this.getAddForm(input.foodId, input.date);
    // Without an explicit unit, use grams/ml (the option with multiplier 1),
    // because the form's own default is often a portion like "porce (150 g)".
    const unitId =
      input.unitId ?? form.unitOptions.find((u) => u.multiplier === 1)?.id ?? form.unitGuid;
    const unit = form.unitOptions.find((u) => u.id === unitId);
    if (!unit) {
      throw new KtError(
        `Unit ${unitId} is not valid for "${form.title}". Options: ` +
          form.unitOptions.map((u) => `${u.title} = ${u.id}`).join(", "),
      );
    }
    // Post the whole form back like the website does; the form's `date` is
    // always today, so it must be overridden.
    await this.post("/user/foodstuff/add", {
      ...form,
      date: input.date,
      diaryTimeGuid: input.mealId,
      multiplier: input.amount,
      unitGuid: unitId,
    });
    return { title: form.title, unit };
  }

  async updateAmount(entryId: string, amount: number, unitId?: string): Promise<void> {
    const form = await this.get<{ diaryGuid: string; multiplier: number; unitGuid: string; unitOptions: UnitOption[] }>(
      `/user/diary/foodstuff/unit/form/${encodeURIComponent(entryId)}`,
    );
    const unit = unitId ?? form.unitGuid;
    if (!form.unitOptions.some((u) => u.id === unit)) {
      throw new KtError(
        `Unit ${unit} is not valid for this entry. Options: ` +
          form.unitOptions.map((u) => `${u.title} = ${u.id}`).join(", "),
      );
    }
    await this.post("/user/diary/foodstuff/unit/edit", { ...form, multiplier: amount, unitGuid: unit });
  }

  async deleteEntries(entryIds: string[]): Promise<void> {
    await this.get(`/user/diary/foodstuff/delete/${entryIds.map(encodeURIComponent).join(",")}`);
  }

  // ---- Saved meals ("Moje jídla") -----------------------------------------

  async listSavedMeals(query = ""): Promise<SavedMeal[]> {
    const data = await this.get<unknown>(
      `/user/settings/meal/list?limit=100&query=${encodeURIComponent(query)}`,
    );
    if (Array.isArray(data)) return data as SavedMeal[];
    const list = (data as { list?: unknown; items?: unknown } | null)?.list ?? (data as { items?: unknown } | null)?.items;
    return Array.isArray(list) ? (list as SavedMeal[]) : [];
  }

  /** Logs a whole saved meal into the diary as one entry. */
  async addSavedMeal(mealGuid: string, date: string, mealId: string): Promise<string> {
    const form = await this.get<Record<string, unknown>>(`/user/meal/add/form/${encodeURIComponent(mealGuid)}`);
    const payload = { ...form, date, diaryTimeGuid: mealId };
    // Community sources disagree on the endpoint name, so try both.
    try {
      await this.post("/user/meal/add", payload);
    } catch (e) {
      if (e instanceof AuthExpired) throw e;
      await this.post("/user/recipe/add", payload);
    }
    return String(form.title ?? mealGuid);
  }

  // ---- Plumbing ------------------------------------------------------------

  private get<T>(path: string): Promise<T> {
    return this.call(path, { method: "GET" });
  }

  private post<T>(path: string, body: unknown): Promise<T> {
    return this.call(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  private async call<T>(path: string, init: RequestInit): Promise<T> {
    try {
      return await this.request<T>(path, init, await this.session());
    } catch (e) {
      if (!(e instanceof AuthExpired)) throw e;
      return this.request<T>(path, init, await this.login());
    }
  }

  private async request<T>(path: string, init: RequestInit, cookie: string): Promise<T> {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`${BASE}${path}${sep}format=json`, {
      ...init,
      headers: { ...AJAX_HEADERS, ...(init.headers as Record<string, string>), Cookie: cookie },
      redirect: "manual",
    });
    // Logged-out calls redirect to /login instead of answering 401.
    if (res.status >= 300 && res.status < 400) throw new AuthExpired();
    if (res.status === 401 || res.status === 403) throw new AuthExpired();

    const text = await res.text();
    let body: { code?: number; message?: string; data?: T };
    try {
      body = JSON.parse(text);
    } catch {
      throw new KtError(`KT ${path} answered HTTP ${res.status} with non-JSON: ${text.slice(0, 200)}`);
    }
    // Most endpoints wrap data in {code: 0, data}; a few list endpoints answer {count, data} with no code.
    if (body.code !== 0 && !(body.code === undefined && "data" in body)) {
      throw new KtError(`KT ${path} failed: ${body.message ?? JSON.stringify(body).slice(0, 300)}`);
    }
    return body.data as T;
  }

  private async session(): Promise<string> {
    this.cookie ??= await this.kv.get(this.sessionKey);
    return this.cookie ?? this.login();
  }

  private async login(): Promise<string> {
    const res = await fetch(`${BASE}/login/create?format=json`, {
      method: "POST",
      headers: { ...AJAX_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({ email: this.email, password: md5(this.password) }),
    });
    const body = (await res.json().catch(() => ({}))) as { code?: number; message?: string };
    if (body.code !== 0) {
      throw new KtError(`Login to Kalorické tabulky failed: ${body.message ?? `HTTP ${res.status}`}`);
    }
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .filter((c) => !c.startsWith(`${REMEMBER_ME_COOKIE}=`))
      .join("; ");
    if (!cookie) throw new KtError("Login to Kalorické tabulky returned no session cookie");
    this.cookie = cookie;
    await this.kv.put(this.sessionKey, cookie, { expirationTtl: SESSION_TTL_SECONDS });
    return cookie;
  }
}

// ---- Date helpers -----------------------------------------------------------

export function pragueToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague" }).format(new Date());
}

/** YYYY-MM-DD → dd.mm.yyyy (what KT wants). */
export function ktDate(iso?: string): string {
  const [y, m, d] = (iso ?? pragueToday()).split("-");
  return `${d}.${m}.${y}`;
}

export function shiftIso(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function isoFromMs(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague" }).format(new Date(ms));
}
