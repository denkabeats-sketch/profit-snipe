import { useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/components/ui-elements";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PublicLayout } from "@/components/public-layout";

export function Signup() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [, setLocation] = useLocation();
  const search = useSearch();
  const params = new URLSearchParams(search);
  const raw = params.get("redirect") || "/pricing";
  const redirect = raw.startsWith("/") && !raw.startsWith("//") ? raw : "/pricing";
  const { register, login, registerError, isRegistering, isAuthenticated, isLoading } = useAuth();

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (password !== confirm) return;
    try {
      await register({ email: email.trim(), password });
      await login({ email: email.trim(), password });
      window.location.href = redirect;
    } catch {
      // Error shown via registerError
    }
  }

  const match = password === confirm;
  const showMismatch = confirm.length > 0 && !match;

  return (
    <PublicLayout>
    <div className="flex-1 flex items-center justify-center bg-background p-4">
      <div className="w-full max-w-sm space-y-8">
        <div className="text-center">
          <h1 className="text-2xl font-bold tracking-tight">Create account</h1>
          <p className="mt-1 text-sm text-muted-foreground">Sign up for Profit Snipe</p>
        </div>
        <form onSubmit={handleSubmit} className="space-y-4 rounded-xl border border-border bg-card/60 p-6">
          <div className="space-y-2">
            <Label htmlFor="email">Email</Label>
            <Input
              id="email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              required
              className="w-full"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="password">Password</Label>
            <Input
              id="password"
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Min 8 characters"
              minLength={8}
              required
              className="w-full"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="confirm">Confirm password</Label>
            <Input
              id="confirm"
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              placeholder="Repeat password"
              required
              className="w-full"
            />
            {showMismatch && <p className="text-sm text-destructive">Passwords don&apos;t match</p>}
          </div>
          {registerError && (
            <p className="text-sm text-destructive">{registerError}</p>
          )}
          <Button
            type="submit"
            variant="primary"
            className="w-full"
            disabled={isRegistering || showMismatch}
          >
            {isRegistering ? "Creating account…" : "Create account"}
          </Button>
        </form>
        <p className="text-center text-sm text-muted-foreground">
          Already have an account?{" "}
          <Link href={redirect !== "/pricing" ? `/login?redirect=${encodeURIComponent(redirect)}` : "/login"} className="text-primary hover:underline">
            Sign in
          </Link>
        </p>
      </div>
    </div>
    </PublicLayout>
  );
}
