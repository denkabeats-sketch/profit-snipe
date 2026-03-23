import type { Request, Response } from "express";
import Stripe from "stripe";
import { db } from "./db";
import { users } from "@shared/schema";
import { eq } from "drizzle-orm";

const PLAN_SET = new Set(["starter", "pro", "premium"]);

export async function handleStripeWebhook(req: Request, res: Response): Promise<void> {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const sig = req.headers["stripe-signature"];
  const key = process.env.STRIPE_SECRET_KEY;

  if (!secret || !key) {
    res.status(503).json({ message: "Stripe webhook not configured" });
    return;
  }
  if (!sig || typeof sig !== "string") {
    res.status(400).json({ message: "Missing stripe-signature" });
    return;
  }

  const stripe = new Stripe(key);
  let event: Stripe.Event;
  try {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body as string);
    event = stripe.webhooks.constructEvent(rawBody, sig, secret);
  } catch (err) {
    console.error("Stripe webhook signature verification failed:", err);
    res.status(400).json({ message: "Invalid signature" });
    return;
  }

  try {
    if (event.type === "checkout.session.completed") {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.status !== "complete") return;
      const ok = session.payment_status === "paid" || session.payment_status === "no_payment_required";
      if (!ok) return;
      const userId = session.metadata?.userId;
      const plan = session.metadata?.plan?.toLowerCase();
      if (userId && plan && PLAN_SET.has(plan)) {
        const id = Number(userId);
        if (Number.isInteger(id) && id > 0 && id <= Number.MAX_SAFE_INTEGER) {
          const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.id, id));
          if (existing) {
            await db.update(users).set({ plan }).where(eq(users.id, id));
          }
        }
      }
    }
  } catch (e) {
    console.error("Stripe webhook handler error:", e);
    res.status(500).json({ message: "Webhook handler failed" });
    return;
  }

  res.json({ received: true });
}
