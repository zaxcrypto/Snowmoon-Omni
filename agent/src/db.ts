import pg from "pg";

// Durable key-value store backed by Postgres (Supabase). Optional: when no
// connection string is configured every call is a no-op and the agent falls
// back to its local data files.

const URL = process.env.DATABASE_URL || process.env.SUPABASE_DB_URI || "";
let pool: pg.Pool | null = null;
const volatileClaims = new Set<string>();

export async function initDb(): Promise<boolean> {
  if (!URL) return false;
  // Passwords pasted unencoded can contain "@", so split credentials from
  // host at the LAST "@" rather than relying on URL parsing.
  const at = URL.lastIndexOf("@");
  const creds = URL.replace(/^[a-z]+:\/\//i, "").slice(0, at - URL.replace(/^[a-z]+:\/\//i, "").length + 0);
  const m = /^postgresql:\/\/(.+)@(.+)$/i.exec(URL);
  let cfg: pg.PoolConfig;
  if (m) {
    const userinfo = m[1]!;
    const hostpart = m[2]!;
    const user = userinfo.split(":")[0]!;
    const password = userinfo.slice(user.length + 1);
    const [hostport, dbpart] = hostpart.split("/", 2) as [string, string?];
    const [host, port] = hostport!.split(":");
    const database = (dbpart ?? "postgres").split("?")[0];
    cfg = {
      user, password, host, port: port ? Number(port) : 5432, database,
      ssl: host!.includes("localhost") || host!.includes("127.0.0.1") ? undefined : { rejectUnauthorized: false },
      max: 3,
    };
  } else {
    cfg = { connectionString: URL, max: 3 };
  }
  pool = new pg.Pool(cfg);
  await pool.query(
    `create table if not exists kv_store (
       key text primary key,
       value text not null,
       updated_at timestamptz not null default now()
     )`,
  );
  await pool.query(
    `create table if not exists automation_rules (
       id text primary key,
       owner_wallet text not null,
       owner_address text not null,
       source_chain text not null,
       asset text not null,
       trigger_type text not null,
       threshold_amount text not null,
       action_type text not null,
       amount_mode text not null,
       fixed_amount text,
       recipient_input text not null,
       resolved_recipient text not null,
       ens_name text,
       mode text not null,
       cooldown_seconds integer not null,
       max_single_tx_cap text not null,
       status text not null,
       last_triggered_at timestamptz,
       last_trigger_tx_hash text,
       last_task_id text,
       execution_count integer not null default 0,
       created_at timestamptz not null default now()
     )`,
  ).catch(() => {});
  await pool.query(`alter table automation_rules add column if not exists notify_telegram boolean not null default true`).catch(() => {});
  await pool.query(`alter table automation_rules add column if not exists notify_email boolean not null default true`).catch(() => {});
  await pool.query(`alter table automation_rules add column if not exists split_legs text`).catch(() => {});
  await pool.query(`alter table automation_rules add column if not exists sender_filter text`).catch(() => {});
  await pool.query(`alter table automation_rules add column if not exists sender_filter_ens text`).catch(() => {});
  await pool.query(
    `create table if not exists automation_runs (
       id text primary key,
       rule_id text not null,
       trigger_tx_hash text not null,
       trigger_amount text not null,
       balance_seen text not null,
       exec_amount text not null,
       task_id text,
       status text not null,
       error text,
       created_at timestamptz not null default now(),
       unique(rule_id, trigger_tx_hash)
     )`,
  ).catch(() => {});
  return true;
}

/** Raw parameterized query access for structured tables (automation rules). No-ops when unconfigured. */
export async function dbQuery<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  if (!pool) return [];
  const r = await pool.query(text, params);
  return r.rows as T[];
}

export async function dbExec(text: string, params: unknown[] = []): Promise<number> {
  if (!pool) return 0;
  const r = await pool.query(text, params).catch(() => null);
  return r?.rowCount ?? 0;
}

export function dbReady(): boolean {
  return pool !== null;
}

export async function kvSet(key: string, value: string): Promise<void> {
  if (!pool) return;
  await pool
    .query(
      `insert into kv_store(key, value) values ($1, $2)
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [key, value],
    )
    .catch(() => {});
}

export async function kvSetIfAbsent(key: string, value: string): Promise<boolean> {
  if (!pool) {
    if (volatileClaims.has(key)) return false;
    volatileClaims.add(key);
    return true;
  }
  const result = await pool.query(
    `insert into kv_store(key, value) values ($1, $2)
     on conflict (key) do nothing`,
    [key, value],
  );
  return result.rowCount === 1;
}

export async function kvGet(key: string): Promise<string | null> {
  if (!pool) return null;
  const r = await pool.query(`select value from kv_store where key = $1`, [key]).catch(() => null);
  return (r?.rows[0]?.value as string | undefined) ?? null;
}

export async function kvKeys(prefix: string): Promise<string[]> {
  if (!pool) return [];
  const r = await pool.query(`select key from kv_store where key like $1`, [`${prefix}%`]).catch(() => null);
  return r?.rows.map((row) => row.key as string) ?? [];
}
