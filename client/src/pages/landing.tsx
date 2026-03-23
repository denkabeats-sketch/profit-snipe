import { useLocation } from "wouter";
import { Button } from "@/components/ui-elements";
import { PublicLayout } from "@/components/public-layout";

export function Landing() {
  const [, setLocation] = useLocation();

  return (
    <PublicLayout>
    <div className="flex-1 flex flex-col items-center justify-center bg-background p-4 gap-8">
      <div className="text-center space-y-2">
        <h1 className="text-3xl font-bold tracking-tight">Profit Snipe</h1>
        <p className="text-muted-foreground">Sign in or create an account to get started</p>
      </div>
      <div className="flex flex-col sm:flex-row gap-4 w-full max-w-sm">
        <Button
          variant="primary"
          className="w-full"
          onClick={() => setLocation("/login")}
        >
          Sign in
        </Button>
        <Button
          variant="outline"
          className="w-full"
          onClick={() => setLocation("/signup")}
        >
          Create account
        </Button>
      </div>
      <Button
        variant="ghost"
        className="text-muted-foreground hover:text-foreground"
        onClick={() => setLocation("/pricing")}
      >
        Choose your plan
      </Button>
    </div>
    </PublicLayout>
  );
}
