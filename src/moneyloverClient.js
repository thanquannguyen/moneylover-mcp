import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE_URL = "https://web.moneylover.me/api";
const LOGIN_URL = `${BASE_URL}/user/login-url`;
const TOKEN_URL = "https://oauth.moneylover.me/token";

class MoneyloverApiError extends Error {
  constructor(message, { code, detail } = {}) {
    super(message);
    this.name = "MoneyloverApiError";
    this.code = code ?? null;
    if (detail) this.detail = detail;
  }
}

const ensureString = (value, name) => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name} is required`);
  }
  return value.trim();
};

const ensureDateString = (date) => {
  if (!date) throw new Error("date is required");
  if (date instanceof Date) {
    if (Number.isNaN(date.getTime())) throw new Error("date is invalid");
    return date.toISOString().slice(0, 10);
  }
  if (typeof date === "string") {
    const trimmed = date.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      throw new Error("date must be in YYYY-MM-DD format");
    }
    return trimmed;
  }
  throw new Error("date must be a Date or YYYY-MM-DD string");
};

const readJson = async (response) => {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch (error) {
    throw new Error(`Failed to parse JSON response: ${error.message}`);
  }
};

const parseApiPayload = (payload) => {
  const errorCode = payload?.error ?? payload?.e ?? 0;
  if (errorCode && errorCode !== 0) {
    const message = payload?.msg || payload?.message || "Money Lover API error";
    throw new MoneyloverApiError(message, { code: errorCode, detail: payload });
  }
  return payload?.data ?? null;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Attach the category-fallback report to a created (or found)
// transaction so callers can see that a generic category was
// substituted. Returns the data unchanged when there was no fallback.
const withFallback = (data, fallback) => {
  if (!fallback) return data;
  if (data && typeof data === "object") return { ...data, categoryFallback: fallback };
  return { categoryFallback: fallback };
};

// Transient failures worth one more attempt: gateway timeouts and
// Cloudflare 524s. The write may still have landed on the server even
// when the response is lost, so a retry must always check first whether
// the transaction already exists (see addTransaction).
const TRANSIENT_HTTP_CODES = new Set([502, 503, 504, 524]);
const REQUEST_TIMEOUT_MS = 60000;
const ADD_MAX_ATTEMPTS = 3;
const ADD_RETRY_DELAYS_MS = [5000, 15000];

const summarizeErrorBody = (text) => {
  if (!text) return "";
  // Cloudflare / gateway error pages are full HTML documents; keep only
  // the title (e.g. "moneylover.me | 524: A timeout occurred") so the
  // thrown error stays one readable line instead of a dumped page.
  const title = text.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim();
  if (title) return title;
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 300 ? `${flat.slice(0, 300)}…` : flat;
};

function loadCategoryMap() {
  try {
    const dir = dirname(fileURLToPath(import.meta.url));
    const p = join(dir, "..", "data", "category-map.json");
    if (!existsSync(p)) return {};
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

const STATIC_MAP = loadCategoryMap();
// Reverse lookup is built dynamically per account (see resolveCategoryId):
// a transaction's category object carries the global _id plus the list of
// wallet-specific ids in its `categories` array. That mapping is per-user
// and is never shipped in this repo.

export class MoneyloverClient {
  constructor(token, options = {}) {
    this.token = ensureString(token, "token");
    this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : REQUEST_TIMEOUT_MS;
    this.retryDelaysMs = Array.isArray(options.retryDelaysMs)
      ? options.retryDelaysMs
      : ADD_RETRY_DELAYS_MS;
  }

  static async getToken(email, password) {
    const loginResponse = await fetch(LOGIN_URL, { method: "POST" });
    if (!loginResponse.ok) {
      throw new Error(`Failed to initiate login: HTTP ${loginResponse.status}`);
    }
    const loginPayload = await readJson(loginResponse);
    const requestToken = loginPayload?.data?.request_token;
    const loginUrl = loginPayload?.data?.login_url;
    if (!requestToken || !loginUrl) {
      throw new Error("Login response missing request_token or login_url");
    }
    let clientParam = "";
    try {
      clientParam = new URL(loginUrl).searchParams.get("client") ?? "";
    } catch {
      throw new Error("Unable to parse login URL");
    }
    if (!clientParam) throw new Error("Login URL missing client parameter");
    const form = new URLSearchParams();
    form.set("email", ensureString(email, "email"));
    form.set("password", ensureString(password, "password"));
    const tokenResponse = await fetch(TOKEN_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${requestToken}`,
        Client: clientParam,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    if (!tokenResponse.ok) {
      throw new Error(`Failed to retrieve access token: HTTP ${tokenResponse.status}`);
    }
    const tokenPayload = await readJson(tokenResponse);
    const accessToken = tokenPayload?.access_token;
    if (!accessToken) throw new Error("Access token not present in response");
    return accessToken;
  }

  async getUserInfo() {
    return this.#post("/user/info");
  }

  async getWallets() {
    return this.#post("/wallet/list");
  }

  async getCategories(walletId) {
    const form = new URLSearchParams();
    form.set("walletId", ensureString(walletId, "walletId"));
    return this.#post("/category/list", {
      body: form.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
  }

  async getTransactions(walletId, startDate, endDate) {
    const payload = {
      walletId: ensureString(walletId, "walletId"),
      startDate: ensureString(startDate, "startDate"),
      endDate: ensureString(endDate, "endDate"),
    };
    return this.#post("/transaction/list", {
      body: JSON.stringify(payload),
      headers: { "Content-Type": "application/json" },
    });
  }

  // Resolve a category identifier to the global form required by
  // /transaction/add. Wallet-specific identifiers returned by
  // /category/list are translated via the caller's transaction history,
  // where each category object carries its global identifier.
  //
  // A category that exists in the wallet but has never been used there
  // (e.g. "Hoá đơn điện thoại", metadata phone0, first used 2026-12-11)
  // has no history entry, and its metadata may not be in the static
  // table either. The old code then sent the wallet-specific id as-is,
  // which makes /transaction/add hang behind Cloudflare until it 524s.
  // The resolver now never does that: an unmapped category falls back
  // to the wallet's generic category of the same type ("Các chi phí
  // khác" / "Thu nhập khác"), and an id that is not in the wallet at
  // all is rejected with a clear error instead of being sent.
  async resolveCategoryId(walletId, categoryId) {
    return (await this.#resolveCategory(walletId, categoryId)).id;
  }

  // Same as resolveCategoryId, but also reports when the requested
  // category could not be used as-is and a generic one was substituted.
  // `fallback` is null when the requested category resolved directly.
  async #resolveCategory(walletId, categoryId) {
    const input = ensureString(categoryId, "categoryId");
    // Already a global id (values in the static table) — use as-is.
    for (const entry of Object.values(STATIC_MAP)) {
      if (entry.global_id === input) return { id: input, fallback: null };
    }
    // Wallet-specific id -> look it up in the TARGET wallet's own
    // transaction history first: a transaction's category object has the
    // global _id + the wallet-specific ids in `categories`. This is the
    // only authoritative source per wallet — the same metadata key can
    // have a different global id in another wallet (e.g. clothing0 is
    // 29812328… in "Bank của anh" but 4D1E4C51… in "Bank của em"), so a
    // shared static table must never override the wallet's own history.
    const history = await this.#walletTransactions(walletId).catch(() => []);
    const fromHistory = (id) => {
      for (const t of history) {
        const cat = t.category || {};
        if (cat._id && Array.isArray(cat.categories) && cat.categories.includes(id)) {
          return cat._id;
        }
      }
      return null;
    };
    const historyId = fromHistory(input);
    if (historyId) return { id: historyId, fallback: null };
    // No past transaction in this wallet used the category (e.g. a
    // first-ever "Quần áo" expense): resolve through the wallet's own
    // category list, whose entries carry a metadata key (e.g.
    // "clothing0") that maps to a global id in the static table.
    const list = await this.#walletCategories(walletId).catch(() => []);
    const match =
      list.find((c) => c?._id === input || c?.id === input || c?.metadata === input) ?? null;
    if (match) {
      if (match.metadata && STATIC_MAP[match.metadata]) {
        return { id: STATIC_MAP[match.metadata].global_id, fallback: null };
      }
      // The category exists in the wallet but its metadata is not
      // mapped (e.g. phone0). Fall back to the wallet's generic
      // category of the same type, resolved the same history-first way
      // so the wallet's own global id wins when it used the generic
      // category before. Never send the wallet-specific id as-is: the
      // server hangs on it.
      const type = match.type;
      if (type !== 1 && type !== 2) {
        throw new MoneyloverApiError(
          `Cannot resolve category "${match.name ?? input}" in wallet ${walletId}: the wallet's category entry has no type, so no generic fallback can be chosen`,
          { code: "UNKNOWN_CATEGORY" },
        );
      }
      const genericMetadata = type === 1 ? "IS_OTHER_INCOME" : "IS_OTHER_EXPENSE";
      const genericEntry = list.find((c) => c?.metadata === genericMetadata) ?? null;
      if (!genericEntry) {
        throw new MoneyloverApiError(
          `Cannot resolve category "${match.name ?? input}" in wallet ${walletId}: its metadata is not mapped and the wallet has no generic category to fall back to`,
          { code: "UNKNOWN_CATEGORY" },
        );
      }
      const genericWalletId = genericEntry._id ?? genericEntry.id;
      const genericId =
        (genericWalletId ? fromHistory(genericWalletId) : null) ??
        STATIC_MAP[genericMetadata]?.global_id ??
        null;
      if (!genericId) {
        throw new MoneyloverApiError(
          `Cannot resolve category "${match.name ?? input}" in wallet ${walletId}: the generic fallback category could not be resolved either`,
          { code: "UNKNOWN_CATEGORY" },
        );
      }
      return {
        id: genericId,
        fallback: {
          requestedId: input,
          requestedName: match.name ?? null,
          usedId: genericId,
          usedName: genericEntry.name ?? null,
          reason:
            `category "${match.name ?? input}" (metadata ${match.metadata ?? "none"}) ` +
            `is not mapped to a global id; used the wallet's generic ` +
            `"${genericEntry.name ?? genericMetadata}" category instead`,
        },
      };
    }
    // Static lookup by metadata is only possible when the caller passes
    // a metadata string (e.g. "shopping0") instead of an id.
    if (STATIC_MAP[input]) return { id: STATIC_MAP[input].global_id, fallback: null };
    // Unknown id: refuse to send it. An unmapped wallet-specific id
    // makes /transaction/add hang behind Cloudflare until it 524s, so
    // failing fast with a clear error is strictly better than trying.
    throw new MoneyloverApiError(
      `Unknown category "${input}" in wallet ${walletId}: not in the wallet's category list, not a known global id, and not a known metadata key — refusing to send it to /transaction/add because an unmapped wallet-specific id hangs the server`,
      { code: "UNKNOWN_CATEGORY" },
    );
  }

  // Wallet transaction history as a plain array, whatever shape the API
  // returns. Callers treat a failed read as "no history", never as a
  // reason to block a write.
  async #walletTransactions(walletId) {
    if (!walletId) return [];
    const txs = await this.getTransactions(walletId, "2025-01-01", "2026-12-31");
    if (Array.isArray(txs?.transactions)) return txs.transactions;
    if (Array.isArray(txs)) return txs;
    return [];
  }

  // Wallet category list as a plain array, whatever shape the API returns.
  async #walletCategories(walletId) {
    if (!walletId) return [];
    const cats = await this.getCategories(walletId);
    if (Array.isArray(cats?.categories)) return cats.categories;
    if (Array.isArray(cats)) return cats;
    return [];
  }

  async addTransaction(params) {
    if (!params || typeof params !== "object") {
      throw new Error("params is required");
    }
    const walletId = ensureString(params.walletId ?? params.WalletID, "walletId");
    const rawCategory = ensureString(params.categoryId ?? params.CategoryID, "categoryId");
    const { id: category, fallback: categoryFallback } =
      await this.#resolveCategory(walletId, rawCategory);
    const rawAmount = params.amount ?? params.Amount;
    const amount = typeof rawAmount === "number" ? rawAmount : Number(ensureString(String(rawAmount), "amount"));
    if (!Number.isFinite(amount)) throw new Error("amount must be a number");
    // Payload follows the web application's request shape.
    const payload = {
      with: Array.isArray(params.with) ? params.with : [],
      account: walletId,
      category,
      addressDetails: params.addressDetails ?? "",
      addressIcon: params.addressIcon ?? "",
      addressName: params.addressName ?? "",
      amount,
      displayDate: ensureDateString(params.date ?? params.Date),
      event: params.event ?? "",
      exclude_report: params.exclude_report ?? false,
      image: params.image ?? "",
      latitude: params.latitude ?? 0,
      longtitude: params.longtitude ?? 0,
      note: typeof params.note === "string" ? params.note : (params.Note ?? ""),
    };
    // Retry transient gateway failures (502/503/504/524, timeouts): the
    // server may have applied the write even when its response was lost,
    // so before each retry check whether the transaction already exists
    // — a blind retry would double-add it.
    let lastError;
    for (let attempt = 0; attempt < ADD_MAX_ATTEMPTS; attempt++) {
      try {
        const data = await this.#post("/transaction/add", {
          body: JSON.stringify(payload),
          headers: { "Content-Type": "application/json" },
        });
        return withFallback(data, categoryFallback);
      } catch (error) {
        lastError = error;
        const transient =
          error?.code === "TIMEOUT" || TRANSIENT_HTTP_CODES.has(error?.code);
        if (!transient || attempt === ADD_MAX_ATTEMPTS - 1) throw error;
        const existing = await this.#findTransaction(payload).catch(() => null);
        if (existing) return withFallback(existing, categoryFallback);
        await sleep(this.retryDelaysMs[attempt] ?? 15000);
      }
    }
    throw lastError;
  }

  // Look for a transaction that matches a just-attempted add, by wallet,
  // day, amount and note. Used after a lost response to tell a failed
  // write apart from one the server applied but never confirmed.
  async #findTransaction(payload) {
    const day = payload.displayDate;
    const txs = await this.getTransactions(payload.account, day, day);
    const list = Array.isArray(txs?.transactions)
      ? txs.transactions
      : Array.isArray(txs)
        ? txs
        : [];
    return (
      list.find((t) => {
        const tDay = typeof t?.date === "string" ? t.date.slice(0, 10) : t?.displayDate;
        return (
          Number(t?.amount) === Number(payload.amount) &&
          (t?.note ?? "") === payload.note &&
          tDay === day
        );
      }) ?? null
    );
  }

  async #post(path, { body, headers } = {}) {
    const requestHeaders = new Headers({
      Authorization: `AuthJWT ${this.token}`,
      "Cache-Control": "no-cache, max-age=0, no-store, no-transform, must-revalidate",
    });
    if (headers) {
      for (const [key, value] of Object.entries(headers)) {
        requestHeaders.set(key, value);
      }
    }
    let response;
    try {
      response = await fetch(`${BASE_URL}${path}`, {
        method: "POST",
        headers: requestHeaders,
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (error?.name === "TimeoutError") {
        throw new MoneyloverApiError(
          `Money Lover API request timed out after ${this.timeoutMs}ms: POST ${path} (the server did not answer; the write may not have been applied — verify before retrying)`,
          { code: "TIMEOUT" },
        );
      }
      throw error;
    }
    if (!response.ok) {
      const detail = await response.text();
      throw new MoneyloverApiError(
        `Money Lover API request failed: HTTP ${response.status} - ${summarizeErrorBody(detail)}`,
        { code: response.status, detail: summarizeErrorBody(detail) },
      );
    }
    const payload = await readJson(response);
    return parseApiPayload(payload);
  }
}

export { MoneyloverApiError };
export const CategoryType = Object.freeze({ INCOME: 1, EXPENSE: 2 });
export default MoneyloverClient;
