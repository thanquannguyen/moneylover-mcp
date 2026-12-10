import test from "node:test";
import assert from "node:assert/strict";
import { MoneyloverClient } from "../src/moneyloverClient.js";

// Mock fetch: capture the /transaction/add payload, and answer
// /transaction/list with a category object that maps a wallet-specific
// id to a global id (the shape the live API returns).
let lastAddPayload = null;
const calls = [];
globalThis.fetch = async (url, opts = {}) => {
  calls.push(url);
  const body = opts.body ? JSON.parse(opts.body) : {};
  if (url.endsWith("/transaction/list")) {
    return {
      ok: true,
      text: async () => JSON.stringify({
        error: 0,
        data: {
          transactions: [{
            category: {
              _id: "B2A73776CBD34CDA80C12C643C15900E",
              metadata: "shopping0",
              categories: ["b591c7bfcd4d407c928d51985d2540f7"],
            },
          }],
        },
      }),
    };
  }
  if (url.endsWith("/transaction/add")) {
    lastAddPayload = body;
    return {
      ok: true,
      text: async () => JSON.stringify({ error: 0, msg: "transaction_add_success", data: { _id: "test-id", ...body } }),
    };
  }
  return { ok: true, text: async () => JSON.stringify({ error: 0, data: {} }) };
};

test("add_transaction translates a wallet-specific category id to the global id", async () => {
  const client = new MoneyloverClient("test-token");
  const data = await client.addTransaction({
    walletId: "wallet-1",
    categoryId: "b591c7bfcd4d407c928d51985d2540f7",
    amount: "27000",
    note: "test",
    date: "2026-10-29",
  });
  assert.equal(data._id, "test-id");
  assert.equal(lastAddPayload.category, "B2A73776CBD34CDA80C12C643C15900E");
  assert.equal(typeof lastAddPayload.amount, "number");
  assert.equal(lastAddPayload.amount, 27000);
});

test("add_transaction keeps an already-global category id as-is", async () => {
  const client = new MoneyloverClient("test-token");
  await client.addTransaction({
    walletId: "wallet-1",
    categoryId: "B2A73776CBD34CDA80C12C643C15900E",
    amount: 86500,
    note: "test2",
    date: "2026-10-29",
  });
  assert.equal(lastAddPayload.category, "B2A73776CBD34CDA80C12C643C15900E");
  assert.equal(lastAddPayload.amount, 86500);
});

// --- Regression tests for the 2026-12-03 write failure ---------------------
// A category the wallet never used ("Quần áo") used to be sent to
// /transaction/add as its wallet-specific id, because the resolver only
// looked in the wallet's transaction history. The server hung on that
// id until Cloudflare answered 524. The resolver now maps it through
// /category/list metadata instead.

const defaultFetch = globalThis.fetch;
async function withFetch(handler, fn) {
  const previous = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = previous;
  }
}

const html524 = "<!DOCTYPE html><html><head><title>moneylover.me | 524: A timeout occurred</title></head><body>Error code: 524</body></html>";

test("resolves a never-used category through /category/list metadata", async () => {
  const seen = [];
  await withFetch(async (url, opts = {}) => {
    seen.push(url);
    let body = {};
    try { body = opts.body ? JSON.parse(opts.body) : {}; } catch { body = {}; }
    if (url.endsWith("/category/list")) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          error: 0,
          data: {
            categories: [{
              _id: "13c87168856142409259f87dbc6d8493",
              id: "13c87168856142409259f87dbc6d8493",
              name: "Quần áo",
              metadata: "clothing0",
              type: 2,
            }],
          },
        }),
      };
    }
    if (url.endsWith("/transaction/add")) {
      lastAddPayload = body;
      return {
        ok: true,
        text: async () => JSON.stringify({ error: 0, msg: "transaction_add_success", data: { _id: "test-id", ...body } }),
      };
    }
    return { ok: true, text: async () => JSON.stringify({ error: 0, data: {} }) };
  }, async () => {
    const client = new MoneyloverClient("test-token");
    const data = await client.addTransaction({
      walletId: "wallet-1",
      categoryId: "13c87168856142409259f87dbc6d8493",
      amount: 590000,
      note: "deposit",
      date: "2026-12-03",
    });
    assert.equal(data._id, "test-id");
    // clothing0's global id from data/category-map.json (corrected
    // 2026-12-03: the wallet's own "Quần áo" transaction carries this
    // id; the previous value belonged to another wallet's copy).
    assert.equal(lastAddPayload.category, "298123284BCA46799DECE8B32C63B53D");
    // The wallet's own history is scanned first (and finds nothing for
    // a never-used category); /category/list resolves it after that.
    assert.equal(seen.some((u) => u.endsWith("/transaction/list")), true);
    assert.equal(seen.some((u) => u.endsWith("/category/list")), true);
  });
});

test("the wallet's own history beats the static map for the same metadata", async () => {
  // clothing0's static-map id is 29812328…; this wallet's own history
  // says its "Quần áo" is WALLET-OWN-GLOBAL — the history must win,
  // because the same metadata key can map to a different global id in
  // another wallet.
  await withFetch(async (url, opts = {}) => {
    let body = {};
    try { body = opts.body ? JSON.parse(opts.body) : {}; } catch { body = {}; }
    if (url.endsWith("/transaction/list")) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          error: 0,
          data: {
            transactions: [{
              category: {
                _id: "WALLET-OWN-GLOBAL",
                metadata: "clothing0",
                categories: ["13c87168856142409259f87dbc6d8493"],
              },
            }],
          },
        }),
      };
    }
    if (url.endsWith("/category/list")) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          error: 0,
          data: {
            categories: [{
              _id: "13c87168856142409259f87dbc6d8493",
              id: "13c87168856142409259f87dbc6d8493",
              name: "Quần áo",
              metadata: "clothing0",
              type: 2,
            }],
          },
        }),
      };
    }
    if (url.endsWith("/transaction/add")) {
      lastAddPayload = body;
      return {
        ok: true,
        text: async () => JSON.stringify({ error: 0, msg: "transaction_add_success", data: { _id: "test-id", ...body } }),
      };
    }
    return { ok: true, text: async () => JSON.stringify({ error: 0, data: {} }) };
  }, async () => {
    const client = new MoneyloverClient("test-token");
    await client.addTransaction({
      walletId: "wallet-1",
      categoryId: "13c87168856142409259f87dbc6d8493",
      amount: 1000,
      note: "history-wins",
      date: "2026-12-03",
    });
    assert.equal(lastAddPayload.category, "WALLET-OWN-GLOBAL");
  });
});

test("a 524 failure reports one short line, not a dumped HTML page", async () => {
  await withFetch(async (url) => {
    if (url.endsWith("/transaction/add")) {
      return { ok: false, status: 524, text: async () => html524 };
    }
    if (url.endsWith("/transaction/list")) {
      return { ok: true, text: async () => JSON.stringify({ error: 0, data: { transactions: [] } }) };
    }
    return { ok: true, text: async () => JSON.stringify({ error: 0, data: {} }) };
  }, async () => {
    const client = new MoneyloverClient("test-token", { retryDelaysMs: [0, 0] });
    await assert.rejects(
      client.addTransaction({
        walletId: "wallet-1",
        categoryId: "B2A73776CBD34CDA80C12C643C15900E",
        amount: 1000,
        note: "probe",
        date: "2026-12-03",
      }),
      (error) => {
        assert.equal(error.code, 524);
        assert.match(error.message, /524/);
        assert.match(error.message, /moneylover\.me \| 524: A timeout occurred/);
        assert.doesNotMatch(error.message, /<!DOCTYPE/);
        assert.doesNotMatch(error.message, /<html/);
        assert.ok(error.message.length < 300, `message too long: ${error.message.length}`);
        return true;
      },
    );
  });
});

test("retries after a 524 and succeeds on the next attempt", async () => {
  let addCalls = 0;
  await withFetch(async (url) => {
    if (url.endsWith("/transaction/add")) {
      addCalls += 1;
      if (addCalls === 1) {
        return { ok: false, status: 524, text: async () => html524 };
      }
      return {
        ok: true,
        text: async () => JSON.stringify({ error: 0, msg: "transaction_add_success", data: { _id: "retried-id" } }),
      };
    }
    if (url.endsWith("/transaction/list")) {
      return { ok: true, text: async () => JSON.stringify({ error: 0, data: { transactions: [] } }) };
    }
    return { ok: true, text: async () => JSON.stringify({ error: 0, data: {} }) };
  }, async () => {
    const client = new MoneyloverClient("test-token", { retryDelaysMs: [0, 0] });
    const data = await client.addTransaction({
      walletId: "wallet-1",
      categoryId: "B2A73776CBD34CDA80C12C643C15900E",
      amount: 1000,
      note: "probe",
      date: "2026-12-03",
    });
    assert.equal(data._id, "retried-id");
    assert.equal(addCalls, 2);
  });
});

test("does not double-add when the write landed despite a 524", async () => {
  let addCalls = 0;
  const landed = {
    _id: "landed-id",
    amount: 1000,
    note: "probe",
    date: "2026-12-03T00:00:00.000Z",
  };
  await withFetch(async (url) => {
    if (url.endsWith("/transaction/add")) {
      addCalls += 1;
      return { ok: false, status: 524, text: async () => html524 };
    }
    if (url.endsWith("/transaction/list")) {
      return {
        ok: true,
        text: async () => JSON.stringify({ error: 0, data: { transactions: [landed] } }),
      };
    }
    return { ok: true, text: async () => JSON.stringify({ error: 0, data: {} }) };
  }, async () => {
    const client = new MoneyloverClient("test-token", { retryDelaysMs: [0, 0] });
    const data = await client.addTransaction({
      walletId: "wallet-1",
      categoryId: "B2A73776CBD34CDA80C12C643C15900E",
      amount: 1000,
      note: "probe",
      date: "2026-12-03",
    });
    assert.equal(data._id, "landed-id");
    assert.equal(addCalls, 1);
  });
});

test("a hung request fails fast with a timeout error", async () => {
  await withFetch(async (_url, opts = {}) => {
    // A fetch that never resolves on its own; it must reject on abort.
    return new Promise((_resolve, reject) => {
      opts.signal?.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
    });
  }, async () => {
    const client = new MoneyloverClient("test-token", { timeoutMs: 50, retryDelaysMs: [0, 0] });
    const start = Date.now();
    await assert.rejects(
      client.addTransaction({
        walletId: "wallet-1",
        categoryId: "B2A73776CBD34CDA80C12C643C15900E",
        amount: 1000,
        note: "probe",
        date: "2026-12-03",
      }),
      (error) => {
        assert.equal(error.code, "TIMEOUT");
        assert.match(error.message, /timed out/);
        return true;
      },
    );
    // Three attempts at ~50ms each must finish in well under 10s.
    assert.ok(Date.now() - start < 10000, `took ${Date.now() - start}ms`);
  });
});

// Keep the default mock in place for any test added after these.
globalThis.fetch = defaultFetch;

// --- Regression test for the 2026-12-04 travel0 failure --------------------
// Same shape as the clothing0 case: the card wallet had never used
// "Du lịch", so the resolver fell through to the static map — whose
// travel0 global id belonged to another wallet's copy ("Bank của em",
// verified live 2026-12-04) and the server rejected it with
// sync_error_data_invalid_format. The map value is corrected to the
// card wallet's own id, verified live from its own "Du lịch"
// transaction (the two Agoda hotel payments, 2026-12-04).

test("resolves a never-used travel category to the card wallet's global id", async () => {
  await withFetch(async (url, opts = {}) => {
    let body = {};
    try { body = opts.body ? JSON.parse(opts.body) : {}; } catch { body = {}; }
    if (url.endsWith("/category/list")) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          error: 0,
          data: {
            categories: [{
              _id: "bad45147f84e4a7f9315afef25cc4dde",
              id: "bad45147f84e4a7f9315afef25cc4dde",
              name: "Du lịch",
              metadata: "travel0",
              type: 2,
            }],
          },
        }),
      };
    }
    if (url.endsWith("/transaction/add")) {
      lastAddPayload = body;
      return {
        ok: true,
        text: async () => JSON.stringify({ error: 0, msg: "transaction_add_success", data: { _id: "test-id", ...body } }),
      };
    }
    return { ok: true, text: async () => JSON.stringify({ error: 0, data: {} }) };
  }, async () => {
    const client = new MoneyloverClient("test-token");
    const data = await client.addTransaction({
      walletId: "wallet-1",
      categoryId: "bad45147f84e4a7f9315afef25cc4dde",
      amount: 2821479,
      note: "agoda",
      date: "2026-12-04",
    });
    assert.equal(data._id, "test-id");
    // travel0's global id from data/category-map.json (corrected
    // 2026-12-04: the card wallet's own "Du lịch" transaction carries
    // this id; the previous value belonged to "Bank của em").
    assert.equal(lastAddPayload.category, "C5E3F1714F06405790720DA2514A1E38");
  });
});

// --- Regression tests for the 2026-12-11 Wintel failure --------------------
// "Hoá đơn điện thoại" (metadata phone0) exists in "Bank của anh" but
// had never been used there, and phone0 is not in data/category-map.json
// at all. The old resolver fell through to sending the wallet-specific
// id as-is, and /transaction/add hung behind Cloudflare until it 524'd
// (three 60s attempts ≈ 3 minutes of hanging before the client gave
// up). The resolver now falls back to the wallet's generic category of
// the same type and reports the substitution, and an id that is not in
// the wallet at all is rejected instead of being sent.

test("falls back to the generic expense category for an unmapped never-used category", async () => {
  let addCalls = 0;
  const seen = [];
  await withFetch(async (url, opts = {}) => {
    seen.push(url);
    let body = {};
    try { body = opts.body ? JSON.parse(opts.body) : {}; } catch { body = {}; }
    if (url.endsWith("/transaction/list")) {
      return {
        ok: true,
        text: async () => JSON.stringify({ error: 0, data: { transactions: [] } }),
      };
    }
    if (url.endsWith("/category/list")) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          error: 0,
          data: {
            categories: [
              {
                _id: "eca18e1c923f4dd1ab347b229e10f74a",
                id: "eca18e1c923f4dd1ab347b229e10f74a",
                name: "Hoá đơn điện thoại",
                metadata: "phone0",
                type: 2,
              },
              {
                _id: "a1c0dcf637ce443cbe35c7a056c6da1c",
                id: "a1c0dcf637ce443cbe35c7a056c6da1c",
                name: "Các chi phí khác",
                metadata: "IS_OTHER_EXPENSE",
                type: 2,
              },
            ],
          },
        }),
      };
    }
    if (url.endsWith("/transaction/add")) {
      addCalls += 1;
      lastAddPayload = body;
      return {
        ok: true,
        text: async () => JSON.stringify({ error: 0, msg: "transaction_add_success", data: { _id: "test-id", ...body } }),
      };
    }
    return { ok: true, text: async () => JSON.stringify({ error: 0, data: {} }) };
  }, async () => {
    const client = new MoneyloverClient("test-token");
    const data = await client.addTransaction({
      walletId: "wallet-1",
      categoryId: "eca18e1c923f4dd1ab347b229e10f74a",
      amount: 10000,
      note: "wintel",
      date: "2026-12-08",
    });
    assert.equal(data._id, "test-id");
    // IS_OTHER_EXPENSE's global id from data/category-map.json. The
    // wallet-specific phone-bill id must never reach /transaction/add.
    assert.equal(lastAddPayload.category, "FD27695297AF497FBB4BDBFDF63FC447");
    assert.notEqual(lastAddPayload.category, "eca18e1c923f4dd1ab347b229e10f74a");
    assert.equal(addCalls, 1);
    assert.equal(seen.some((u) => u.endsWith("/category/list")), true);
    assert.equal(data.categoryFallback.requestedId, "eca18e1c923f4dd1ab347b229e10f74a");
    assert.equal(data.categoryFallback.requestedName, "Hoá đơn điện thoại");
    assert.equal(data.categoryFallback.usedId, "FD27695297AF497FBB4BDBFDF63FC447");
    assert.equal(data.categoryFallback.usedName, "Các chi phí khác");
    assert.match(data.categoryFallback.reason, /phone0/);
  });
});

test("falls back to the generic income category for an unmapped never-used income category", async () => {
  await withFetch(async (url, opts = {}) => {
    let body = {};
    try { body = opts.body ? JSON.parse(opts.body) : {}; } catch { body = {}; }
    if (url.endsWith("/transaction/list")) {
      return {
        ok: true,
        text: async () => JSON.stringify({ error: 0, data: { transactions: [] } }),
      };
    }
    if (url.endsWith("/category/list")) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          error: 0,
          data: {
            categories: [
              {
                _id: "prize-wallet-id",
                id: "prize-wallet-id",
                name: "Trúng thưởng",
                metadata: "prize0",
                type: 1,
              },
              {
                _id: "93bd35fd8255477ead02be7b369cf48d",
                id: "93bd35fd8255477ead02be7b369cf48d",
                name: "Thu nhập khác",
                metadata: "IS_OTHER_INCOME",
                type: 1,
              },
            ],
          },
        }),
      };
    }
    if (url.endsWith("/transaction/add")) {
      lastAddPayload = body;
      return {
        ok: true,
        text: async () => JSON.stringify({ error: 0, msg: "transaction_add_success", data: { _id: "test-id", ...body } }),
      };
    }
    return { ok: true, text: async () => JSON.stringify({ error: 0, data: {} }) };
  }, async () => {
    const client = new MoneyloverClient("test-token");
    const data = await client.addTransaction({
      walletId: "wallet-1",
      categoryId: "prize-wallet-id",
      amount: 500000,
      note: "prize",
      date: "2026-12-11",
    });
    assert.equal(data._id, "test-id");
    // IS_OTHER_INCOME's global id from data/category-map.json.
    assert.equal(lastAddPayload.category, "C6F36B54B99641FF9E3CA1D132F558FF");
    assert.equal(data.categoryFallback.usedName, "Thu nhập khác");
  });
});

test("rejects an unknown category id instead of sending it to the server", async () => {
  let addCalls = 0;
  await withFetch(async (url) => {
    if (url.endsWith("/transaction/list")) {
      return {
        ok: true,
        text: async () => JSON.stringify({ error: 0, data: { transactions: [] } }),
      };
    }
    if (url.endsWith("/category/list")) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          error: 0,
          data: {
            categories: [{
              _id: "a1c0dcf637ce443cbe35c7a056c6da1c",
              id: "a1c0dcf637ce443cbe35c7a056c6da1c",
              name: "Các chi phí khác",
              metadata: "IS_OTHER_EXPENSE",
              type: 2,
            }],
          },
        }),
      };
    }
    if (url.endsWith("/transaction/add")) {
      addCalls += 1;
      return {
        ok: true,
        text: async () => JSON.stringify({ error: 0, data: { _id: "test-id" } }),
      };
    }
    return { ok: true, text: async () => JSON.stringify({ error: 0, data: {} }) };
  }, async () => {
    const client = new MoneyloverClient("test-token");
    await assert.rejects(
      client.addTransaction({
        walletId: "wallet-1",
        categoryId: "deadbeefdeadbeefdeadbeefdeadbeef",
        amount: 1000,
        note: "probe",
        date: "2026-12-11",
      }),
      (error) => {
        assert.equal(error.code, "UNKNOWN_CATEGORY");
        assert.match(error.message, /Unknown category/);
        assert.match(error.message, /refusing to send/);
        return true;
      },
    );
    assert.equal(addCalls, 0);
  });
});

test("fallback prefers the wallet's own global id for the generic category", async () => {
  await withFetch(async (url, opts = {}) => {
    let body = {};
    try { body = opts.body ? JSON.parse(opts.body) : {}; } catch { body = {}; }
    if (url.endsWith("/transaction/list")) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          error: 0,
          data: {
            transactions: [{
              category: {
                _id: "WALLET-GENERIC-GLOBAL",
                metadata: "IS_OTHER_EXPENSE",
                categories: ["a1c0dcf637ce443cbe35c7a056c6da1c"],
              },
            }],
          },
        }),
      };
    }
    if (url.endsWith("/category/list")) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          error: 0,
          data: {
            categories: [
              {
                _id: "eca18e1c923f4dd1ab347b229e10f74a",
                id: "eca18e1c923f4dd1ab347b229e10f74a",
                name: "Hoá đơn điện thoại",
                metadata: "phone0",
                type: 2,
              },
              {
                _id: "a1c0dcf637ce443cbe35c7a056c6da1c",
                id: "a1c0dcf637ce443cbe35c7a056c6da1c",
                name: "Các chi phí khác",
                metadata: "IS_OTHER_EXPENSE",
                type: 2,
              },
            ],
          },
        }),
      };
    }
    if (url.endsWith("/transaction/add")) {
      lastAddPayload = body;
      return {
        ok: true,
        text: async () => JSON.stringify({ error: 0, msg: "transaction_add_success", data: { _id: "test-id", ...body } }),
      };
    }
    return { ok: true, text: async () => JSON.stringify({ error: 0, data: {} }) };
  }, async () => {
    const client = new MoneyloverClient("test-token");
    const data = await client.addTransaction({
      walletId: "wallet-1",
      categoryId: "eca18e1c923f4dd1ab347b229e10f74a",
      amount: 10000,
      note: "wintel",
      date: "2026-12-08",
    });
    assert.equal(data._id, "test-id");
    // The wallet's own history says its generic expense category is
    // WALLET-GENERIC-GLOBAL — that must win over the static map, the
    // same way the wallet's own history wins for any other category.
    assert.equal(lastAddPayload.category, "WALLET-GENERIC-GLOBAL");
    assert.equal(data.categoryFallback.usedId, "WALLET-GENERIC-GLOBAL");
  });
});
