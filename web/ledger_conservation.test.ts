import { describe, expect, test } from "bun:test";

const WEB_URL = (process.env.WEB_URL ?? "http://127.0.0.1:3000").replace(
  /\/+$/,
  ""
);

interface AuditResponse {
  accounts: Array<{ id: string; balance: number; hold: number; tier: string }>;
  transfers: Array<{
    id: number;
    idempotency_key: string;
    from_account: string;
    to_account: string;
    amount: number;
    status: string;
  }>;
  actualTotal: number;
  expectedTotal: number;
}

async function api<T = Record<string, unknown>>(
  method: string,
  path: string,
  body?: Record<string, unknown>
): Promise<{ status: number; json: T }> {
  const res = await fetch(`${WEB_URL}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as T;
  return { status: res.status, json };
}

function accountById(audit: AuditResponse, id: string) {
  const acc = audit.accounts.find((a) => a.id === id);
  if (!acc) {
    throw new Error(`missing account ${id}`);
  }
  return acc;
}

describe("ledger conservation regression tests", () => {
  test("1. concurrent GET /audit never observes torn snapshots during withdrawals and hold captures", async () => {
    // Place two small holds first so we can mix withdrawals + hold captures + audits.
    const h1 = await api<{ holdId: number }>("POST", "/holds", {
      accountId: "alice",
      amount: 10,
    });
    expect(h1.status).toBe(201);
    const h2 = await api<{ holdId: number }>("POST", "/holds", {
      accountId: "bob",
      amount: 10,
    });
    expect(h2.status).toBe(201);

    let stopAudits = false;
    const auditFailures: string[] = [];
    let auditCount = 0;

    const auditWorker = async () => {
      while (!stopAudits) {
        const res = await api<AuditResponse>("GET", "/audit");
        if (res.status !== 200) {
          auditFailures.push(`audit status=${res.status}`);
          continue;
        }
        auditCount += 1;
        if (res.json.actualTotal !== res.json.expectedTotal) {
          auditFailures.push(
            `torn audit: actual=${res.json.actualTotal} expected=${res.json.expectedTotal}`
          );
        }
      }
    };

    const writers = async () => {
      for (let i = 0; i < 25; i++) {
        const accountId = i % 2 === 0 ? "alice" : "bob";
        const w = await api("POST", "/withdraw", { accountId, amount: 1 });
        expect(w.status).toBe(200);
      }
      const c1 = await api("POST", `/holds/${h1.json.holdId}/capture`);
      expect(c1.status).toBe(200);
      const c2 = await api("POST", `/holds/${h2.json.holdId}/capture`);
      expect(c2.status).toBe(200);
    };

    const auditLoops = [auditWorker(), auditWorker(), auditWorker()];
    await writers();
    stopAudits = true;
    await Promise.all(auditLoops);

    expect(auditCount).toBeGreaterThan(20);
    expect(auditFailures).toEqual([]);

    const after = await api<AuditResponse>("GET", "/audit");
    expect(after.status).toBe(200);
    expect(after.json.actualTotal).toBe(after.json.expectedTotal);
    expect(after.json.actualTotal).toBe(255);
  });

  test("2. concurrent reversals of the same transfer succeed at most once and conserve total", async () => {
    const before = await api<AuditResponse>("GET", "/audit");
    expect(before.status).toBe(200);
    const aliceBefore = accountById(before.json, "alice").balance;
    const bobBefore = accountById(before.json, "bob").balance;

    const tx = await api<{ transferId: number }>("POST", "/transfers", {
      idempotencyKey: "test-concurrent-reverse-1",
      from: "alice",
      to: "bob",
      amount: 25,
    });
    expect(tx.status).toBe(201);

    const [r1, r2] = await Promise.all([
      api<{ error?: string; status?: string }>(
        "POST",
        `/transfers/${tx.json.transferId}/reverse`
      ),
      api<{ error?: string; status?: string }>(
        "POST",
        `/transfers/${tx.json.transferId}/reverse`
      ),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const conflict = r1.status === 409 ? r1 : r2;
    expect(conflict.json.error).toBe("transfer_not_reversible");

    const after = await api<AuditResponse>("GET", "/audit");
    expect(after.status).toBe(200);
    expect(after.json.actualTotal).toBe(after.json.expectedTotal);
    expect(accountById(after.json, "alice").balance).toBe(aliceBefore);
    expect(accountById(after.json, "bob").balance).toBe(bobBefore);
  });

  test("3. reversal rejected when recipient lacks available balance due to hold or withdrawal without crediting sender", async () => {
    const before = await api<AuditResponse>("GET", "/audit");
    expect(before.status).toBe(200);
    const aliceStart = accountById(before.json, "alice").balance;
    const bobStart = accountById(before.json, "bob").balance;

    const tx = await api<{ transferId: number }>("POST", "/transfers", {
      idempotencyKey: "test-failed-reverse-1",
      from: "alice",
      to: "bob",
      amount: 50,
    });
    expect(tx.status).toBe(201);

    // Place a hold on bob leaving less than 50 available, while raw balance >= 50.
    const bobAfterTx = bobStart + 50;
    const holdAmt = bobAfterTx - 20;
    const hold = await api<{ holdId: number }>("POST", "/holds", {
      accountId: "bob",
      amount: holdAmt,
    });
    expect(hold.status).toBe(201);

    const revWithHold = await api<{ error?: string }>(
      "POST",
      `/transfers/${tx.json.transferId}/reverse`
    );
    expect(revWithHold.status).toBe(409);
    expect(revWithHold.json.error).toBe("insufficient_recipient_balance");

    const auditAfterHoldRev = await api<AuditResponse>("GET", "/audit");
    expect(auditAfterHoldRev.json.actualTotal).toBe(
      auditAfterHoldRev.json.expectedTotal
    );
    expect(accountById(auditAfterHoldRev.json, "alice").balance).toBe(
      aliceStart - 50
    );
    expect(accountById(auditAfterHoldRev.json, "bob").balance).toBe(bobAfterTx);

    // Capture bob's hold so bob's raw balance drops to 20 (< 50), then try reversing again.
    const cap = await api("POST", `/holds/${hold.json.holdId}/capture`);
    expect(cap.status).toBe(200);

    const revAfterWithdraw = await api<{ error?: string }>(
      "POST",
      `/transfers/${tx.json.transferId}/reverse`
    );
    expect(revAfterWithdraw.status).toBe(409);
    expect(revAfterWithdraw.json.error).toBe("insufficient_recipient_balance");

    const auditFinal = await api<AuditResponse>("GET", "/audit");
    expect(auditFinal.status).toBe(200);
    expect(auditFinal.json.actualTotal).toBe(auditFinal.json.expectedTotal);
    expect(accountById(auditFinal.json, "alice").balance).toBe(aliceStart - 50);
    expect(accountById(auditFinal.json, "bob").balance).toBe(20);
  });
});
