/**
 * Revoke shared / customer logins:
 * 1) DELETE FROM session — invalidates all express-session cookies (everyone logged out).
 * 2) Optional: delete user rows (see env below). Cascades remove watchlist, trade_logs, etc.
 *
 * Usage (Render shell or local with DATABASE_URL):
 *   CONFIRM_REVOKE=yes npx tsx script/revoke-customer-access.ts
 *
 * Revoke specific emails only (comma-separated):
 *   CONFIRM_REVOKE=yes REVOKE_EMAILS="foo@bar.com,baz@qux.com" npx tsx script/revoke-customer-access.ts
 *
 * Revoke every user except ADMIN_EMAIL (destructive — use only if DB has no real paying customers):
 *   CONFIRM_REVOKE=yes REVOKE_ALL_NON_ADMIN=true npx tsx script/revoke-customer-access.ts
 */
import dotenv from "dotenv";
import pg from "pg";

dotenv.config();

const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL ?? "denkabeats@gmail.com").trim().toLowerCase();

async function main() {
  if (String(process.env.CONFIRM_REVOKE ?? "").trim().toLowerCase() !== "yes") {
    console.error("Set CONFIRM_REVOKE=yes to run (safety guard).");
    process.exit(1);
  }
  const conn = process.env.DATABASE_URL;
  if (!conn) {
    console.error("DATABASE_URL is required.");
    process.exit(1);
  }

  const client = new pg.Client({ connectionString: conn, ssl: { rejectUnauthorized: false } });
  await client.connect();

  const { rowCount: sessDel } = await client.query("DELETE FROM session");
  console.log(`Sessions cleared: ${sessDel ?? 0} row(s) deleted from session.`);

  const revokeList = String(process.env.REVOKE_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  const allNonAdmin = String(process.env.REVOKE_ALL_NON_ADMIN ?? "").toLowerCase() === "true";

  if (revokeList.length > 0) {
    const { rowCount } = await client.query(
      `DELETE FROM users WHERE LOWER(TRIM(email)) = ANY($1::text[])`,
      [revokeList],
    );
    console.log(`Deleted ${rowCount ?? 0} user row(s) matching REVOKE_EMAILS.`);
  } else if (allNonAdmin) {
    const { rowCount } = await client.query(
      `DELETE FROM users WHERE LOWER(TRIM(email)) <> $1`,
      [ADMIN_EMAIL],
    );
    console.log(`Deleted ${rowCount ?? 0} non-admin user row(s); admin preserved: ${ADMIN_EMAIL}.`);
  } else {
    console.log("No REVOKE_EMAILS or REVOKE_ALL_NON_ADMIN — user table unchanged (sessions only).");
  }

  await client.end();
  console.log("Done.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
