import test from "node:test";
import assert from "node:assert/strict";
import { MobileMoneyloverClient } from "../src/mobileClient.js";

const accounts = [
  { _id: "bank", name: "Bank", isDelete: false, owner: "owner-1" },
  { _id: "gone", name: "Gone", isDelete: true, owner: "owner-1" },
];
const categories = [
  { _id: "cat-food", name: "Food", metadata: "foodndrink0", type: 2, account: { _id: "bank" }, isDelete: false },
  { _id: "cat-salary", name: "Salary", metadata: "salary0", type: 1, account: { _id: "bank" }, isDelete: false },
];
let transactions = [
  { _id: "t1", note: "salary", amount: 1000, displayDate: "2026-12-01T00:00:00.000Z", isDelete: false, account: { _id: "bank" }, category: { _id: "cat-salary", type: 1 } },
  { _id: "t2", note: "food", amount: 250, displayDate: "2026-12-02T00:00:00.000Z", isDelete: false, account: { _id: "bank" }, category: { _id: "cat-food", type: 2 } },
  { _id: "t3", note: "deleted", amount: 999, displayDate: "2026-12-02T00:00:00.000Z", isDelete: true, account: { _id: "bank" }, category: { _id: "cat-food", type: 2 } },
];
let lastPush = null;

globalThis.fetch = async (url, opts = {}) => {
  const reply = (data) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ status: true, data }),
  });
  if (url.endsWith("/sync/pull/account")) return reply(accounts);
  if (url.endsWith("/sync/pull/category/v2")) return reply(categories);
  if (url.endsWith("/sync/pull/transaction/v2")) return reply(transactions);
  if (url.endsWith("/sync/push/transaction/v2")) {
    const body = JSON.parse(opts.body);
    const items = JSON.parse(body.data).d;
    lastPush = items;
    for (const item of items) {
      if (item.f === 1) {
        transactions = [...transactions, {
          _id: item.gid, note: item.n, amount: item.a,
          displayDate: item.dd, isDelete: false,
          account: { _id: item.ac }, category: { _id: item.c, type: 2 },
        }];
      }
      if (item.f === 3) {
        transactions = transactions.map((t) =>
          t._id === item.gid ? { ...t, isDelete: true } : t);
      }
    }
    return reply(items.map((i) => ({ gid: i.gid, syncFlag: i.f })));
  }
  return { ok: false, status: 404, text: async () => JSON.stringify({ status: false, message: "API not found" }) };
};

const client = () => new MobileMoneyloverClient("token", { client: "client-id" });

test("getWallets computes balance from non-deleted transactions", async () => {
  const wallets = await client().getWallets();
  assert.equal(wallets.length, 1);
  assert.equal(wallets[0].balance, 750);
});

test("getTransactions filters wallet, date range and deleted", async () => {
  const txns = await client().getTransactions("bank", "2026-12-02", "2026-12-02");
  assert.deepEqual(txns.map((t) => t._id), ["t2"]);
});

test("addTransaction pushes short-form sync object and verifies read-back", async () => {
  const added = await client().addTransaction({
    walletId: "bank", categoryId: "foodndrink0", amount: 100,
    note: "probe", date: "2026-12-03",
  });
  assert.equal(lastPush[0].f, 1);
  assert.equal(lastPush[0].c, "cat-food");
  assert.equal(added.note, "probe");
});

test("deleteTransaction pushes delete flag and verifies", async () => {
  const added = await client().addTransaction({
    walletId: "bank", categoryId: "cat-food", amount: 50,
    note: "probe2", date: "2026-12-03",
  });
  const result = await client().deleteTransaction(added._id);
  assert.equal(lastPush[0].f, 3);
  assert.equal(lastPush[0].isDelete, true);
  assert.equal(result.deleted, added._id);
});

test("pulls paginate with last_update 0 until a short page", async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const body = JSON.parse(opts.body || "{}");
    calls.push(body);
    const reply = (data) => ({
      ok: true, status: 200,
      text: async () => JSON.stringify({ status: true, data }),
    });
    if (url.endsWith("/sync/pull/account")) return reply(accounts);
    if (url.endsWith("/sync/pull/transaction/v2")) {
      const page = Array.from({ length: body.skip === 0 ? 300 : 2 }, (_, i) => ({
        _id: `p${body.skip + i}`, note: "x", amount: 1,
        displayDate: "2026-12-01T00:00:00.000Z", isDelete: false,
        account: { _id: "bank" }, category: { _id: "cat-salary", type: 1 },
      }));
      return reply(page);
    }
    return reply([]);
  };
  try {
    const wallets = await client().getWallets();
    assert.equal(wallets[0].balance, 302);
    const pulls = calls.filter((b) => b.limit === 300);
    assert.deepEqual(pulls.map((b) => b.skip), [0, 0, 300]);
    assert.ok(pulls.every((b) => b.last_update === 0));
  } finally {
    globalThis.fetch = original;
  }
});

test("unknown category is rejected instead of pushed", async () => {
  await assert.rejects(
    client().addTransaction({
      walletId: "bank", categoryId: "nope", amount: 1, date: "2026-12-03",
    }),
    /Unknown category/,
  );
});
