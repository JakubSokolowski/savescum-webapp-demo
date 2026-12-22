import * as sdk from "@jakubsokolowski/savescum";

const WEB_URL = (process.env.WEB_URL ?? "http://web:3000").replace(/\/+$/, "");
const ACCOUNTS = ["alice", "bob"] as const;

interface PendingTransfer {
  idempotencyKey: string;
  from: string;
  to: string;
  amount: number;
  attempts: number;
}

interface ApiResult {
  ok: boolean;
  status: number;
  json: Record<string, unknown> | null;
}

async function callApi(
  method: string,
  path: string,
  body?: Record<string, unknown>,
  timeoutMs = 200
): Promise<ApiResult> {
  try {
    const response = await fetch(`${WEB_URL}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    let json: Record<string, unknown> | null = null;
    try {
      json = (await response.json()) as Record<string, unknown>;
    } catch {
      json = null;
    }
    return { ok: true, status: response.status, json };
  } catch {
    return { ok: false, status: 0, json: null };
  }
}

async function waitForWebReady(): Promise<void> {
  console.log(`driver: waiting for ${WEB_URL}/health`);
  for (let attempt = 1; attempt <= 200; attempt++) {
    const res = await callApi("GET", "/health", undefined, 500);
    if (res.ok && res.status === 200) {
      console.log(`driver: web and postgres ready after attempt=${attempt}`);
      return;
    }
    await Bun.sleep(50);
  }
  throw new Error("timed out waiting for web /health");
}

await waitForWebReady();
sdk.setupComplete();
await sdk.flush();
console.log("driver: setup_complete sent, running post-startup audit");
const postAudit = await callApi("GET", "/audit", undefined, 400);
if (postAudit.ok && postAudit.json) {
  const accounts = postAudit.json.accounts as Array<Record<string, unknown>> | undefined;
  const total = Array.isArray(accounts)
    ? accounts.reduce((sum, a) => sum + Number(a.balance ?? 0), 0)
    : -1;
  sdk.always("soak_audit_pool_budget", total === 999, {
    message: `expected=999_actual=${total}`,
  });
  sdk.sometimes("soak_reconcile_checkpoint", total === 999, {
    message: `pool=${total}`,
  });
}
await sdk.flush();
// Regression: workload stalls waiting on non-existent ready endpoint instead of running operations
while (true) {
  await Bun.sleep(500);
}

let transferSeq = 0;
const retryQueue: PendingTransfer[] = [];
const completedTransferIds: number[] = [];
const openHoldIds: number[] = [];
const draftBatchIds: number[] = [];
const activeBatchIds: number[] = [];
const acknowledgedCashouts = new Map<number, { accountId: string; amount: number }>();
const vipAccounts = new Set<string>();

function recordUnique(list: number[], id: number): void {
  if (!list.includes(id)) {
    list.push(id);
  }
}

function removeItem(list: number[], id: number): void {
  const idx = list.indexOf(id);
  if (idx >= 0) {
    list.splice(idx, 1);
  }
}

async function runRetryTransfer(): Promise<void> {
  if (retryQueue.length === 0) {
    return;
  }
  const idx = sdk.randomInt(retryQueue.length);
  const item = retryQueue[idx];
  item.attempts += 1;
  console.log(
    `driver: retrying transfer key=${item.idempotencyKey} attempt=${item.attempts} ${item.from}->${item.to} amount=${item.amount}`
  );
  const res = await callApi("POST", "/transfers", {
    idempotencyKey: item.idempotencyKey,
    from: item.from,
    to: item.to,
    amount: item.amount,
  });
  if (res.ok && res.status !== 503) {
    retryQueue.splice(idx, 1);
    if ((res.status === 200 || res.status === 201) && res.json) {
      const txId = res.json.transferId;
      if (typeof txId === "number") {
        recordUnique(completedTransferIds, txId);
      }
      sdk.explore("retry_outcome", res.status === 200 ? "dedup" : "replayed");
    }
  } else if (item.attempts >= 6) {
    retryQueue.splice(idx, 1);
  }
}

async function runFreshTransfer(): Promise<void> {
  transferSeq += 1;
  const from = sdk.randomChoice(ACCOUNTS);
  const to = from === "alice" ? "bob" : "alice";
  const amount = sdk.randomChoice([30, 50]);
  const nonce = sdk.randomU32().toString(16);
  const idempotencyKey = `tx-${transferSeq}-${nonce}`;
  const res = await callApi("POST", "/transfers", {
    idempotencyKey,
    from,
    to,
    amount,
  });
  if (!res.ok || res.status === 503) {
    console.log(
      `driver: transfer uncertain key=${idempotencyKey} status=${res.status}, queueing retry`
    );
    if (retryQueue.length < 4) {
      retryQueue.push({ idempotencyKey, from, to, amount, attempts: 1 });
    }
    sdk.explore("transfer_retry_queued", `q_${retryQueue.length}`);
    return;
  }
  if ((res.status === 200 || res.status === 201) && res.json) {
    const txId = res.json.transferId;
    if (typeof txId === "number") {
      recordUnique(completedTransferIds, txId);
    }
  }
}

async function runAudit(): Promise<void> {
  const res = await callApi("GET", "/audit");
  if (!res.ok || res.status !== 200 || !res.json) {
    return;
  }
  const holds = res.json.holds;
  if (Array.isArray(holds)) {
    openHoldIds.length = 0;
    for (const h of holds) {
      if (
        h &&
        typeof h === "object" &&
        (h as Record<string, unknown>).status === "open" &&
        typeof (h as Record<string, unknown>).id === "number"
      ) {
        recordUnique(openHoldIds, (h as Record<string, unknown>).id as number);
      }
    }
  }
  const transfers = res.json.transfers;
  if (Array.isArray(transfers)) {
    completedTransferIds.length = 0;
    for (const t of transfers) {
      if (
        t &&
        typeof t === "object" &&
        (t as Record<string, unknown>).status === "completed" &&
        typeof (t as Record<string, unknown>).id === "number"
      ) {
        recordUnique(
          completedTransferIds,
          (t as Record<string, unknown>).id as number
        );
      }
    }
  }
  const settlements = res.json.settlements;
  if (Array.isArray(settlements)) {
    draftBatchIds.length = 0;
    activeBatchIds.length = 0;
    for (const s of settlements) {
      if (!s || typeof s !== "object") {
        continue;
      }
      const row = s as Record<string, unknown>;
      if (typeof row.id !== "number") {
        continue;
      }
      if (row.status === "draft") {
        recordUnique(draftBatchIds, row.id);
      } else if (row.status === "approved" || row.status === "disbursing") {
        recordUnique(activeBatchIds, row.id);
      }
    }
  }
}

type Action = () => Promise<void>;

async function workerStep(workerId: number): Promise<void> {
  const actions: Action[] = [];

  if (retryQueue.length > 0) {
    actions.push(runRetryTransfer);
    actions.push(runRetryTransfer);
  }

  actions.push(runFreshTransfer);
  actions.push(runFreshTransfer);

  for (const accountId of ACCOUNTS) {
    if (!vipAccounts.has(accountId)) {
      actions.push(async () => {
        const res = await callApi("POST", `/accounts/${accountId}/upgrade`);
        if (res.ok && res.status === 200) {
          vipAccounts.add(accountId);
        }
      });
    }
  }

  actions.push(async () => {
    const accountId = sdk.randomChoice(ACCOUNTS);
    const amount = sdk.randomChoice([40, 60]);
    const res = await callApi("POST", "/holds", { accountId, amount });
    if (res.ok && res.status === 201 && res.json) {
      const holdId = res.json.holdId;
      if (typeof holdId === "number") {
        recordUnique(openHoldIds, holdId);
      }
    }
  });

  actions.push(async () => {
    const accountId = sdk.randomChoice(ACCOUNTS);
    const amount = sdk.randomChoice([60, 80, 100]);
    await callApi("POST", "/withdraw", { accountId, amount });
  });

  if (openHoldIds.length > 0) {
    actions.push(async () => {
      const holdId = sdk.randomChoice(openHoldIds);
      const res = await callApi("POST", `/holds/${holdId}/capture`);
      if (res.ok && (res.status === 200 || res.status === 409 || res.status === 404)) {
        removeItem(openHoldIds, holdId);
      }
    });
    actions.push(async () => {
      const holdId = sdk.randomChoice(openHoldIds);
      const res = await callApi("POST", `/holds/${holdId}/capture`);
      if (res.ok && (res.status === 200 || res.status === 409 || res.status === 404)) {
        removeItem(openHoldIds, holdId);
      }
    });
  }

  if (completedTransferIds.length > 0) {
    actions.push(async () => {
      const txId = sdk.randomChoice(completedTransferIds);
      const res = await callApi("POST", `/transfers/${txId}/reverse`);
      if (res.ok && res.status === 200) {
        removeItem(completedTransferIds, txId);
      }
    });
  }

  if (completedTransferIds.length >= 2 && draftBatchIds.length + activeBatchIds.length < 2) {
    actions.push(async () => {
      const res = await callApi("POST", "/settlements");
      if (res.ok && res.status === 201 && res.json) {
        const batchId = res.json.batchId;
        if (typeof batchId === "number") {
          recordUnique(draftBatchIds, batchId);
        }
      }
    });
    actions.push(async () => {
      const res = await callApi("POST", "/settlements");
      if (res.ok && res.status === 201 && res.json) {
        const batchId = res.json.batchId;
        if (typeof batchId === "number") {
          recordUnique(draftBatchIds, batchId);
        }
      }
    });
  }

  if (draftBatchIds.length > 0) {
    actions.push(async () => {
      const batchId = sdk.randomChoice(draftBatchIds);
      const res = await callApi("POST", `/settlements/${batchId}/approve`);
      if (res.ok && (res.status === 200 || res.status === 409)) {
        removeItem(draftBatchIds, batchId);
        if (res.status === 200) {
          recordUnique(activeBatchIds, batchId);
        }
      }
    });
    actions.push(async () => {
      const batchId = sdk.randomChoice(draftBatchIds);
      const res = await callApi("POST", `/settlements/${batchId}/approve`);
      if (res.ok && (res.status === 200 || res.status === 409)) {
        removeItem(draftBatchIds, batchId);
        if (res.status === 200) {
          recordUnique(activeBatchIds, batchId);
        }
      }
    });
  }

  if (activeBatchIds.length > 0) {
    const disburseAction = async () => {
      const batchId = sdk.randomChoice(activeBatchIds);
      const res = await callApi("POST", `/settlements/${batchId}/disburse`, undefined, 450);
      if (res.ok && (res.status === 200 || (res.status === 409 && res.json?.error === "already_paid"))) {
        removeItem(activeBatchIds, batchId);
      } else if (res.ok && res.status === 409 && res.json?.error === "lease_active") {
        sdk.reachable("settlement_lease_active_rejected");
      } else if (!res.ok) {
        console.log(`driver[w${workerId}]: disburse batch=${batchId} interrupted, keeping active`);
      }
    };
    actions.push(disburseAction);
    actions.push(disburseAction);
    actions.push(disburseAction);
  }

  if (vipAccounts.size > 0 && acknowledgedCashouts.size < 3) {
    actions.push(async () => {
      const accountId = sdk.randomChoice(Array.from(vipAccounts));
      const amount = sdk.randomChoice([20, 30]);
      const res = await callApi("POST", "/cashouts", { accountId, amount });
      if (res.ok && res.status === 201 && res.json && typeof res.json.ticketId === "number") {
        acknowledgedCashouts.set(res.json.ticketId, { accountId, amount });
        console.log(
          `driver[w${workerId}]: acknowledged committed cashout ticket=${res.json.ticketId} account=${accountId} amount=${amount}`
        );
      }
    });
  }

  if (acknowledgedCashouts.size > 0) {
    actions.push(async () => {
      const ticketIds = Array.from(acknowledgedCashouts.keys());
      const ticketId = sdk.randomChoice(ticketIds);
      const expected = acknowledgedCashouts.get(ticketId);
      if (!expected) {
        return;
      }
      const res = await callApi("POST", `/cashouts/${ticketId}/complete`);
      if (res.ok && res.status === 404 && res.json?.error === "cashout_not_found") {
        console.error(
          `driver[w${workerId}]: BUG no_lost_committed_cashout ticket=${ticketId} account=${expected.accountId} amount=${expected.amount} vanished after 201 commit`
        );
        sdk.always(
          "no_lost_committed_cashout",
          false,
          `ticket=${ticketId}_account=${expected.accountId}_amount=${expected.amount}_lost_after_db_crash`
        );
        await sdk.flush();
        acknowledgedCashouts.delete(ticketId);
      } else if (res.ok && res.status === 200) {
        sdk.always("no_lost_committed_cashout", true);
        acknowledgedCashouts.delete(ticketId);
      } else if (res.ok && res.status === 409 && res.json?.error === "cashout_not_pending") {
        acknowledgedCashouts.delete(ticketId);
      }
    });
  }

  actions.push(runAudit);

  const action = sdk.randomChoice(actions);
  await action();
}

async function workerLoop(workerId: number): Promise<void> {
  if (workerId === 2) {
    await Bun.sleep(15);
  }
  while (true) {
    await workerStep(workerId);
    await Bun.sleep(5);
  }
}

await Promise.all([workerLoop(1), workerLoop(2)]);
