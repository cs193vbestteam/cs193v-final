/**
 * Postgres database access.
 *
 * - Production: a real Postgres server (Neon, Supabase, Vercel Postgres...) via `pg`,
 *   when DATABASE_URL starts with postgres:// or postgresql://. Always over verified TLS,
 *   unless the server is on this machine.
 * - Local dev and tests: PGlite, a real Postgres compiled to WebAssembly that runs
 *   inside Node. No server to install. Data is kept in ./.pglite, or in memory
 *   when DATABASE_URL is ":memory:".
 *
 * A deployment never falls back to PGlite: see `resolveDatabase`, which also runs once at
 * startup (src/instrumentation.ts) so a bad setting stops the server instead of the first request.
 *
 * Both run the exact same SQL. Queries use `?` placeholders, which are
 * translated to Postgres's `$1, $2, ...` before running.
 * The schema is created on first use, so there is no separate migration step.
 */

// Timestamps are milliseconds since 1970 (Date.now()), so they need BIGINT.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email_index   TEXT NOT NULL UNIQUE,   -- HMAC of email, for lookup
  email_enc     TEXT NOT NULL,          -- AES-GCM encrypted email
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,          -- bcrypt (salted)
  created_at    BIGINT NOT NULL
);

-- A guest joined with a plan code and has no email or password (auth.ts). 0 for an account.
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_guest INTEGER NOT NULL DEFAULT 0;
-- What is remembered about the person between plans (memory.ts): AES-GCM encrypted, their own key.
-- NULL until they finish a chat. It goes with the row when the account is deleted.
ALTER TABLE users ADD COLUMN IF NOT EXISTS memory_enc TEXT;

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,          -- sha256 of the cookie token; raw token never stored
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS sessions_by_user ON sessions (user_id);

CREATE TABLE IF NOT EXISTS events (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  invite_code TEXT NOT NULL UNIQUE,
  creator_id  TEXT NOT NULL REFERENCES users(id),
  result_json TEXT,                     -- group-visible result only (no private data)
  decided_at  BIGINT,
  created_at  BIGINT NOT NULL,
  location    TEXT,                     -- where the plan happens (public)
  pool_json   TEXT,                     -- candidate restaurants for this plan (public)
  pool_source TEXT,                     -- 'places' | 'seed'
  scenario    TEXT NOT NULL DEFAULT 'meal', -- what the group is deciding (see scenario.ts)
  event_date  TEXT,                     -- the day of the plan, YYYY-MM-DD (public)
  pool_meta   TEXT,                     -- where the pool was searched from and what for (see pool-extend.ts)
  max_members INTEGER NOT NULL DEFAULT 12 -- how many people the creator lets into the plan (public)
);

-- Columns added after v1, for databases whose events table already exists.
ALTER TABLE events ADD COLUMN IF NOT EXISTS location TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS pool_json TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS pool_source TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS scenario TEXT NOT NULL DEFAULT 'meal';
ALTER TABLE events ADD COLUMN IF NOT EXISTS event_date TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS pool_meta TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS max_members INTEGER NOT NULL DEFAULT 12;
-- invite_code holds a keyed hash of the code (crypto.ts blindIndex), so a copy of the database
-- cannot be used to join a plan; invite_enc is the code itself, encrypted, to show to members.
-- meta_enc is the plan's bookkeeping, encrypted: when it was created and when it settles itself.
-- For rows written since, created_at is only the day, decided_at is NULL and max_members is 0:
-- the result (encrypted) carries when it was decided.
ALTER TABLE events ADD COLUMN IF NOT EXISTS invite_enc TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS meta_enc TEXT;

CREATE INDEX IF NOT EXISTS events_by_creator ON events (creator_id);

CREATE TABLE IF NOT EXISTS members (
  event_id        TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  constraints_enc TEXT NOT NULL,        -- AES-GCM encrypted member state (member-state.ts)
  ready           INTEGER NOT NULL DEFAULT 0,
  joined_at       BIGINT NOT NULL,
  PRIMARY KEY (event_id, user_id)
);
-- When the member last became ready and has stayed so; NULL while they are not. The optimizer
-- uses the order, never the time, to settle exact ties in favour of whoever finished first.
ALTER TABLE members ADD COLUMN IF NOT EXISTS ready_at BIGINT;
-- When the member last changed what they want. A plan is only run again once this, or someone's
-- joined_at, is later than the stored result (#118). NULL until they first say something that counts.
ALTER TABLE members ADD COLUMN IF NOT EXISTS changed_at BIGINT;
-- The four columns above, encrypted together per member (member-status.ts). New rows write
-- ready = 0, joined_at = 0 and NULL times, so only status_enc says who did what when.
ALTER TABLE members ADD COLUMN IF NOT EXISTS status_enc TEXT;
-- The member's up and down votes on the plan's options (votes.ts), encrypted with their own key.
-- NULL until they vote. Only counts are ever shown, never who voted which way.
ALTER TABLE members ADD COLUMN IF NOT EXISTS votes_enc TEXT;

CREATE INDEX IF NOT EXISTS members_by_user ON members (user_id);

CREATE TABLE IF NOT EXISTS messages (
  id          BIGSERIAL PRIMARY KEY,
  event_id    TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content_enc TEXT NOT NULL,            -- AES-GCM encrypted
  created_at  BIGINT NOT NULL           -- the day only (dayOf); the id gives the order
);

CREATE INDEX IF NOT EXISTS messages_by_chat ON messages (event_id, user_id, id);
-- Lookups by person: the home page lists your plans, and deleting an account removes your rows.
-- The primary keys above lead with the plan (or the token), so these would otherwise scan.
CREATE INDEX IF NOT EXISTS messages_by_user ON messages (user_id);

-- Fixed-window rate-limit counters (src/lib/ratelimit.ts). Emails and IPs appear only as HMACs.
CREATE TABLE IF NOT EXISTS rate_limits (
  key          TEXT PRIMARY KEY,
  window_start BIGINT NOT NULL,
  count        INTEGER NOT NULL
);

-- Model spending per calendar month (src/lib/spend.ts), in millionths of a dollar.
-- payer is a keyed hash of a user id (spend.ts), or '*' for the whole app's total.
CREATE TABLE IF NOT EXISTS llm_spend (
  payer  TEXT NOT NULL,
  month  TEXT NOT NULL,
  micros BIGINT NOT NULL,
  PRIMARY KEY (payer, month)
);
`;

/**
 * The start of the UTC day `ms` falls in. Timestamps kept in plaintext only for housekeeping
 * (when an account or a message was created) are stored to the day, so a copy of the
 * database cannot line them up with when someone was seen using their phone.
 */
export function dayOf(ms = Date.now()): number {
  return ms - (ms % 86_400_000);
}

export type Row = Record<string, unknown>;
export type Statement = string | { sql: string; args?: unknown[] };

export interface Db {
  execute(stmt: Statement): Promise<{ rows: Row[]; rowCount: number }>;
}

interface Backend {
  query(sql: string, args: unknown[]): Promise<{ rows: Row[]; rowCount: number }>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

/** `?` → `$1, $2, ...` (our SQL never contains a literal question mark). */
export function toPostgresPlaceholders(sql: string): string {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

export function isPostgresUrl(url: string | undefined): boolean {
  return !!url && /^postgres(ql)?:\/\//i.test(url);
}

type Env = Record<string, string | undefined>;

export type DatabaseChoice = { kind: "postgres"; url: string } | { kind: "pglite"; inMemory: boolean };

const MEMORY_URLS = new Set([":memory:", "memory://"]);

/** A Vercel deployment (production or preview), as opposed to `vercel dev` or anywhere else. */
function isVercelDeployment(env: Env): boolean {
  return env.VERCEL_ENV === "production" || env.VERCEL_ENV === "preview";
}

/**
 * Which database DATABASE_URL asks for, refusing any setting that would put real data somewhere
 * it should not go. Throws with a message that names the problem but never echoes the URL, which
 * holds the password.
 *
 * - On a Vercel deployment (production or preview, each with its own Neon database) only a
 *   Postgres URL is accepted. `NODE_ENV` alone can't tell a deployment apart: `next start` also
 *   sets it, and the end-to-end tests run that way on purpose with an in-memory database.
 * - Under `NODE_ENV=production` anywhere else, DATABASE_URL has to be set, so a host that forgot
 *   it does not quietly write user data to a ./.pglite folder. ":memory:" is allowed there.
 * - Anywhere, a value that is neither a Postgres URL nor ":memory:" is a typo, not a request for
 *   the local folder, and is refused. Unset or empty means local development: ./.pglite.
 */
export function resolveDatabase(env: Env = process.env): DatabaseChoice {
  const url = env.DATABASE_URL?.trim() || undefined;
  if (url && isPostgresUrl(url)) return { kind: "postgres", url: securePostgresUrl(url) };
  if (isVercelDeployment(env)) {
    throw new Error(
      `DATABASE_URL ${url ? "is not a postgres:// or postgresql:// URL" : "is not set"} for this ` +
        `Vercel ${env.VERCEL_ENV} deployment. Set it to the Neon connection string in the project's ` +
        "environment variables and redeploy. The app will not fall back to a local database here.",
    );
  }
  if (url && !MEMORY_URLS.has(url)) {
    throw new Error(
      'DATABASE_URL must be a postgres:// or postgresql:// URL, ":memory:", or empty for a local ' +
        "PGlite database in ./.pglite. The value set is none of these.",
    );
  }
  if (!url && env.NODE_ENV === "production") {
    throw new Error(
      'DATABASE_URL is not set in production. Set it to a postgres:// URL, or to ":memory:" for ' +
        "a throwaway database (tests). The app will not fall back to a local ./.pglite folder.",
    );
  }
  return { kind: "pglite", inMemory: !!url };
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
// Modes that allow an unencrypted or unverified connection.
const INSECURE_SSLMODES = new Set(["disable", "allow", "prefer", "no-verify"]);

/**
 * The URL to hand to `pg`, with TLS required and the server's certificate checked against its
 * host name (`sslmode=verify-full`) whatever the URL said, because `pg` lets the URL's own
 * settings win over any `ssl` option given in code.
 *
 * A URL that asks for a weaker mode (`disable`, `prefer`...) is refused rather than upgraded, so
 * the mistake gets seen. `require` and `verify-ca` are upgraded: `pg` 8 already treats them as
 * `verify-full` but warns that `pg` 9 will not. A server on this machine (the tests' socket
 * server, a local Postgres) is left as it is.
 */
export function securePostgresUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Not the parser's own error: it carries the input, password included, into the logs.
    throw new Error("DATABASE_URL is not a valid URL.");
  }
  // A Unix socket (`?host=/var/run/postgresql`) or a loopback host never leaves the machine.
  const socketHost = parsed.searchParams.get("host");
  if (LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) || socketHost?.startsWith("/")) return url;
  const mode = parsed.searchParams.get("sslmode")?.toLowerCase();
  if (mode && INSECURE_SSLMODES.has(mode)) {
    throw new Error(
      `DATABASE_URL asks for sslmode=${mode}, which allows an unencrypted or unverified connection. ` +
        "Use sslmode=verify-full.",
    );
  }
  if (parsed.searchParams.get("ssl")?.toLowerCase() === "false") {
    throw new Error("DATABASE_URL turns TLS off (ssl=false). Remove it and use sslmode=verify-full.");
  }
  // With `uselibpqcompat`, pg would read the mode with libpq's weaker meaning.
  parsed.searchParams.delete("uselibpqcompat");
  parsed.searchParams.delete("ssl");
  parsed.searchParams.set("sslmode", "verify-full");
  return parsed.toString();
}

/** Checks the database settings without connecting: for startup, so a bad one fails the deploy loudly. */
export function checkDatabaseConfig(env: Env = process.env): void {
  resolveDatabase(env);
}

async function connectPostgres(url: string): Promise<Backend> {
  const { Pool } = await import("pg");
  // Serverless functions each hold a few connections; keep the pool small.
  const pool = new Pool({ connectionString: url, max: 3 });
  return {
    async query(sql, args) {
      const r = await pool.query(sql, args);
      return { rows: r.rows as Row[], rowCount: r.rowCount ?? 0 };
    },
    async exec(sql) {
      await pool.query(sql);
    },
    close: () => pool.end(),
  };
}

async function connectPglite(inMemory: boolean): Promise<Backend> {
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = inMemory ? new PGlite() : new PGlite(process.env.PGLITE_DIR || ".pglite");
  return {
    async query(sql, args) {
      const r = await pg.query<Row>(sql, args);
      return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
    },
    async exec(sql) {
      await pg.exec(sql);
    },
    close: () => pg.close(),
  };
}

async function createSchema(backend: Backend) {
  try {
    await backend.exec(SCHEMA);
  } catch (err) {
    // Two cold starts creating tables at the same moment can collide; the second try sees them.
    await backend.exec(SCHEMA).catch(() => {
      throw err;
    });
  }
}

/**
 * The one connection, kept on `globalThis` and not in this module. Under `next dev` a route
 * handler is compiled apart from the pages and gets its own copy of every module, so a
 * module-level variable gave it a second PGlite over the same folder: it never saw anything
 * written after it opened (someone signed in on the page was a stranger to the route), and two
 * writers on one PGlite folder can damage it. With Postgres it only cost a second pool.
 */
const shared = globalThis as typeof globalThis & { __settleBackend?: Promise<Backend> | null };

function getBackend(): Promise<Backend> {
  if (!shared.__settleBackend) {
    const backend = (shared.__settleBackend = (async () => {
      // Checked again here, not only at startup: scripts and tests open the database without Next.
      const choice = resolveDatabase();
      const b = choice.kind === "postgres" ? await connectPostgres(choice.url) : await connectPglite(choice.inMemory);
      await createSchema(b);
      return b;
    })());
    // Don't cache a failed connection; retry on the next request.
    backend.catch(() => {
      if (shared.__settleBackend === backend) shared.__settleBackend = null;
    });
  }
  return shared.__settleBackend;
}

const client: Db = {
  async execute(stmt) {
    const { sql, args = [] } = typeof stmt === "string" ? { sql: stmt } : stmt;
    return (await getBackend()).query(toPostgresPlaceholders(sql), args);
  },
};

export async function db(): Promise<Db> {
  await getBackend();
  return client;
}

/** Postgres error code for a unique-constraint violation. */
export function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505";
}

/**
 * Tests only: an empty database for the next test.
 *
 * The open in-memory database is emptied, not thrown away: starting a new one costs seconds
 * (PGlite boots a Postgres in WASM and the schema runs again), and doing that before every test
 * is what pushed tests past their timeout when the whole suite ran at once. `fresh: true` does
 * close it, for the tests that are about creating the schema.
 */
export async function resetDbForTests({ fresh = false }: { fresh?: boolean } = {}) {
  const old = shared.__settleBackend;
  const open = old ? await old.catch(() => null) : null;
  if (open && !fresh) {
    const { rows } = await open.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'", []);
    const tables = rows.map((r) => `"${String(r.tablename)}"`).join(", ");
    if (tables) await open.exec(`TRUNCATE ${tables} RESTART IDENTITY CASCADE`);
    return;
  }
  shared.__settleBackend = null;
  await open?.close();
}
