export type PlanTier = "starter" | "pro" | "premium";

export const PLAN_LIMITS: Record<PlanTier, { alertsVisible: number; watchlistMax: number; hasOrb: boolean }> = {
  starter: { alertsVisible: 3, watchlistMax: 3, hasOrb: false },
  pro: { alertsVisible: 10, watchlistMax: 10, hasOrb: true },
  premium: { alertsVisible: 999, watchlistMax: 999, hasOrb: true },
};
