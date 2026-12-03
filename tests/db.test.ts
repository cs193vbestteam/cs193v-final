import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { authenticate, createUser } from "@/lib/auth";
import {
  db,
  isPostgresUrl,
  isUniqueViolation,
  resetDbForTests,
  resolveDatabase,
  securePostgresUrl,
  toPostgresPlaceholders,
} from "@/lib/db";
import { createEvent, getEventByCode, getMyMessages, joinEvent, listMembers, sendMessage } from "@/lib/events";

describe("helpers", () => {
  it("translates ? placeholders to $n", () => {
    expect(toPostgresPlaceholders("SELECT * FROM t WHERE a = ? AND b = ?")).toBe(
      "SELECT * FROM t WHERE a = $1 AND b = $2",
    );
    expect(toPostgresPlaceholders("SELECT 1")).toBe("SELECT 1");
  });

  it("recognizes Postgres URLs", () => {
    expect(isPostgresUrl("postgresql://u:p@host/db?sslmode=require")).toBe(true);
    expect(isPostgresUrl("postgres://u:p@host/db")).toBe(true);
    expect(isPostgresUrl("file:local.db")).toBe(false);
    expect(isPostgresUrl(":memory:")).toBe(false);
    expect(isPostgresUrl(undefined)).toBe(false);
  });

  it("detects unique violations by Postgres error code", () => {
    expect(isUniqueViolation({ code: "23505" })).toBe(true);
    expect(isUniqueViolation(new Error("boom"))).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
  });
});

describe("choosing the database (fails closed when deployed)", () => {
  const NEON = "postgresql://u:secret@ep-x.us-east-2.aws.neon.tech/neondb?sslmode=require";

  it("uses local PGlite in development when DATABASE_URL is unset or empty", () => {
    expect(resolveDatabase({})).toEqual({ kind: "pglite", inMemory: false });
    expect(resolveDatabase({ DATABASE_URL: "", NODE_ENV: "development" })).toEqual({
      kind: "pglite",
      inMemory: false,
    });
    expect(resolveDatabase({ DATABASE_URL: ":memory:" })).toEqual({ kind: "pglite", inMemory: true });
  });

  it("refuses to fall back to PGlite on a Vercel production or preview deployment", () => {
    for (const VERCEL_ENV of ["production", "preview"]) {
      expect(() => resolveDatabase({ VERCEL_ENV, NODE_ENV: "production" })).toThrow(/not set/);
      expect(() => resolveDatabase({ VERCEL_ENV, DATABASE_URL: "  " })).toThrow(/not set/);
      expect(() => resolveDatabase({ VERCEL_ENV, DATABASE_URL: ":memory:" })).toThrow(/not a postgres/);
      expect(resolveDatabase({ VERCEL_ENV, DATABASE_URL: NEON }).kind).toBe("postgres");
    }
  });

  it("requires DATABASE_URL under NODE_ENV=production, allowing an explicit in-memory database", () => {
    expect(() => resolveDatabase({ NODE_ENV: "production" })).toThrow(/not set in production/);
    expect(resolveDatabase({ NODE_ENV: "production", DATABASE_URL: ":memory:" }).kind).toBe("pglite");
    expect(resolveDatabase({ VERCEL_ENV: "development" })).toEqual({ kind: "pglite", inMemory: false });
  });

  it("refuses a value that looks like a typo, anywhere, without echoing it", () => {
    for (const typo of ["postgress://u:secret@host/db", "neondb", "file:local.db"]) {
      expect(() => resolveDatabase({ DATABASE_URL: typo })).toThrow(/must be a postgres/);
      expect(() => resolveDatabase({ DATABASE_URL: typo })).not.toThrow(/secret/);
    }
  });
});

describe("TLS to Postgres", () => {
  it("requires verified TLS (sslmode=verify-full) for a remote server", () => {
    const sslmode = (url: string) => new URL(securePostgresUrl(url)).searchParams.get("sslmode");
    expect(sslmode("postgresql://u:p@db.example.com/app")).toBe("verify-full");
    expect(sslmode("postgresql://u:p@db.example.com/app?sslmode=require")).toBe("verify-full");
    expect(sslmode("postgresql://u:p@db.example.com/app?sslmode=verify-ca")).toBe("verify-full");
    expect(sslmode("postgresql://u:p@db.example.com/app?sslmode=verify-full")).toBe("verify-full");
    const libpq = new URL(securePostgresUrl("postgres://u:p@h.example/app?sslmode=require&uselibpqcompat=true"));
    expect(libpq.searchParams.has("uselibpqcompat")).toBe(false);
  });

  it("keeps the rest of the URL, including the password and other options", () => {
    const out = new URL(
      securePostgresUrl("postgresql://u:p%40ss@h.example:6543/app?sslmode=require&channel_binding=require"),
    );
    expect(out.password).toBe("p%40ss");
    expect(out.port).toBe("6543");
    expect(out.pathname).toBe("/app");
    expect(out.searchParams.get("channel_binding")).toBe("require");
  });

  it("refuses a URL that asks for an unencrypted or unverified connection", () => {
    for (const mode of ["disable", "allow", "prefer", "no-verify"]) {
      expect(() => securePostgresUrl(`postgresql://u:p@db.example.com/app?sslmode=${mode}`)).toThrow(/verify-full/);
    }
    expect(() => securePostgresUrl("postgresql://u:p@db.example.com/app?ssl=false")).toThrow(/ssl=false/);
    expect(() => resolveDatabase({ DATABASE_URL: "postgresql://u:p@db.example.com/app?sslmode=disable" })).toThrow();
  });

  it("leaves a server on this machine alone", () => {
    const local = "postgresql://postgres:postgres@127.0.0.1:5432/postgres";
    expect(securePostgresUrl(local)).toBe(local);
    expect(securePostgresUrl("postgres://u:p@localhost/app?sslmode=disable")).toContain("sslmode=disable");
    expect(securePostgresUrl("postgres://u:p@[::1]:5432/app")).not.toContain("sslmode");
  });

  it("does not put an unparseable URL, password included, in the error", () => {
    expect(() => securePostgresUrl("postgresql://u:secret@[bad/app")).toThrow("DATABASE_URL is not a valid URL.");
  });
});

describe("schema (in-memory PGlite)", () => {
  beforeEach(() => resetDbForTests());

  it("creates all tables and stores millisecond timestamps (BIGINT)", async () => {
    const client = await db();
    const { rows } = await client.execute(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
    );
    expect(rows.map((r) => r.table_name)).toEqual([
      "events",
      "llm_spend",
      "members",
      "messages",
      "rate_limits",
      "sessions",
      "users",
    ]);
    const u = await createUser({ email: "t@test.dev", displayName: "T", password: "password123" });
    const res = await client.execute({ sql: "SELECT created_at FROM users WHERE id = ?", args: [u.id] });
    expect(Number(res.rows[0].created_at)).toBeGreaterThan(1_700_000_000_000);
  });

  it("enforces foreign keys", async () => {
    const client = await db();
    await expect(
      client.execute({
        sql: "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)",
        args: ["x", "nobody", 1],
      }),
    ).rejects.toThrow();
  });
});

/**
 * Runs the production code path (the `pg` driver over the real Postgres wire protocol)
 * against PGlite exposed on a local socket, so CI needs no Postgres server.
 */
describe("production driver (pg over the Postgres wire protocol)", () => {
  let server: PGLiteSocketServer;
  let pglite: PGlite;
  const oldUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    pglite = await PGlite.create();
    server = new PGLiteSocketServer({ db: pglite, port: 0, host: "127.0.0.1", maxConnections: 5 });
    await server.start();
    const port = Number(String(server.getServerConn()).split(":").pop());
    await resetDbForTests({ fresh: true });
    process.env.DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
  });

  afterAll(async () => {
    await resetDbForTests({ fresh: true });
    process.env.DATABASE_URL = oldUrl;
    await server.stop();
    await pglite.close();
  });

  it("signs up, logs in, and rejects duplicate emails", async () => {
    const u = await createUser({ email: "pg@test.dev", displayName: "Pg", password: "password123" });
    expect((await authenticate({ email: "pg@test.dev", password: "password123" })).id).toBe(u.id);
    await expect(createUser({ email: "pg@test.dev", displayName: "Again", password: "password123" })).rejects.toThrow(
      "already exists",
    );
  });

  it("adds the plan columns to an events table created before they existed", async () => {
    await pglite.exec("ALTER TABLE events DROP COLUMN location, DROP COLUMN pool_json, DROP COLUMN pool_source");
    await resetDbForTests({ fresh: true });
    const a = await createUser({ email: "old-pg@test.dev", displayName: "Old", password: "password123" });
    const e = await createEvent(a.id, "Brunch", "Palo Alto, CA");
    expect(e.location).toBe("Palo Alto, CA");
  });

  it("reads a plan stored before scenarios existed as a meal", async () => {
    const a = await createUser({ email: "pre-scenario@test.dev", displayName: "Pre", password: "password123" });
    const e = await createEvent(a.id, "Old dinner");
    await pglite.exec("ALTER TABLE events DROP COLUMN scenario");
    await resetDbForTests({ fresh: true });
    expect((await getEventByCode(e.inviteCode))?.scenario).toBe("meal");
    expect((await sendMessage(e.id, a.id, "Saturday dinner, under $30")).scenario).toBe("meal");
  });

  it("runs the plan flow: create, join twice, chat", async () => {
    const a = await createUser({ email: "a-pg@test.dev", displayName: "A", password: "password123" });
    const b = await createUser({ email: "b-pg@test.dev", displayName: "B", password: "password123" });
    const e = await createEvent(a.id, "Dinner");
    await joinEvent(e.inviteCode, b.id);
    await joinEvent(e.inviteCode, b.id); // ON CONFLICT DO NOTHING
    expect(await listMembers(e.id, a.id)).toHaveLength(2);
    const { constraints } = await sendMessage(e.id, b.id, "Saturday dinner, under $30");
    expect(constraints.prefs.budget?.max).toBe(30);
    expect((await getMyMessages(e.id, b.id)).map((m) => m.role)).toEqual(["assistant", "user", "assistant"]);
  });
});
