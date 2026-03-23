import "dotenv/config";
import { db } from "../server/db";
import { users } from "../shared/schema";
import { sql } from "drizzle-orm";
import { ne } from "drizzle-orm";

const ADMIN_EMAIL = "denkabeats@gmail.com";

async function main() {
  // Ensure plan column allows null and has no default (new users must choose a plan)
  try {
    await db.execute(sql`ALTER TABLE users ALTER COLUMN plan DROP NOT NULL`);
  } catch { /* already nullable */ }
  try {
    await db.execute(sql`ALTER TABLE users ALTER COLUMN plan DROP DEFAULT`);
  } catch { /* no default */ }

  try {
    await db.execute(sql`ALTER TABLE trade_logs ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE`);
  } catch { /* column may exist */ }

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "session" (
      "sid" varchar NOT NULL COLLATE "default" PRIMARY KEY,
      "sess" json NOT NULL,
      "expire" timestamp(6) NOT NULL
    )
    WITH (OIDS=FALSE)
  `);
  try {
    await db.execute(sql`CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON "session" ("expire")`);
  } catch {
    // Index may already exist
  }
  await db.delete(users).where(ne(users.email, ADMIN_EMAIL));
  try {
    await db.execute(sql`DELETE FROM session`);
  } catch {
    // Ignore
  }
  console.log("Session table ensured. Cleared all users and sessions.");
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
