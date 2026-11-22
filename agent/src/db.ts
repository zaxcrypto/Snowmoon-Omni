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
  return true;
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
