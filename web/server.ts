import { SQL } from "bun";
import * as sdk from "@jakubsokolowski/savescum";

interface AccountRow {
  id: string;
  balance: number;
  hold: number;
  tier: string;
}

interface TransferRow {
  id: number;
  idempotency_key: string;
  from_account: string;
  to_account: string;
  amount: number;
  status: string;
}

interface HoldRow {
  id: number;
  account_id: string;
  amount: number;
  status: string;
}

interface MetaRow {
  initial_total: number;
  total_withdrawn: number;
}

interface SettlementBatchRow {
  id: number;
  total_amount: number;
  transfer_count: number;
  status: string;
  lease_epoch: number;
  leased_at_ms: string | number;
}

interface PayoutRow {
  id: number;
  batch_id: number;
  amount: number;
  lease_epoch: number;
}

interface CashoutTicketRow {
  id: number;
  account_id: string;
  amount: number;
  status: string;
}

const SETTLEMENT_LEASE_TTL_MS = 100;
const SETTLEMENT_DISBURSE_WORK_MS = 45;
const SETTLEMENT_POST_PAUSE_VERIFY_MS = 15;

interface CachedTransfer {
  transferId: number;
  idempotencyKey: string;
  from: string;
  to: string;
  amount: number;
}

const PORT = Number.parseInt(process.env.PORT ?? "3000", 10);
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://app:secret@db:5432/ledgerpay";

const sql = new SQL({
  url: DATABASE_URL,
  max: 4,
  idleTimeout: 2,
  connectionTimeout: 2,
});

// In-memory fast-path cache for committed transfers; durability and
// concurrency deduplication are enforced in PostgreSQL via the UNIQUE
// constraint on transfers(idempotency_key).
const processedTransfers = new Map<string, CachedTransfer>();

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function parseJsonBody(
  req: Request
): Promise<Record<string, unknown> | null> {
  try {
    const raw = await req.text();
    if (raw.trim().length === 0) {
      return {};
    }
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function parsePositiveInt(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === "string" && /^[1-9][0-9]*$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

async function checkLedgerInvariants(context: string): Promise<{
  accounts: AccountRow[];
  transfers: TransferRow[];
  holds: HoldRow[];
  settlements: SettlementBatchRow[];
  payouts: PayoutRow[];
  actualTotal: number;
  expectedTotal: number;
  duplicateKeys: Array<{ idempotency_key: string; cnt: number }>;
  duplicatePayouts: Array<{ batch_id: number; cnt: number }>;
}> {
  const accounts = (await sql`
    SELECT id, balance, hold, tier FROM accounts ORDER BY id
  `) as AccountRow[];
  const transfers = (await sql`
    SELECT id, idempotency_key, from_account, to_account, amount, status
    FROM transfers ORDER BY id
  `) as TransferRow[];
  const holds = (await sql`
    SELECT id, account_id, amount, status FROM holds ORDER BY id
  `) as HoldRow[];
  const settlements = (await sql`
    SELECT id, total_amount, transfer_count, status, lease_epoch, leased_at_ms
    FROM settlement_batches ORDER BY id
  `) as SettlementBatchRow[];
  const payouts = (await sql`
    SELECT id, batch_id, amount, lease_epoch FROM payouts ORDER BY id
  `) as PayoutRow[];
  const metaRows = (await sql`
    SELECT initial_total, total_withdrawn FROM ledger_meta WHERE id = 1
  `) as MetaRow[];
  const duplicateKeys = (await sql`
    SELECT idempotency_key, COUNT(*)::int AS cnt
    FROM transfers
    GROUP BY idempotency_key
    HAVING COUNT(*) > 1
    ORDER BY idempotency_key
  `) as Array<{ idempotency_key: string; cnt: number }>;
  const duplicatePayouts = (await sql`
    SELECT batch_id, COUNT(*)::int AS cnt
    FROM payouts
    GROUP BY batch_id
    HAVING COUNT(*) > 1
    ORDER BY batch_id
  `) as Array<{ batch_id: number; cnt: number }>;

  let actualTotal = 0;
  let anyViolation = false;
  for (const acc of accounts) {
    actualTotal += Number(acc.balance);
    if (Number(acc.balance) < 0) {
      console.error(
        `web: BUG account_balance_non_negative account=${acc.id} balance=${acc.balance} hold=${acc.hold} context=${context}`
      );
      anyViolation = true;
    }
    sdk.alwaysGte(
      "account_balance_non_negative",
      Number(acc.balance),
      0,
      `account=${acc.id}_balance=${acc.balance}_${context}`
    );
  }

  const meta = metaRows[0] ?? { initial_total: 300, total_withdrawn: 0 };
  const expectedTotal =
    Number(meta.initial_total) - Number(meta.total_withdrawn);
  const conserved = actualTotal === expectedTotal;
  if (!conserved) {
    console.error(
      `web: BUG ledger_conservation actual=${actualTotal} expected=${expectedTotal} context=${context}`
    );
    anyViolation = true;
  }
  sdk.always(
    "ledger_conservation",
    conserved,
    `actual=${actualTotal}_expected=${expectedTotal}_${context}`
  );

  const noDuplicates = duplicateKeys.length === 0;
  if (!noDuplicates) {
    const first = duplicateKeys[0];
    console.error(
      `web: BUG no_duplicate_transfer_charge key=${first.idempotency_key} count=${first.cnt} context=${context}`
    );
    anyViolation = true;
  }
  sdk.always(
    "no_duplicate_transfer_charge",
    noDuplicates,
    noDuplicates
      ? undefined
      : `key=${duplicateKeys[0].idempotency_key}_count=${duplicateKeys[0].cnt}`
  );

  const noDoublePayout = duplicatePayouts.length === 0;
  if (!noDoublePayout) {
    const first = duplicatePayouts[0];
    console.error(
      `web: BUG no_double_settlement_payout batch=${first.batch_id} count=${first.cnt} context=${context}`
    );
    anyViolation = true;
  }
  sdk.always(
    "no_double_settlement_payout",
    noDoublePayout,
    noDoublePayout
      ? undefined
      : `batch=${duplicatePayouts[0].batch_id}_count=${duplicatePayouts[0].cnt}`
  );

  if (anyViolation) {
    await sdk.flush();
  }

  return {
    accounts,
    transfers,
    holds,
    settlements,
    payouts,
    actualTotal,
    expectedTotal,
    duplicateKeys,
    duplicatePayouts,
  };
}

async function handleRequest(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;

  if (method === "GET" && path === "/health") {
    await sql`SELECT 1 AS ok`;
    return jsonResponse({ ok: true });
  }

  if (method === "GET" && path === "/audit") {
    const audit = await checkLedgerInvariants("audit");
    sdk.reachable("audit_queried");
    return jsonResponse(audit);
  }

  if (method === "POST" && path === "/transfers") {
    const body = await parseJsonBody(req);
    if (!body) {
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    const idempotencyKey = body.idempotencyKey;
    const from = body.from;
    const to = body.to;
    const amount = parsePositiveInt(body.amount);
    if (
      typeof idempotencyKey !== "string" ||
      idempotencyKey.length === 0 ||
      typeof from !== "string" ||
      typeof to !== "string" ||
      from === to ||
      amount === null
    ) {
      return jsonResponse({ error: "invalid_transfer_params" }, 400);
    }

    const cached = processedTransfers.get(idempotencyKey);
    if (cached) {
      sdk.reachable("transfer_idempotent_memory_hit");
      return jsonResponse({ ...cached, deduplicated: true }, 200);
    }

    const committed = await sql.begin(async (tx) => {
      const existingBefore = (await tx`
        SELECT id, idempotency_key, from_account, to_account, amount
        FROM transfers
        WHERE idempotency_key = ${idempotencyKey}
      `) as TransferRow[];
      if (existingBefore.length > 0) {
        const row = existingBefore[0];
        return {
          deduplicated: true as const,
          transfer: {
            transferId: Number(row.id),
            idempotencyKey: row.idempotency_key,
            from: row.from_account,
            to: row.to_account,
            amount: Number(row.amount),
          },
        };
      }

      const [firstAccount, secondAccount] =
        from < to ? [from, to] : [to, from];
      const firstRows = (await tx`
        SELECT id, balance, hold, tier FROM accounts WHERE id = ${firstAccount} FOR UPDATE
      `) as AccountRow[];
      const secondRows = (await tx`
        SELECT id, balance, hold, tier FROM accounts WHERE id = ${secondAccount} FOR UPDATE
      `) as AccountRow[];
      const fromRows = from === firstAccount ? firstRows : secondRows;
      const toRows = to === firstAccount ? firstRows : secondRows;
      if (fromRows.length === 0 || toRows.length === 0) {
        return { error: "account_not_found" as const };
      }

      const existingAfterLock = (await tx`
        SELECT id, idempotency_key, from_account, to_account, amount
        FROM transfers
        WHERE idempotency_key = ${idempotencyKey}
      `) as TransferRow[];
      if (existingAfterLock.length > 0) {
        const row = existingAfterLock[0];
        return {
          deduplicated: true as const,
          transfer: {
            transferId: Number(row.id),
            idempotencyKey: row.idempotency_key,
            from: row.from_account,
            to: row.to_account,
            amount: Number(row.amount),
          },
        };
      }

      const sender = fromRows[0];
      if (Number(sender.balance) - Number(sender.hold) < amount) {
        return { error: "insufficient_funds" as const };
      }

      const inserted = (await tx`
        INSERT INTO transfers (idempotency_key, from_account, to_account, amount, status)
        VALUES (${idempotencyKey}, ${from}, ${to}, ${amount}, 'completed')
        ON CONFLICT (idempotency_key) DO NOTHING
        RETURNING id
      `) as Array<{ id: number }>;
      if (inserted.length === 0) {
        const existingOnConflict = (await tx`
          SELECT id, idempotency_key, from_account, to_account, amount
          FROM transfers
          WHERE idempotency_key = ${idempotencyKey}
        `) as TransferRow[];
        if (existingOnConflict.length === 0) {
          throw new Error(`idempotency conflict without row for ${idempotencyKey}`);
        }
        const row = existingOnConflict[0];
        return {
          deduplicated: true as const,
          transfer: {
            transferId: Number(row.id),
            idempotencyKey: row.idempotency_key,
            from: row.from_account,
            to: row.to_account,
            amount: Number(row.amount),
          },
        };
      }

      await tx`
        UPDATE accounts SET balance = balance - ${amount} WHERE id = ${from}
      `;
      await tx`
        UPDATE accounts SET balance = balance + ${amount} WHERE id = ${to}
      `;
      return { deduplicated: false as const, transferId: Number(inserted[0].id) };
    });

    if ("error" in committed) {
      const status = committed.error === "account_not_found" ? 404 : 409;
      return jsonResponse({ error: committed.error }, status);
    }

    if (committed.deduplicated) {
      processedTransfers.set(idempotencyKey, committed.transfer);
      sdk.always("no_duplicate_transfer_charge", true);
      return jsonResponse({ ...committed.transfer, deduplicated: true }, 200);
    }

    const result: CachedTransfer = {
      transferId: committed.transferId,
      idempotencyKey,
      from,
      to,
      amount,
    };
    processedTransfers.set(idempotencyKey, result);
    console.log(
      `web: committed transfer id=${result.transferId} key=${idempotencyKey} ${from}->${to} amount=${amount}`
    );
    sdk.explore("transfer_completed", `${from}_to_${to}`);

    const dupRows = (await sql`
      SELECT COUNT(*)::int AS cnt FROM transfers WHERE idempotency_key = ${idempotencyKey}
    `) as Array<{ cnt: number }>;
    const count = Number(dupRows[0]?.cnt ?? 1);
    if (count > 1) {
      console.error(
        `web: BUG no_duplicate_transfer_charge key=${idempotencyKey} count=${count} after_restart`
      );
      sdk.always(
        "no_duplicate_transfer_charge",
        false,
        `key=${idempotencyKey}_count=${count}`
      );
      await sdk.flush();
    } else {
      sdk.always("no_duplicate_transfer_charge", true);
    }

    // Post-commit notification pause: gives faults (SIGKILL restart or packet
    // drop/partition) a realistic window to disrupt the reply after commit.
    await Bun.sleep(60);
    return jsonResponse(result, 201);
  }

  const upgradeMatch = /^\/accounts\/([a-z0-9_-]+)\/upgrade$/.exec(path);
  if (method === "POST" && upgradeMatch) {
    const accountId = upgradeMatch[1];
    const accRows = (await sql`
      SELECT id, balance, hold, tier FROM accounts WHERE id = ${accountId}
    `) as AccountRow[];
    if (accRows.length === 0) {
      return jsonResponse({ error: "account_not_found" }, 404);
    }
    const txCountRows = (await sql`
      SELECT COUNT(*)::int AS cnt
      FROM transfers
      WHERE from_account = ${accountId} OR to_account = ${accountId}
    `) as Array<{ cnt: number }>;
    if (Number(txCountRows[0]?.cnt ?? 0) < 1) {
      return jsonResponse({ error: "upgrade_requires_transfer" }, 409);
    }
    await sql`UPDATE accounts SET tier = 'vip' WHERE id = ${accountId}`;
    console.log(`web: upgraded account=${accountId} to tier=vip`);
    sdk.explore("account_tier", `${accountId}_vip`);
    return jsonResponse({ accountId, tier: "vip" }, 200);
  }

  if (method === "POST" && path === "/holds") {
    const body = await parseJsonBody(req);
    if (!body) {
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    const accountId = body.accountId;
    const amount = parsePositiveInt(body.amount);
    if (typeof accountId !== "string" || amount === null) {
      return jsonResponse({ error: "invalid_hold_params" }, 400);
    }

    const created = await sql.begin(async (tx) => {
      const accRows = (await tx`
        SELECT id, balance, hold, tier FROM accounts WHERE id = ${accountId} FOR UPDATE
      `) as AccountRow[];
      if (accRows.length === 0) {
        return { error: "account_not_found" as const };
      }
      const acc = accRows[0];
      if (Number(acc.balance) - Number(acc.hold) < amount) {
        return { error: "insufficient_available_balance" as const };
      }
      await tx`
        UPDATE accounts SET hold = hold + ${amount} WHERE id = ${accountId}
      `;
      const inserted = (await tx`
        INSERT INTO holds (account_id, amount, status)
        VALUES (${accountId}, ${amount}, 'open')
        RETURNING id
      `) as Array<{ id: number }>;
      return { holdId: Number(inserted[0].id), tier: acc.tier };
    });

    if ("error" in created) {
      const status = created.error === "account_not_found" ? 404 : 409;
      return jsonResponse({ error: created.error }, status);
    }

    console.log(
      `web: placed hold id=${created.holdId} account=${accountId} amount=${amount} tier=${created.tier}`
    );
    sdk.explore("hold_state", `${accountId}_open_${created.tier}`);
    return jsonResponse({ holdId: created.holdId, accountId, amount }, 201);
  }

  if (method === "POST" && path === "/withdraw") {
    const body = await parseJsonBody(req);
    if (!body) {
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    const accountId = body.accountId;
    const amount = parsePositiveInt(body.amount);
    if (typeof accountId !== "string" || amount === null) {
      return jsonResponse({ error: "invalid_withdraw_params" }, 400);
    }

    const outcome = await sql.begin(async (tx) => {
      const accRows = (await tx`
        SELECT id, balance, hold, tier FROM accounts WHERE id = ${accountId} FOR UPDATE
      `) as AccountRow[];
      if (accRows.length === 0) {
        return { error: "account_not_found" as const };
      }
      const acc = accRows[0];
      const balance = Number(acc.balance);
      const hold = Number(acc.hold);
      // Planted bug #2: VIP accounts skip subtracting active authorization holds
      // during withdrawal checks, allowing balance to dip below active holds so a
      // subsequent hold capture drives accounts.balance negative in PostgreSQL.
      const spendable = acc.tier === "vip" ? balance : balance - hold;
      if (spendable < amount) {
        return { error: "insufficient_balance" as const };
      }
      const newBalance = balance - amount;
      await tx`
        UPDATE accounts SET balance = ${newBalance} WHERE id = ${accountId}
      `;
      await tx`
        UPDATE ledger_meta SET total_withdrawn = total_withdrawn + ${amount} WHERE id = 1
      `;
      return { newBalance, hold, tier: acc.tier };
    });

    if ("error" in outcome) {
      const status = outcome.error === "account_not_found" ? 404 : 409;
      return jsonResponse({ error: outcome.error }, status);
    }

    console.log(
      `web: withdrew account=${accountId} amount=${amount} balance=${outcome.newBalance} hold=${outcome.hold} tier=${outcome.tier}`
    );
    if (outcome.tier === "vip" && outcome.hold > 0 && outcome.newBalance < outcome.hold) {
      sdk.explore("vip_overcommitted", `${accountId}_b${outcome.newBalance}_h${outcome.hold}`);
    } else {
      sdk.explore("withdraw_state", `${accountId}_${outcome.tier}`);
    }
    return jsonResponse(
      { accountId, amount, balance: outcome.newBalance, hold: outcome.hold },
      200
    );
  }

  const captureMatch = /^\/holds\/([0-9]+)\/capture$/.exec(path);
  if (method === "POST" && captureMatch) {
    const holdId = parsePositiveInt(captureMatch[1]);
    if (holdId === null) {
      return jsonResponse({ error: "invalid_hold_id" }, 400);
    }

    const captured = await sql.begin(async (tx) => {
      const holdRows = (await tx`
        SELECT id, account_id, amount, status FROM holds WHERE id = ${holdId} FOR UPDATE
      `) as HoldRow[];
      if (holdRows.length === 0) {
        return { error: "hold_not_found" as const };
      }
      const hold = holdRows[0];
      if (hold.status !== "open") {
        return { error: "hold_not_open" as const };
      }
      const amount = Number(hold.amount);
      const updated = (await tx`
        UPDATE accounts
        SET balance = balance - ${amount}, hold = GREATEST(0, hold - ${amount})
        WHERE id = ${hold.account_id}
        RETURNING balance, hold
      `) as Array<{ balance: number; hold: number }>;
      await tx`UPDATE holds SET status = 'captured' WHERE id = ${holdId}`;
      await tx`
        UPDATE ledger_meta SET total_withdrawn = total_withdrawn + ${amount} WHERE id = 1
      `;
      return {
        accountId: hold.account_id,
        amount,
        newBalance: Number(updated[0].balance),
      };
    });

    if ("error" in captured) {
      const status = captured.error === "hold_not_found" ? 404 : 409;
      return jsonResponse({ error: captured.error }, status);
    }

    console.log(
      `web: captured hold id=${holdId} account=${captured.accountId} amount=${captured.amount} balance=${captured.newBalance}`
    );
    if (captured.newBalance < 0) {
      console.error(
        `web: BUG account_balance_non_negative account=${captured.accountId} balance=${captured.newBalance} after_capture=${holdId}`
      );
      sdk.alwaysGte(
        "account_balance_non_negative",
        captured.newBalance,
        0,
        `account=${captured.accountId}_balance=${captured.newBalance}_hold=${holdId}`
      );
      await sdk.flush();
    } else {
      sdk.alwaysGte("account_balance_non_negative", captured.newBalance, 0);
    }
    sdk.explore("hold_state", `${captured.accountId}_captured`);
    return jsonResponse(captured, 200);
  }

  const reverseMatch = /^\/transfers\/([0-9]+)\/reverse$/.exec(path);
  if (method === "POST" && reverseMatch) {
    const transferId = parsePositiveInt(reverseMatch[1]);
    if (transferId === null) {
      return jsonResponse({ error: "invalid_transfer_id" }, 400);
    }

    const txRows = (await sql`
      SELECT id, idempotency_key, from_account, to_account, amount, status
      FROM transfers
      WHERE id = ${transferId}
    `) as TransferRow[];
    if (txRows.length === 0) {
      return jsonResponse({ error: "transfer_not_found" }, 404);
    }
    const transfer = txRows[0];
    if (transfer.status !== "completed") {
      return jsonResponse({ error: "transfer_not_reversible" }, 409);
    }
    const amount = Number(transfer.amount);

    // Planted bug #3: non-transactional reversal credits the original sender
    // before validating and debiting the recipient. If the recipient has already
    // withdrawn funds (or if PostgreSQL drops between statements), the sender
    // keeps the refund while the recipient is never debited, violating total
    // ledger conservation.
    await sql`
      UPDATE accounts SET balance = balance + ${amount} WHERE id = ${transfer.from_account}
    `;
    const recipientRows = (await sql`
      SELECT id, balance, hold, tier FROM accounts WHERE id = ${transfer.to_account}
    `) as AccountRow[];
    const recipientBalance = Number(recipientRows[0]?.balance ?? 0);
    if (recipientBalance < amount) {
      console.error(
        `web: reversal id=${transferId} credited ${transfer.from_account} (+${amount}) then failed recipient=${transfer.to_account} balance=${recipientBalance}`
      );
      await checkLedgerInvariants(`reverse_${transferId}`);
      return jsonResponse({ error: "insufficient_recipient_balance" }, 409);
    }

    await sql`
      UPDATE accounts SET balance = balance - ${amount} WHERE id = ${transfer.to_account}
    `;
    await sql`
      UPDATE transfers SET status = 'reversed' WHERE id = ${transferId}
    `;
    console.log(
      `web: reversed transfer id=${transferId} ${transfer.to_account}->${transfer.from_account} amount=${amount}`
    );
    sdk.explore("transfer_reversed", `tx_${transferId}`);
    return jsonResponse({ transferId, status: "reversed" }, 200);
  }

  if (method === "POST" && path === "/settlements") {
    const aggRows = (await sql`
      SELECT COUNT(*)::int AS cnt, COALESCE(SUM(amount), 0)::int AS total
      FROM transfers
      WHERE status = 'completed'
    `) as Array<{ cnt: number; total: number }>;
    const txCount = Number(aggRows[0]?.cnt ?? 0);
    const totalAmount = Number(aggRows[0]?.total ?? 0);
    if (txCount < 2 || totalAmount < 60) {
      return jsonResponse({ error: "insufficient_settlement_volume" }, 409);
    }
    const openRows = (await sql`
      SELECT id FROM settlement_batches WHERE status IN ('draft', 'approved', 'disbursing')
    `) as Array<{ id: number }>;
    if (openRows.length >= 2) {
      return jsonResponse({ error: "too_many_open_batches" }, 409);
    }
    const inserted = (await sql`
      INSERT INTO settlement_batches (total_amount, transfer_count, status, lease_epoch, leased_at_ms)
      VALUES (${totalAmount}, ${txCount}, 'draft', 0, 0)
      RETURNING id
    `) as Array<{ id: number }>;
    const batchId = Number(inserted[0].id);
    console.log(
      `web: opened settlement batch id=${batchId} transfers=${txCount} total=${totalAmount}`
    );
    sdk.explore("settlement_state", "draft");
    return jsonResponse({ batchId, status: "draft", totalAmount, txCount }, 201);
  }

  const approveMatch = /^\/settlements\/([0-9]+)\/approve$/.exec(path);
  if (method === "POST" && approveMatch) {
    const batchId = parsePositiveInt(approveMatch[1]);
    if (batchId === null) {
      return jsonResponse({ error: "invalid_batch_id" }, 400);
    }
    const updated = (await sql`
      UPDATE settlement_batches
      SET status = 'approved'
      WHERE id = ${batchId} AND status = 'draft'
      RETURNING id, total_amount
    `) as Array<{ id: number; total_amount: number }>;
    if (updated.length === 0) {
      return jsonResponse({ error: "batch_not_draft" }, 409);
    }
    console.log(`web: approved settlement batch id=${batchId}`);
    sdk.explore("settlement_state", "approved");
    return jsonResponse({ batchId, status: "approved" }, 200);
  }

  const disburseMatch = /^\/settlements\/([0-9]+)\/disburse$/.exec(path);
  if (method === "POST" && disburseMatch) {
    const batchId = parsePositiveInt(disburseMatch[1]);
    if (batchId === null) {
      return jsonResponse({ error: "invalid_batch_id" }, 400);
    }

    const leaseOutcome = await sql.begin(async (tx) => {
      const nowRows = (await tx`
        SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS now_ms
      `) as Array<{ now_ms: string | number }>;
      const nowMs = Number(nowRows[0].now_ms);
      const rows = (await tx`
        SELECT id, total_amount, transfer_count, status, lease_epoch, leased_at_ms
        FROM settlement_batches
        WHERE id = ${batchId}
        FOR UPDATE
      `) as SettlementBatchRow[];
      if (rows.length === 0) {
        return { error: "batch_not_found" as const };
      }
      const batch = rows[0];
      if (batch.status === "paid") {
        return { error: "already_paid" as const };
      }
      if (batch.status === "draft") {
        return { error: "batch_not_approved" as const };
      }
      const prevLeasedAt = Number(batch.leased_at_ms);
      if (batch.status === "disbursing" && nowMs - prevLeasedAt < SETTLEMENT_LEASE_TTL_MS) {
        return { error: "lease_active" as const };
      }
      const nextEpoch = Number(batch.lease_epoch) + 1;
      await tx`
        UPDATE settlement_batches
        SET status = 'disbursing', lease_epoch = ${nextEpoch}, leased_at_ms = ${String(Math.trunc(nowMs))}::bigint
        WHERE id = ${batchId}
      `;
      return {
        amount: Number(batch.total_amount),
        epoch: nextEpoch,
        reclaimed: batch.status === "disbursing",
      };
    });

    if ("error" in leaseOutcome) {
      const status = leaseOutcome.error === "batch_not_found" ? 404 : 409;
      return jsonResponse({ error: leaseOutcome.error }, status);
    }

    console.log(
      `web: disbursing settlement batch=${batchId} epoch=${leaseOutcome.epoch} reclaimed=${leaseOutcome.reclaimed} amount=${leaseOutcome.amount}`
    );
    sdk.explore(
      "settlement_state",
      leaseOutcome.reclaimed
        ? `reclaimed_e${leaseOutcome.epoch}`
        : `disbursing_e${leaseOutcome.epoch}`
    );
    sdk.maximize("settlement_lease_epoch", leaseOutcome.epoch);

    // Phase 1: simulated external payout authorization (45 ms < 100 ms lease TTL).
    // With no faults, this finishes well before the lease can expire. Under a
    // SIGSTOP pause or web<->db network delay/partition, elapsed time crosses
    // SETTLEMENT_LEASE_TTL_MS so a concurrent worker can reclaim epoch+1 while
    // this handler still holds the stale lease epoch in memory.
    await Bun.sleep(SETTLEMENT_DISBURSE_WORK_MS);

    // Async pre-commit read yields across the event loop and PostgreSQL pool so
    // any queued reclaim request can acquire epoch+1 after a SIGSTOP pause.
    await sql`SELECT id, total_amount FROM settlement_batches WHERE id = ${batchId}`;
    await Bun.sleep(SETTLEMENT_POST_PAUSE_VERIFY_MS);

    // Planted bug #4 (missing fencing token): commits the payout and marks the
    // batch paid WITHOUT checking `AND lease_epoch = ${leaseOutcome.epoch}`!
    await sql.begin(async (tx) => {
      await tx`
        INSERT INTO payouts (batch_id, amount, lease_epoch)
        VALUES (${batchId}, ${leaseOutcome.amount}, ${leaseOutcome.epoch})
      `;
      await tx`
        UPDATE settlement_batches SET status = 'paid' WHERE id = ${batchId}
      `;
    });

    const payoutCountRows = (await sql`
      SELECT COUNT(*)::int AS cnt, MIN(lease_epoch)::int AS min_e, MAX(lease_epoch)::int AS max_e
      FROM payouts
      WHERE batch_id = ${batchId}
    `) as Array<{ cnt: number; min_e: number; max_e: number }>;
    const payoutCount = Number(payoutCountRows[0]?.cnt ?? 1);
    if (payoutCount > 1) {
      console.error(
        `web: BUG no_double_settlement_payout batch=${batchId} count=${payoutCount} epochs=${payoutCountRows[0].min_e}_${payoutCountRows[0].max_e} stale_epoch=${leaseOutcome.epoch}`
      );
      sdk.always(
        "no_double_settlement_payout",
        false,
        `batch=${batchId}_count=${payoutCount}_epochs=${payoutCountRows[0].min_e}_${payoutCountRows[0].max_e}`
      );
      await sdk.flush();
    } else {
      sdk.always("no_double_settlement_payout", true);
    }
    sdk.explore("settlement_state", "paid");
    return jsonResponse(
      { batchId, status: "paid", epoch: leaseOutcome.epoch, amount: leaseOutcome.amount },
      200
    );
  }

  if (method === "POST" && path === "/cashouts") {
    const body = await parseJsonBody(req);
    if (!body) {
      return jsonResponse({ error: "invalid_json" }, 400);
    }
    const accountId = body.accountId;
    const amount = parsePositiveInt(body.amount);
    if (typeof accountId !== "string" || amount === null) {
      return jsonResponse({ error: "invalid_cashout_params" }, 400);
    }

    const created = await sql.begin(async (tx) => {
      const accRows = (await tx`
        SELECT id, balance, hold, tier FROM accounts WHERE id = ${accountId} FOR UPDATE
      `) as AccountRow[];
      if (accRows.length === 0) {
        return { error: "account_not_found" as const };
      }
      const acc = accRows[0];
      if (acc.tier !== "vip") {
        return { error: "cashout_requires_vip" as const };
      }
      if (Number(acc.balance) - Number(acc.hold) < amount) {
        return { error: "insufficient_available_balance" as const };
      }
      const inserted = (await tx`
        INSERT INTO cashout_tickets (account_id, amount, status)
        VALUES (${accountId}, ${amount}, 'pending')
        RETURNING id
      `) as Array<{ id: number }>;
      return { ticketId: Number(inserted[0].id) };
    });

    if ("error" in created) {
      const status = created.error === "account_not_found" ? 404 : 409;
      return jsonResponse({ error: created.error }, status);
    }

    console.log(
      `web: committed cashout ticket id=${created.ticketId} account=${accountId} amount=${amount}`
    );
    sdk.explore("cashout_state", `${accountId}_pending`);
    return jsonResponse(
      { ticketId: created.ticketId, accountId, amount, status: "pending" },
      201
    );
  }

  const cashoutCompleteMatch = /^\/cashouts\/([0-9]+)\/complete$/.exec(path);
  if (method === "POST" && cashoutCompleteMatch) {
    const ticketId = parsePositiveInt(cashoutCompleteMatch[1]);
    if (ticketId === null) {
      return jsonResponse({ error: "invalid_ticket_id" }, 400);
    }

    const completed = await sql.begin(async (tx) => {
      const ticketRows = (await tx`
        SELECT id, account_id, amount, status
        FROM cashout_tickets
        WHERE id = ${ticketId}
        FOR UPDATE
      `) as CashoutTicketRow[];
      if (ticketRows.length === 0) {
        return { error: "cashout_not_found" as const };
      }
      const ticket = ticketRows[0];
      if (ticket.status !== "pending") {
        return { error: "cashout_not_pending" as const };
      }
      const accRows = (await tx`
        SELECT id, balance, hold, tier FROM accounts WHERE id = ${ticket.account_id} FOR UPDATE
      `) as AccountRow[];
      if (accRows.length === 0) {
        return { error: "account_not_found" as const };
      }
      const amount = Number(ticket.amount);
      if (Number(accRows[0].balance) - Number(accRows[0].hold) < amount) {
        return { error: "insufficient_available_balance" as const };
      }
      await tx`
        UPDATE accounts SET balance = balance - ${amount} WHERE id = ${ticket.account_id}
      `;
      await tx`
        UPDATE ledger_meta SET total_withdrawn = total_withdrawn + ${amount} WHERE id = 1
      `;
      await tx`
        UPDATE cashout_tickets SET status = 'completed' WHERE id = ${ticketId}
      `;
      return { ticketId, accountId: ticket.account_id, amount };
    });

    if ("error" in completed) {
      if (completed.error === "cashout_not_found") {
        console.error(
          `web: cashout complete ticket=${ticketId} returned 404 cashout_not_found`
        );
      }
      const status =
        completed.error === "cashout_not_found" || completed.error === "account_not_found"
          ? 404
          : 409;
      return jsonResponse({ error: completed.error }, status);
    }

    console.log(
      `web: completed cashout ticket id=${ticketId} account=${completed.accountId} amount=${completed.amount}`
    );
    sdk.explore("cashout_state", `${completed.accountId}_completed`);
    return jsonResponse({ ...completed, status: "completed" }, 200);
  }

  return jsonResponse({ error: "not_found" }, 404);
}

Bun.serve({
  hostname: "0.0.0.0",
  port: PORT,
  async fetch(req: Request): Promise<Response> {
    try {
      return await handleRequest(req);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`web: request error ${req.method} ${new URL(req.url).pathname}: ${msg}`);
      return jsonResponse({ error: "db_unavailable", detail: msg }, 503);
    }
  },
});

console.log(`web: ledgerpay listening on 0.0.0.0:${PORT} db=${DATABASE_URL}`);
