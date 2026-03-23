import { useState, useEffect, useRef } from "react";
import { Link, useSearch } from "wouter";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui-elements";
import { useAuth } from "@/hooks/use-auth";
import { Loader2 } from "lucide-react";

const VALID_PLANS = ["starter", "pro", "premium"] as const;

export function Checkout() {
  const search = useSearch();
  const params = new URLSearchParams(search);
  const planParam = (params.get("plan") ?? "pro").toLowerCase();
  const plan = VALID_PLANS.includes(planParam as typeof VALID_PLANS[number]) ? planParam : "pro";
  const { isAuthenticated, isLoading: authLoading } = useAuth();
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  const checkoutMutation = useMutation({
    mutationFn: async (p: string) => {
      const res = await fetch("/api/checkout/create-session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: p }),
        credentials: "include",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message ?? "Checkout failed");
      return data as { url: string };
    },
    onSuccess: (data) => {
      const url = data?.url;
      if (url && typeof url === "string" && url.startsWith("https://checkout.stripe.com")) {
        window.location.href = url;
      } else {
        setError("Could not reach payment page. Please try again.");
      }
    },
    onError: (e: Error) => setError(e.message),
  });

  useEffect(() => {
    if (authLoading || !isAuthenticated || started.current) return;
    started.current = true;
    setError(null);
    checkoutMutation.mutate(plan);
  }, [authLoading, isAuthenticated, plan]);

  if (authLoading) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-background p-4 gap-4">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
        <p className="text-sm text-muted-foreground">Loading…</p>
      </div>
    );
  }

  if (!isAuthenticated) {
    const redirectUrl = `/checkout?plan=${plan}`;
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-background p-4 gap-4">
        <h1 className="text-xl font-semibold">Create an account first</h1>
        <p className="text-muted-foreground text-center max-w-sm">
          Sign up to proceed to checkout for <span className="font-semibold capitalize">{plan}</span>, or sign in if you already have an account.
        </p>
        <div className="flex gap-3">
          <Link href={`/signup?redirect=${encodeURIComponent(redirectUrl)}`}>
            <Button variant="primary">Create account</Button>
          </Link>
          <Link href={`/login?redirect=${encodeURIComponent(redirectUrl)}`}>
            <Button variant="outline">Sign in</Button>
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-background p-4 gap-4">
      <h1 className="text-2xl font-bold">Checkout</h1>
      <p className="text-muted-foreground text-center">
        Redirecting you to secure Stripe Checkout for <span className="font-semibold capitalize">{plan}</span>…
      </p>
      {checkoutMutation.isPending && <Loader2 className="h-8 w-8 animate-spin text-primary" />}
      {error && (
        <div className="max-w-md text-center space-y-4">
          <p className="text-sm text-destructive">
            {error.includes("not configured") || error.includes("Checkout is not configured")
              ? "Payment is not set up yet. The owner needs to add Stripe keys and product IDs in the server configuration."
              : error}
          </p>
          <Button variant="primary" onClick={() => { setError(null); checkoutMutation.mutate(plan); }}>
            Try again
          </Button>
        </div>
      )}
    </div>
  );
}
