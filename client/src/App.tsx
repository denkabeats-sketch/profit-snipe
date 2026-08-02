import { useEffect } from "react";
import { Switch, Route, useLocation } from "wouter";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import NotFound from "@/pages/not-found";
import { Dashboard } from "@/pages/dashboard";
import { HowToUse } from "@/pages/how-to-use";
import { BacktestResults } from "@/pages/backtest-results";
import { BacktestPreview } from "@/pages/backtest-preview";
import { ResearchDashboard } from "@/pages/research";
import { Landing } from "@/pages/landing";
import { Login } from "@/pages/login";
import { Signup } from "@/pages/signup";
import { Pricing } from "@/pages/pricing";
import { Checkout } from "@/pages/checkout";
import { CheckoutSuccess } from "@/pages/checkout-success";
import { useAuth } from "@/hooks/use-auth";
import { AuthenticatedLayout } from "@/components/authenticated-layout";
import { PublicLayout } from "@/components/public-layout";
import { Loader2 } from "lucide-react";

const PAID_PLANS = ["starter", "pro", "premium"] as const;

function AuthGuard({ children }: { children: React.ReactNode }) {
  const { user, isAuthenticated, isLoading } = useAuth();
  const [, setLocation] = useLocation();

  useEffect(() => {
    if (!isLoading && isAuthenticated && user) {
      const hasPaidPlan = user.plan != null && PAID_PLANS.includes(user.plan as typeof PAID_PLANS[number]);
      if (!hasPaidPlan) setLocation("/pricing");
    }
  }, [isLoading, isAuthenticated, user, setLocation]);

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (!isAuthenticated) return null;
  const hasPaidPlan = user && user.plan != null && PAID_PLANS.includes(user.plan as typeof PAID_PLANS[number]);
  if (!hasPaidPlan) return null;
  return <>{children}</>;
}

function useAuthenticatedRoute() {
  const { user, isAuthenticated, isLoading } = useAuth();
  const [, setLocation] = useLocation();

  useEffect(() => {
    if (!isLoading && isAuthenticated && user) {
      const hasPaidPlan = user.plan != null && PAID_PLANS.includes(user.plan as typeof PAID_PLANS[number]);
      if (!hasPaidPlan) setLocation("/pricing");
    }
  }, [isLoading, isAuthenticated, user, setLocation]);

  if (isLoading) {
    return { ready: false, content: null };
  }
  if (!isAuthenticated) {
    return { ready: true, content: <Landing /> };
  }
  const hasPaidPlan = user && user.plan != null && PAID_PLANS.includes(user.plan as typeof PAID_PLANS[number]);
  if (!hasPaidPlan) {
    return { ready: true, content: null };
  }
  return { ready: true, content: "authenticated" };
}

function HomeRoute() {
  const { ready, content } = useAuthenticatedRoute();
  if (!ready) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (content && content !== "authenticated") return content;
  return (
    <AuthenticatedLayout>
      <Dashboard />
    </AuthenticatedLayout>
  );
}

function GuideRoute() {
  const { ready, content } = useAuthenticatedRoute();
  if (!ready) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (content === "authenticated") {
    return (
      <AuthenticatedLayout>
        <HowToUse />
      </AuthenticatedLayout>
    );
  }
  return (
    <PublicLayout>
      <HowToUse />
    </PublicLayout>
  );
}

function BacktestRoute() {
  const { ready, content } = useAuthenticatedRoute();

  if (!ready) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (content !== "authenticated") {
    return (
      <PublicLayout>
        <BacktestPreview />
      </PublicLayout>
    );
  }
  return (
    <AuthenticatedLayout>
      <BacktestResults />
    </AuthenticatedLayout>
  );
}

function ResearchRoute() {
  const { ready, content } = useAuthenticatedRoute();
  if (!ready) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (content !== "authenticated") return content;
  return (
    <AuthenticatedLayout>
      <ResearchDashboard />
    </AuthenticatedLayout>
  );
}

function Router() {
  return (
    <Switch>
      <Route path="/login" component={Login} />
      <Route path="/signup" component={Signup} />
      <Route path="/pricing" component={Pricing} />
      <Route path="/checkout/success" component={CheckoutSuccess} />
      <Route path="/checkout" component={Checkout} />
      <Route path="/guide" component={GuideRoute} />
      <Route path="/research" component={ResearchRoute} />
      <Route path="/backtest-results" component={BacktestRoute} />
      <Route path="/backtest" component={BacktestRoute} />
      <Route path="/">
        <HomeRoute />
      </Route>
      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <Toaster />
        <Router />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;

