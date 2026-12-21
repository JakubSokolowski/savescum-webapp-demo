CREATE TABLE accounts (
    id TEXT PRIMARY KEY,
    balance INT NOT NULL,
    hold INT NOT NULL DEFAULT 0,
    tier TEXT NOT NULL DEFAULT 'standard'
);

CREATE TABLE transfers (
    id SERIAL PRIMARY KEY,
    idempotency_key TEXT NOT NULL,
    from_account TEXT NOT NULL REFERENCES accounts(id),
    to_account TEXT NOT NULL REFERENCES accounts(id),
    amount INT NOT NULL,
    status TEXT NOT NULL
);

CREATE TABLE holds (
    id SERIAL PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    amount INT NOT NULL,
    status TEXT NOT NULL
);

CREATE TABLE ledger_meta (
    id INT PRIMARY KEY,
    initial_total INT NOT NULL,
    total_withdrawn INT NOT NULL DEFAULT 0
);

CREATE TABLE settlement_batches (
    id SERIAL PRIMARY KEY,
    total_amount INT NOT NULL,
    transfer_count INT NOT NULL,
    status TEXT NOT NULL,
    lease_epoch INT NOT NULL DEFAULT 0,
    leased_at_ms BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE payouts (
    id SERIAL PRIMARY KEY,
    batch_id INT NOT NULL REFERENCES settlement_batches(id),
    amount INT NOT NULL,
    lease_epoch INT NOT NULL
);

-- Cashout tickets must be WAL-logged so committed tickets survive unclean
-- PostgreSQL crashes (SIGKILL / power loss) without being truncated on recovery.
CREATE TABLE cashout_tickets (
    id SERIAL PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    amount INT NOT NULL,
    status TEXT NOT NULL
);

INSERT INTO accounts (id, balance, hold, tier) VALUES
    ('alice', 150, 0, 'standard'),
    ('bob', 150, 0, 'standard');

INSERT INTO ledger_meta (id, initial_total, total_withdrawn) VALUES
    (1, 300, 0);
