/**
 * Runs once when a server instance starts (Next.js instrumentation hook).
 *
 * Checks the settings that must be right before any request is served, so a deployment with a
 * missing or unsafe DATABASE_URL fails at once, in the logs, instead of on someone's sign-up.
 * Skipped while `next build` runs, which needs no database.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const { checkDatabaseConfig } = await import("@/lib/db");
  checkDatabaseConfig();
}
