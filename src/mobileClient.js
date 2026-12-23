// MoneyLover mobile (Android/revoapi) backend client.
//
// The web backend (web.moneylover.me/api) can be down (HTTP 502 from
// Cloudflare) while the mobile backend used by the Android/iOS apps
// (revoapi.moneylover.me) stays up, so this is the primary backend and
// the web client is the fallback. The mobile backend is sync-based:
// there is no /wallet/list or /transaction/list; reads pull the full
// account/category/transaction lists and filter locally, writes push
// short-form transaction objects. Wallet balances are not stored on
// accounts; they are computed from non-deleted transactions
// (category type 1 = income, type 2 = expense).
//
// Login mirrors scripts/refresh_token_revo.py: request-token with the
// Android app's OAuth client/secret as HTTP Basic, then token exchange
// with email/password. The client/secret pair is hardcoded in every
// copy of the app and is deliberately NOT stored in this repo; supply
// it via MONEYLOVER_MOBILE_CLIENT / MONEYLOVER_MOBILE_SECRET.
import { randomUUID } from "node:crypto";
import { MoneyloverApiError } from "./moneyloverClient.js";

const OAUTH_URL = "https://oauth.moneylover.me";
const REVO_BASE_URL = "https://revoapi.moneylover.me/api";
const APP_VERSION = "7150"; // versionCode of MoneyLover 8.80.0.178
const REQUEST_TIMEOUT_MS = 60000;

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
  const trimmed = String(date).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw new Error("date must be in YYYY-MM-DD format");
  }
  return trimmed;
};

export class MobileMoneyloverClient {
  constructor(token, { client, timeoutMs } = {}) {
    this.token = ensureString(token, "token");
    this.client = ensureString(client, "client");
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : REQUEST_TIMEOUT_MS;
    this._accounts = null;
    this._categories = null;
    this._transactions = null;
  }

  static async getTokens(email, password, client, secret) {
    const basic = Buffer.from(
      `${ensureString(client, "client")}:${ensureString(secret, "secret")}`,
      "utf8",
    ).toString("base64");
    const requestPayload = await MobileMoneyloverClient.#oauthPost(
      "/request-token",
      client,
      `Basic ${basic}`,
      {},
    );
    const requestToken =
      requestPayload?.request_token ?? requestPayload?.data?.request_token;
    if (!requestToken) {
      throw new MoneyloverApiError(
        `request-token failed: ${requestPayload?.code ?? requestPayload?.message ?? "no request_token"}`,
        { code: requestPayload?.code ?? null },
      );
    }
    // The app posts only email/password; adding grant_type makes the
    // server reject the exchange with OauthErrorClientSecretNotValidate.
    const tokenPayload = await MobileMoneyloverClient.#oauthPost(
      "/token",
      client,
      `Bearer ${requestToken}`,
      {
        email: ensureString(email, "email"),
        password: ensureString(password, "password"),
      },
    );
    if (!tokenPayload?.access_token) {
      throw new MoneyloverApiError(
        `token exchange failed: ${tokenPayload?.code ?? tokenPayload?.message ?? "no access_token"}`,
        { code: tokenPayload?.code ?? null },
      );
    }
    return {
      token: tokenPayload.access_token,
      refreshToken: tokenPayload.refresh_token ?? null,
    };
  }

  static async #oauthPost(path, client, authorization, body) {
    const response = await fetch(`${OAUTH_URL}${path}`, {
      method: "POST",
      headers: {
        ...MobileMoneyloverClient.#appHeaders(client),
        Authorization: authorization,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      throw new MoneyloverApiError(
        `Failed to parse JSON response from ${path}`,
        { code: response.status },
      );
    }
    if (!response.ok) {
      throw new MoneyloverApiError(
        `Mobile login failed: HTTP ${response.status} - ${payload?.code ?? payload?.message ?? path}`,
        { code: response.status, detail: payload },
      );
    }
    return payload;
  }

  static #appHeaders(client, token) {
    // Header values the Android app sends on every request
    // (db/sync/item/j.createRequest in the APK): apiversion 4,
    // platform 1 = Android, appversion = versionCode. The oauth host
    // sits behind Cloudflare bot rules; the app itself is OkHttp.
    const headers = {
      client,
      apiversion: "4",
      dataformat: "json",
      platform: "1",
      appversion: APP_VERSION,
      "User-Agent": "okhttp/4.12.0",
      Accept: "application/json",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  async #post(path, body = {}) {
    let response;
    try {
      response = await fetch(`${REVO_BASE_URL}${path}`, {
        method: "POST",
        headers: {
          ...MobileMoneyloverClient.#appHeaders(this.client, this.token),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (error?.name === "TimeoutError") {
        throw new MoneyloverApiError(
          `Mobile API request timed out after ${this.timeoutMs}ms: POST ${path}`,
          { code: "TIMEOUT" },
        );
      }
      throw error;
    }
    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      throw new MoneyloverApiError(
        `Failed to parse JSON response from ${path}`,
        { code: response.status },
      );
    }
    const errorCode = payload?.error ?? payload?.e ?? 0;
    if (!response.ok || payload?.status === false || (errorCode && errorCode !== 0)) {
      throw new MoneyloverApiError(
        payload?.message || `Mobile API request failed: HTTP ${response.status} - ${path}`,
        { code: errorCode || response.status, detail: payload },
      );
    }
    return payload?.data ?? null;
  }

  // Pulls must be paginated with last_update: 0. An empty-body pull is
  // silently truncated to the oldest ~2825 transactions (verified
  // 2026-12-24: newly pushed transactions were missing from it while
  // present in the paginated pull, so write verification failed even
  // though the push had landed). limit above 300 is rejected as
  // invalid params. The paginated pull returns non-deleted items only.
  async #pullAll(path) {
    const items = [];
    const seen = new Set();
    for (let skip = 0; ; skip += 300) {
      const page = (await this.#post(path, {
        last_update: 0,
        skip,
        limit: 300,
        av: Number(APP_VERSION),
        pl: 1,
      })) ?? [];
      for (const item of page) {
        if (item?._id && seen.has(item._id)) continue;
        if (item?._id) seen.add(item._id);
        items.push(item);
      }
      if (page.length < 300) return items;
    }
  }

  async #pullAccounts() {
    if (!this._accounts) {
      this._accounts = await this.#pullAll("/sync/pull/account");
    }
    return this._accounts;
  }

  async #pullCategories() {
    if (!this._categories) {
      this._categories = await this.#pullAll("/sync/pull/category/v2");
    }
    return this._categories;
  }

  async #pullTransactions() {
    if (!this._transactions) {
      this._transactions = await this.#pullAll("/sync/pull/transaction/v2");
    }
    return this._transactions;
  }

  // The mobile backend has no user-profile endpoint; the account list
  // is the cheapest proof the token works, so report its owner.
  async getUserInfo() {
    const accounts = await this.#pullAccounts();
    const owner = accounts.find((a) => a?.owner)?.owner ?? null;
    return { owner, backend: "mobile", wallets: accounts.filter((a) => !a?.isDelete).length };
  }

  async getWallets() {
    const [accounts, transactions] = await Promise.all([
      this.#pullAccounts(),
      this.#pullTransactions(),
    ]);
    const balances = new Map();
    for (const t of transactions) {
      if (t?.isDelete) continue;
      const accountId = t?.account?._id;
      if (!accountId) continue;
      const signed = t?.category?.type === 1 ? Number(t.amount) : -Number(t.amount);
      balances.set(accountId, (balances.get(accountId) ?? 0) + signed);
    }
    return accounts
      .filter((a) => !a?.isDelete)
      .map((a) => ({ ...a, balance: balances.get(a._id) ?? 0 }));
  }

  async getCategories(walletId) {
    ensureString(walletId, "walletId");
    const categories = await this.#pullCategories();
    return categories.filter(
      (c) => !c?.isDelete && (c?.account === walletId || c?.account?._id === walletId),
    );
  }

  async getTransactions(walletId, startDate, endDate) {
    ensureString(walletId, "walletId");
    const start = ensureDateString(startDate);
    const end = ensureDateString(endDate);
    const transactions = await this.#pullTransactions();
    return transactions.filter((t) => {
      if (t?.isDelete || t?.account?._id !== walletId) return false;
      const day = typeof t?.displayDate === "string" ? t.displayDate.slice(0, 10) : "";
      return day >= start && day <= end;
    });
  }

  // Category ids on the mobile backend are the wallet-specific ids
  // themselves (the sync push takes them as-is), so resolution is a
  // lookup in the wallet's category list, by id or metadata. An
  // unknown id is rejected instead of being pushed blind.
  async #resolveCategory(walletId, categoryId) {
    const input = ensureString(categoryId, "categoryId");
    const categories = await this.getCategories(walletId);
    const match = categories.find(
      (c) => c?._id === input || c?.id === input || c?.metadata === input,
    );
    if (!match) {
      throw new MoneyloverApiError(
        `Unknown category "${input}" in wallet ${walletId}: not in the wallet's category list — refusing to push it`,
        { code: "UNKNOWN_CATEGORY" },
      );
    }
    return match;
  }

  async addTransaction(params) {
    if (!params || typeof params !== "object") throw new Error("params is required");
    const walletId = ensureString(params.walletId ?? params.WalletID, "walletId");
    const category = await this.#resolveCategory(
      walletId,
      params.categoryId ?? params.CategoryID,
    );
    const rawAmount = params.amount ?? params.Amount;
    const amount = typeof rawAmount === "number" ? rawAmount : Number(rawAmount);
    if (!Number.isFinite(amount)) throw new Error("amount must be a number");
    const day = ensureDateString(params.date ?? params.Date);
    const note = typeof params.note === "string" ? params.note : (params.Note ?? "");
    // Short-form sync object, as pushed by the Android app and by the
    // one-off scripts that recorded transactions on 2026-12-23.
    const item = {
      a: amount,
      ac: walletId,
      c: category._id ?? category.id,
      cp: [],
      dd: `${day}T00:00:00.000Z`,
      er: params.exclude_report ?? false,
      f: 1,
      gid: randomUUID().replaceAll("-", ""),
      im: [],
      md: "{}",
      mr: false,
      n: note,
      p: Array.isArray(params.with) ? params.with : [],
      version: 2,
    };
    await this.#pushTransactions([item]);
    this._transactions = null;
    // Verify by reading back: a push response alone does not prove the
    // transaction landed.
    const found = (await this.#pullTransactions()).find((t) => t?._id === item.gid);
    if (!found) {
      throw new MoneyloverApiError(
        `Pushed transaction ${item.gid} was not found on read-back; verify before retrying to avoid a duplicate`,
        { code: "PUSH_NOT_VERIFIED" },
      );
    }
    return found;
  }

  // Delete by pushing the same short-form object with the delete flag
  // (f: 3) and the existing gid, then verify it is gone or marked
  // deleted on read-back.
  async deleteTransaction(transactionId) {
    const gid = ensureString(transactionId, "transactionId");
    const existing = (await this.#pullTransactions()).find((t) => t?._id === gid);
    if (!existing) {
      throw new MoneyloverApiError(`Transaction ${gid} not found`, {
        code: "NOT_FOUND",
      });
    }
    const item = {
      a: Number(existing.amount),
      ac: existing.account?._id,
      c: existing.category?._id,
      cp: existing.campaign ?? [],
      dd: existing.displayDate,
      er: existing.exclude_report ?? false,
      f: 3,
      gid,
      isDelete: true,
      im: existing.images ?? [],
      md: existing.metadata ?? "{}",
      mr: existing.mark_report ?? false,
      n: existing.note ?? "",
      p: existing.with ?? [],
      version: 2,
    };
    await this.#pushTransactions([item]);
    this._transactions = null;
    const after = (await this.#pullTransactions()).find((t) => t?._id === gid);
    if (after && !after.isDelete) {
      throw new MoneyloverApiError(
        `Delete of transaction ${gid} was not verified on read-back`,
        { code: "DELETE_NOT_VERIFIED" },
      );
    }
    return { deleted: gid };
  }

  async #pushTransactions(items) {
    const response = await fetch(`${REVO_BASE_URL}/sync/push/transaction/v2`, {
      method: "POST",
      headers: {
        ...MobileMoneyloverClient.#appHeaders(this.client, this.token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        data: JSON.stringify({ d: items }),
        av: Number(APP_VERSION),
        pl: 1,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      throw new MoneyloverApiError(
        "Failed to parse JSON response from /sync/push/transaction/v2",
        { code: response.status },
      );
    }
    if (!response.ok || payload?.status === false) {
      throw new MoneyloverApiError(
        payload?.message || `Mobile API request failed: HTTP ${response.status} - /sync/push/transaction/v2`,
        { code: payload?.error ?? response.status, detail: payload },
      );
    }
    // The push answer is {status, data: [{gid, syncFlag}], failedItems};
    // a gid in failedItems or missing from data means it did not land.
    const failed = new Set(
      (payload?.failedItems ?? []).map((i) => i?.gid ?? i),
    );
    const accepted = new Set((payload?.data ?? []).map((i) => i?.gid));
    for (const item of items) {
      if (failed.has(item.gid) || !accepted.has(item.gid)) {
        throw new MoneyloverApiError(
          `Push of transaction ${item.gid} was not accepted by the server`,
          { code: "PUSH_REJECTED", detail: payload },
        );
      }
    }
    return payload.data;
  }
}

export default MobileMoneyloverClient;
