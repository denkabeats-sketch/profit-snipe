// Load environment variables FIRST
import 'dotenv/config';

import express, { type Request, Response, NextFunction } from "express";
import session from "express-session";
import connectPg from "connect-pg-simple";
import passport from "passport";
import helmet from "helmet";
import cors from "cors";
import rateLimit from "express-rate-limit";
import { registerRoutes } from "./routes";
import { pool } from "./db";
import { serveStatic } from "./static";
import { createServer } from "http";
import "./auth";
import { handleStripeWebhook } from "./stripe-webhook";

// CRITICAL: Fail-fast environment validation
console.log("=== ENVIRONMENT VALIDATION ===");

// Backward-compatible env aliases so both old/new Render keys work.
if (!process.env.SCHWAB_API_KEY && process.env.SCHWAB_CLIENT_ID) {
  process.env.SCHWAB_API_KEY = process.env.SCHWAB_CLIENT_ID;
}
if (!process.env.SCHWAB_SECRET && process.env.SCHWAB_CLIENT_SECRET) {
  process.env.SCHWAB_SECRET = process.env.SCHWAB_CLIENT_SECRET;
}
if (!process.env.SCHWAB_CLIENT_ID && process.env.SCHWAB_API_KEY) {
  process.env.SCHWAB_CLIENT_ID = process.env.SCHWAB_API_KEY;
}
if (!process.env.SCHWAB_CLIENT_SECRET && process.env.SCHWAB_SECRET) {
  process.env.SCHWAB_CLIENT_SECRET = process.env.SCHWAB_SECRET;
}
if (!process.env.BASE_URL && process.env.APP_URL) {
  process.env.BASE_URL = process.env.APP_URL;
}
if (!process.env.APP_URL && process.env.BASE_URL) {
  process.env.APP_URL = process.env.BASE_URL;
}

console.log("NODE_ENV:", process.env.NODE_ENV);
console.log("DATABASE_URL:", process.env.DATABASE_URL ? "SET" : "MISSING");
console.log("BASE_URL:", process.env.BASE_URL ? "SET" : "MISSING");
console.log("SCHWAB_API_KEY:", process.env.SCHWAB_API_KEY ? "SET" : "MISSING");
console.log("SCHWAB_SECRET:", process.env.SCHWAB_SECRET ? "SET" : "MISSING");
console.log("SCHWAB_REFRESH_TOKEN:", process.env.SCHWAB_REFRESH_TOKEN ? "SET" : "MISSING");
console.log("SCHWAB_CLIENT_ID:", process.env.SCHWAB_CLIENT_ID ? "SET" : "MISSING");
console.log("SCHWAB_CLIENT_SECRET:", process.env.SCHWAB_CLIENT_SECRET ? "SET" : "MISSING");
console.log("SESSION_SECRET:", process.env.SESSION_SECRET ? "SET" : "MISSING");

if (!process.env.DATABASE_URL) {
  console.error("FATAL: DATABASE_URL environment variable is required");
  process.exit(1);
}

// NOTE: POLYGON_API_KEY guard removed — all live market data paths
// (`fetchPolygonContracts`, `fetchPolygonOptionChain`, `fetchPolygonOHLC`)
// internally call `fetchSchwabJsonAnyUser` and the historical-backtest path
// has `USE_POLYGON_OPTION_HISTORY = false`. Schwab is the sole production source.

if (!process.env.BASE_URL && !process.env.APP_URL) {
  process.env.BASE_URL = "https://profitsnipe.net";
  process.env.APP_URL = process.env.BASE_URL;
  console.warn("WARN: BASE_URL/APP_URL not set; defaulting to https://profitsnipe.net");
}

const hasSchwabConfig = Boolean(
  (process.env.SCHWAB_API_KEY && process.env.SCHWAB_SECRET) ||
  (process.env.SCHWAB_CLIENT_ID && process.env.SCHWAB_CLIENT_SECRET),
);
if (!hasSchwabConfig) {
  console.error("FATAL: Missing Schwab API config (SCHWAB_API_KEY/SCHWAB_SECRET or SCHWAB_CLIENT_ID/SCHWAB_CLIENT_SECRET)");
  throw new Error("Missing Schwab API config");
}

if (!process.env.SCHWAB_REFRESH_TOKEN) {
  // Not fatal: this system primarily hydrates per-user refresh tokens from DB runtime state.
  console.warn("WARN: SCHWAB_REFRESH_TOKEN not set in env; relying on stored user tokens from app runtime state.");
}

if (!process.env.SCHWAB_CLIENT_ID) {
  console.error("FATAL: SCHWAB_CLIENT_ID environment variable is required");
  process.exit(1);
}

if (!process.env.SCHWAB_CLIENT_SECRET) {
  console.error("FATAL: SCHWAB_CLIENT_SECRET environment variable is required");
  process.exit(1);
}

if (!process.env.SESSION_SECRET) {
  console.error("FATAL: SESSION_SECRET environment variable is required");
  process.exit(1);
}

console.log("=== ENVIRONMENT VALIDATION PASSED ===");

const app = express();
const httpServer = createServer(app);
const isProd = process.env.NODE_ENV === "production";

process.on("unhandledRejection", (reason) => {
  console.error("unhandledRejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("uncaughtException:", err);
});

// Render runs behind a proxy; required so secure session cookies are accepted.
if (isProd) app.set("trust proxy", 1);

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

// ── Security: enforce SESSION_SECRET in production ─────────────────────────
const secret = process.env.SESSION_SECRET || "dev-secret-change-in-production";
if (isProd && (secret === "dev-secret-change-in-production" || secret.length < 32)) {
  console.error("FATAL: Set a strong SESSION_SECRET (32+ chars) in production.");
  process.exit(1);
}

// ── Security headers (helmet) ──────────────────────────────────────────────
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  })
);

// ── CORS: restrict to same origin (or allow list) ──────────────────────────
const allowedOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean)
  : isProd ? ["https://profitsnipe.net"] : [];
app.use(
  cors({
    origin: allowedOrigins.length > 0 ? allowedOrigins : true,
    credentials: true,
  })
);

// ── Rate limiting ─────────────────────────────────────────────────────────
const generalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  message: { message: "Too many requests, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path === "/api/stripe/webhook",
});
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { message: "Too many attempts, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use("/api/auth/login", authLimiter);
app.use("/api/auth/register", authLimiter);
app.use("/api", generalLimiter);

const PgSession = connectPg(session);
const sessionStore = new PgSession({ pool, tableName: "session", createTableIfMissing: true });

// A Postgres outage must not turn every request into a 500. Treat store failures as
// "no session" so pages still render while the database is unreachable.
for (const method of ["get", "set", "destroy", "touch"] as const) {
  const original = (sessionStore as any)[method];
  if (typeof original !== "function") continue;
  (sessionStore as any)[method] = function (this: any, ...args: any[]) {
    const done = args[args.length - 1];
    if (typeof done !== "function") return original.apply(this, args);
    const guarded = (err: any, ...rest: any[]) => {
      if (err) {
        console.warn(`session store ${method} failed:`, String(err?.message ?? err));
        return done(null, method === "get" ? null : undefined);
      }
      return done(null, ...rest);
    };
    return original.apply(this, [...args.slice(0, -1), guarded]);
  };
}

app.use(
  session({
    store: sessionStore,
    secret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: isProd,
      httpOnly: true,
      maxAge: 7 * 24 * 60 * 60 * 1000,
      sameSite: "lax",
    },
  })
);
app.use(passport.initialize());
app.use(passport.session());

// Stripe webhook must receive raw body (before express.json). Limit prevents DoS.
app.post("/api/stripe/webhook", express.raw({ type: "application/json", limit: "100kb" }), handleStripeWebhook);

app.use(
  express.json({
    limit: "100kb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false, limit: "100kb" }));

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        const raw = JSON.stringify(capturedJsonResponse);
        if (isProd && raw.length > 480) {
          logLine += ` :: ${raw.slice(0, 480)}…(${raw.length}b)`;
        } else {
          logLine += ` :: ${raw}`;
        }
      }

      log(logLine);
    }
  });

  next();
});

(async () => {
  try {
    await pool.query(
      "ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS contracts integer NOT NULL DEFAULT 1",
    );
  } catch (e) {
    console.warn("option_trades.contracts column ensure skipped:", String(e));
  }

  try {
    await registerRoutes(httpServer, app);
  } catch (e) {
    console.error("FATAL: registerRoutes failed:", e);
    process.exit(1);
  }

  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = isProd ? "Internal Server Error" : (err.message || "Internal Server Error");

    console.error("Internal Server Error:", err);

    if (res.headersSent) {
      return next(err);
    }

    return res.status(status).json({ message });
  });

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (process.env.NODE_ENV === "production") {
    serveStatic(app);
  } else {
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

// ALWAYS serve the app on the port specified in the environment variable PORT
// Other ports are firewalled. Default to 5000 if not specified.
// this serves both the API and the client.
// It is the only port that is not firewalled.

const port = parseInt(process.env.PORT || "5000", 10);

httpServer.listen(port, () => {
  console.log("FORCE DEPLOY TRIGGER - DIAGNOSTIC FIX");
  log(`serving on port ${port}`);
});
})();