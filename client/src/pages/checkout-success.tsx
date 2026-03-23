import { useEffect } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui-elements";
import { CheckCircle2 } from "lucide-react";

export function CheckoutSuccess() {
  const qc = useQueryClient();

  useEffect(() => {
    qc.invalidateQueries({ queryKey: ["/api/auth/me"] });
  }, [qc]);

  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-background p-4 gap-6">
      <CheckCircle2 className="h-16 w-16 text-emerald-500" />
      <div className="text-center space-y-2">
        <h1 className="text-2xl font-bold">Payment successful</h1>
        <p className="text-muted-foreground max-w-md">
          Your subscription is active. If the app doesn&apos;t update right away, refresh the page.
        </p>
      </div>
      <Link href="/">
        <Button variant="primary">Go to dashboard</Button>
      </Link>
    </div>
  );
}
