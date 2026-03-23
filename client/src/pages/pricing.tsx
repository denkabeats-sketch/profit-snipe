import { useLocation } from "wouter";
import { Button } from "@/components/ui-elements";
import { Check } from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { PublicLayout } from "@/components/public-layout";

const plans = [
  {
    id: "starter" as const,
    name: "Starter",
    price: 29,
    period: "month",
    features: [
      "First 3 alerts visible",
      "3 watchlist symbols",
      "Unusual activity scanner",
      "Email support",
    ],
    cta: "Get started",
    highlighted: false,
  },
  {
    id: "pro" as const,
    name: "Pro",
    price: 39,
    period: "month",
    features: [
      "First 10 alerts visible",
      "10 watchlist symbols",
      "ORB breakout panel",
      "Priority support",
    ],
    cta: "Get started",
    highlighted: true,
  },
  {
    id: "premium" as const,
    name: "Premium",
    price: 49,
    period: "month",
    features: [
      "All alerts visible",
      "Unlimited watchlist",
      "Full ORB panel",
      "Everything unlocked",
      "Priority support",
    ],
    cta: "Get started",
    highlighted: false,
  },
];

const PLAN_RANK = { starter: 1, pro: 2, premium: 3 } as const;

export function Pricing() {
  const { user, isAuthenticated } = useAuth();
  const [, setLocation] = useLocation();
  const currentPlan = user?.plan ?? null;
  const currentRank = currentPlan ? (PLAN_RANK[currentPlan as keyof typeof PLAN_RANK] ?? 0) : 0;

  function handleSelectPlan(planId: string) {
    if (!isAuthenticated) {
      setLocation(`/signup?redirect=${encodeURIComponent(`/checkout?plan=${planId}`)}`);
      return;
    }
    const planRank = PLAN_RANK[planId as keyof typeof PLAN_RANK] ?? 0;
    if (currentRank > 0 && planRank <= currentRank) {
      if (planRank < currentRank) return; // Downgrade - do nothing
      return; // Current plan - do nothing
    }
    setLocation(`/checkout?plan=${planId}`);
  }

  function getPlanButton(planId: string) {
    const planRank = PLAN_RANK[planId as keyof typeof PLAN_RANK] ?? 0;
    const planData = plans.find((p) => p.id === planId)!;
    if (!isAuthenticated) {
      return { label: planData.cta, disabled: false, onClick: () => setLocation(`/signup?redirect=${encodeURIComponent(`/checkout?plan=${planId}`)}`) };
    }
    if (currentRank > 0 && planRank < currentRank) {
      return { label: "Downgrades not available", disabled: true, onClick: () => {} };
    }
    if (currentRank > 0 && planRank === currentRank) {
      return { label: "Current plan", disabled: true, onClick: () => {} };
    }
    return { label: `Subscribe — $${planData.price}/mo`, disabled: false, onClick: () => handleSelectPlan(planId) };
  }

  return (
    <PublicLayout>
    <div className="flex-1 bg-background py-16 px-4">
      <div className="max-w-5xl mx-auto">
        <div className="text-center mb-12">
          <h1 className="text-3xl font-bold tracking-tight">Choose your plan</h1>
          <p className="mt-2 text-muted-foreground">Choose a plan to get started. Payment required.</p>
        </div>

        <div className="grid md:grid-cols-3 gap-6">
          {plans.map((plan) => (
            <div
              key={plan.name}
              className={`relative rounded-xl border p-6 flex flex-col ${
                plan.highlighted
                  ? "border-primary bg-primary/5 shadow-lg shadow-primary/10"
                  : "border-border bg-card/60"
              }`}
            >
              {plan.highlighted && (
                <span className="absolute -top-3 left-1/2 -translate-x-1/2 px-3 py-0.5 rounded-full text-xs font-semibold bg-primary text-primary-foreground">
                  Popular
                </span>
              )}
              <h2 className="text-lg font-semibold">{plan.name}</h2>
              <div className="mt-4">
                <span className="text-3xl font-bold">${plan.price}</span>
                <span className="text-muted-foreground text-sm">/{plan.period}</span>
              </div>
              <ul className="mt-6 space-y-3 flex-1">
                {plan.features.map((f) => (
                  <li key={f} className="flex items-start gap-2 text-sm">
                    <Check className="w-4 h-4 text-primary shrink-0 mt-0.5" />
                    <span>{f}</span>
                  </li>
                ))}
              </ul>
              {(() => {
                const btn = getPlanButton(plan.id);
                return (
                  <Button
                    variant={plan.highlighted && !btn.disabled ? "primary" : "outline"}
                    className="w-full mt-6"
                    onClick={btn.onClick}
                    disabled={btn.disabled}
                  >
                    {btn.label}
                  </Button>
                );
              })()}
            </div>
          ))}
        </div>

        <p className="text-center text-sm text-muted-foreground mt-8">
          Payment required to upgrade. Secure checkout via Stripe.
        </p>
        <div className="text-center text-sm text-muted-foreground mt-2 flex items-center justify-center gap-1 flex-wrap">
          <span>Don&apos;t have an account?</span>
          <Button
            variant="ghost"
            size="sm"
            className="text-primary hover:underline h-auto p-0 font-medium"
            onClick={() => setLocation("/signup")}
          >
            Sign up
          </Button>
          <span>·</span>
          <Button
            variant="ghost"
            size="sm"
            className="text-primary hover:underline h-auto p-0 font-medium"
            onClick={() => setLocation("/login")}
          >
            Sign in
          </Button>
        </div>
      </div>
    </div>
    </PublicLayout>
  );
}
