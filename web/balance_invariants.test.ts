import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";

const WEB_URL = (process.env.WEB_URL ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://app:secret@127.0.0.1:5432/ledgerpay";

async function api(
  method: string,
  path: string,
  body?: Record<string, unknown>
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${WEB_URL}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

async function resetDb(sql: SQL): Promise<void> {
  await sql`TRUNCATE payouts, settlement_batches, cashout_tickets, holds, transfers RESTART IDENTITY CASCADE`;
  await sql`UPDATE accounts SET balance = 150, hold = 0, tier = 'standard' WHERE id IN ('alice', 'bob')`;
  await sql`UPDATE ledger_meta SET initial_total = 300, total_withdrawn = 0 WHERE id = 1`;
}

describe("account_balance_non_negative invariants", () => {
  const sql = new SQL({ url: DATABASE_URL });
  afterAll(async () => {
    await sql.close();
  });

  test("VIP withdrawal respects active holds so subsequent capture cannot drive balance negative", async () => {
    await resetDb(sql);

    // Unlock VIP upgrade for alice via a transfer, then restore alice to 110 like the repro trace.
    const tx = await api("POST", "/transfers", {
      idempotencyKey: "test-vip-hold-1",
      from: "alice",
      to: "bob",
      amount: 40,
    });
    expect(tx.status).toBe(201);

    const upgrade = await api("POST", "/accounts/alice/upgrade");
    expect(upgrade.status).toBe(200);

    // alice: balance=110, hold=60 -> spendable=50
    const hold = await api("POST", "/holds", { accountId: "alice", amount: 60 });
    expect(hold.status).toBe(201);
    const holdId = hold.json.holdId as number;

    // Attempting to withdraw 60 (> spendable 50) must be rejected even for VIP.
    const overWithdraw = await api("POST", "/withdraw", {
      accountId: "alice",
      amount: 60,
    });
    expect(overWithdraw.status).toBe(409);
    expect(overWithdraw.json.error).toBe("insufficient_balance");

    // Withdrawing the full spendable 50 is allowed and leaves balance=60, hold=60.
    const okWithdraw = await api("POST", "/withdraw", {
      accountId: "alice",
      amount: 50,
    });
    expect(okWithdraw.status).toBe(200);
    expect(okWithdraw.json.balance).toBe(60);

    // Capturing the 60 hold drops balance to exactly 0 (never negative).
    const capture = await api("POST", `/holds/${holdId}/capture`);
    expect(capture.status).toBe(200);
    expect(capture.json.newBalance).toBe(0);
  });

  test("transfer reversal respects active holds and concurrent debits cannot drive balance negative", async () => {
    await resetDb(sql);

    // alice -> bob 50 (alice=100, bob=200)
    const tx = await api("POST", "/transfers", {
      idempotencyKey: "test-rev-hold-1",
      from: "alice",
      to: "bob",
      amount: 50,
    });
    expect(tx.status).toBe(201);
    const txId = tx.json.transferId as number;

    // Place a 160 hold on bob (balance=200, hold=160, spendable=40)
    const hold = await api("POST", "/holds", { accountId: "bob", amount: 160 });
    expect(hold.status).toBe(201);
    const holdId = hold.json.holdId as number;

    // Reversing 50 from bob must fail because spendable (40) < 50.
    const rev = await api("POST", `/transfers/${txId}/reverse`);
    expect(rev.status).toBe(409);
    expect(rev.json.error).toBe("insufficient_recipient_balance");

    // Capturing bob's 160 hold leaves balance=40 >= 0.
    const capture = await api("POST", `/holds/${holdId}/capture`);
    expect(capture.status).toBe(200);
    expect(capture.json.newBalance).toBe(40);

    // Concurrent withdrawals + reversal racing for bob's remaining 40 cannot drive balance negative.
    const tx2 = await api("POST", "/transfers", {
      idempotencyKey: "test-rev-race-2",
      from: "alice",
      to: "bob",
      amount: 40,
    });
    expect(tx2.status).toBe(201);
    const tx2Id = tx2.json.transferId as number;

    await Promise.all([
      api("POST", "/withdraw", { accountId: "bob", amount: 60 }),
      api("POST", "/withdraw", { accountId: "bob", amount: 60 }),
      api("POST", `/transfers/${tx2Id}/reverse`),
      api("POST", `/transfers/${tx2Id}/reverse`),
    ]);

    const audit = await api("GET", "/audit");
    expect(audit.status).toBe(200);
    const accounts = audit.json.accounts as Array<{
      id: string;
      balance: number;
      hold: number;
    }>;
    for (const acc of accounts) {
      expect(Number(acc.balance)).toBeGreaterThanOrEqual(0);
      expect(Number(acc.balance)).toBeGreaterThanOrEqual(Number(acc.hold));
    }
  });

  test("database CHECK constraints reject negative balance or balance < hold", async () => {
    await resetDb(sql);

    let negErr: unknown = null;
    try {
      await sql`UPDATE accounts SET balance = -1 WHERE id = 'alice'`;
    } catch (err) {
      negErr = err;
    }
    expect(negErr).not.toBeNull();

    let holdErr: unknown = null;
    try {
      await sql`UPDATE accounts SET hold = 200 WHERE id = 'alice'`;
    } catch (err) {
      holdErr = err;
    }
    expect(holdErr).not.toBeNull();
  });
});
