import passport from "passport";
import { Strategy as LocalStrategy } from "passport-local";
import { db } from "./db";
import { users } from "@shared/schema";
import { eq } from "drizzle-orm";
import crypto from "crypto";

const SALT_LEN = 16;
const KEY_LEN = 64;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 };

export function hashPassword(plain: string): string {
  const salt = crypto.randomBytes(SALT_LEN).toString("hex");
  const hash = crypto.scryptSync(plain, salt, KEY_LEN, SCRYPT_OPTIONS).toString("hex");
  return `${salt}:${hash}`;
}

export function verifyPassword(plain: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const derived = crypto.scryptSync(plain, salt, KEY_LEN, SCRYPT_OPTIONS).toString("hex");
  return crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(derived, "hex"));
}

// Security-first auth config. Keep a legacy email fallback so admin UI does not
// disappear if ADMIN_EMAIL is accidentally unset in production.
const isProd = process.env.NODE_ENV === "production";
const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL ?? "denkabeats@gmail.com").trim().toLowerCase();
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD ?? "").trim();
const TEST_USER_EMAIL = String(process.env.TEST_USER_EMAIL ?? "test@profitsnipe.net").trim().toLowerCase();
const TEST_USER_PASSWORD = String(process.env.TEST_USER_PASSWORD ?? "").trim();
const DISABLE_TEST_USER =
  process.env.DISABLE_TEST_USER === "true" ||
  (isProd && process.env.DISABLE_TEST_USER !== "false");

export function isAdminEmail(email: string | null | undefined): boolean {
  return ADMIN_EMAIL !== "" && String(email ?? "").trim().toLowerCase() === ADMIN_EMAIL;
}

function isTestUserEmail(email: string): boolean {
  if (!TEST_USER_EMAIL) return false;
  return String(email ?? "").trim().toLowerCase() === TEST_USER_EMAIL;
}

/** Plan exposed on session / API: admin always premium (ignores stale DB). */
export function sessionPlanFromDb(email: string | null | undefined, dbPlan: string | null | undefined): string | null {
  const e = String(email ?? "").trim().toLowerCase();
  if (isAdminEmail(e)) return "premium";
  return dbPlan ?? null;
}

passport.use(
  new LocalStrategy(
    { usernameField: "email", passwordField: "password" },
    async (email, password, done) => {
      try {
        const normalized = String(email ?? "").trim().toLowerCase();
        const pass = String(password ?? "").trim();
        if (!normalized) return done(null, false, { message: "Invalid email or password" });
        if (!DISABLE_TEST_USER && TEST_USER_EMAIL && TEST_USER_PASSWORD && normalized === TEST_USER_EMAIL && pass === TEST_USER_PASSWORD) {
          let [testUser] = await db.select().from(users).where(eq(users.email, TEST_USER_EMAIL));
          if (!testUser) {
            [testUser] = await db.insert(users).values({
              email: TEST_USER_EMAIL,
              passwordHash: hashPassword(TEST_USER_PASSWORD),
              plan: null,
            }).returning();
          } else if (testUser.plan !== null) {
            [testUser] = await db.update(users).set({ plan: null }).where(eq(users.id, testUser.id)).returning();
          }
          return done(null, { id: testUser.id, email: testUser.email, plan: testUser.plan ?? null });
        }
        if (ADMIN_EMAIL && ADMIN_PASSWORD && normalized === ADMIN_EMAIL && pass === ADMIN_PASSWORD) {
          let [admin] = await db.select().from(users).where(eq(users.email, ADMIN_EMAIL));
          if (!admin) {
            [admin] = await db.insert(users).values({
              email: ADMIN_EMAIL,
              passwordHash: hashPassword(ADMIN_PASSWORD),
              plan: "premium",
            }).returning();
          } else {
            await db.update(users).set({ plan: "premium" }).where(eq(users.id, admin.id));
          }
          return done(null, { id: admin.id, email: admin.email, plan: "premium" });
        }
        const [user] = await db.select().from(users).where(eq(users.email, normalized));
        if (!user || !verifyPassword(pass, user.passwordHash)) {
          return done(null, false, { message: "Invalid email or password" });
        }
        const plan = (user as { plan?: string | null }).plan ?? null;
        return done(null, { id: user.id, email: user.email, plan });
      } catch (err) {
        return done(err);
      }
    }
  )
);

passport.serializeUser((user: { id: number; email: string }, done) => {
  done(null, user.id);
});

passport.deserializeUser(async (id: number, done) => {
  try {
    const [user] = await db.select({ id: users.id, email: users.email, plan: users.plan }).from(users).where(eq(users.id, id));
    if (!user) return done(null, null);
    const plan = sessionPlanFromDb(user.email, user.plan ?? null);
    done(null, { id: user.id, email: user.email, plan });
  } catch (err) {
    // A database outage must not 500 every request; treat it as "not logged in".
    console.warn("deserializeUser failed:", String((err as any)?.message ?? err));
    done(null, null);
  }
});
