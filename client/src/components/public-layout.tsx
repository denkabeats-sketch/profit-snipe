import { Link, useLocation } from "wouter";
import { Button } from "@/components/ui-elements";
import { Radar, BookOpen, BarChart2, LayoutDashboard } from "lucide-react";
import { cn } from "@/lib/utils";

// Public tabs: Dashboard links to login (no dashboard access), How to Use & Backtest are previewable
const PUBLIC_TABS = [
  { path: "/login", label: "Dashboard", icon: LayoutDashboard },
  { path: "/guide", label: "How to Use", icon: BookOpen },
  { path: "/backtest-results", label: "Backtest Results", icon: BarChart2 },
] as const;

export function PublicLayout({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();

  return (
    <div className="min-h-screen flex flex-col">
      <header className="sticky top-0 z-40 border-b border-border/50 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60">
        <div className="max-w-[1600px] mx-auto px-4 md:px-6 lg:px-8 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <Link href="/pricing" className="flex items-center gap-3 hover:opacity-90 transition-opacity">
              <div className="bg-primary/20 p-2 rounded-lg box-glow text-primary">
                <Radar className="w-6 h-6" />
              </div>
              <div>
                <h1 className="text-xl font-display font-bold bg-gradient-to-r from-white to-white/60 bg-clip-text text-transparent">
                  PROFIT SNIPE
                </h1>
                <p className="text-xs text-muted-foreground">Options Flow & Unusual Activity</p>
              </div>
            </Link>

            <nav className="flex items-center gap-1 ml-2 sm:ml-6" aria-label="Main navigation">
              {PUBLIC_TABS.map(({ path, label, icon: Icon }) => {
                const isActive = location === path || (path === "/guide" && location.startsWith("/guide")) || (path === "/backtest-results" && location.startsWith("/backtest-results"));
                return (
                  <Link key={path} href={path}>
                    <span
                      className={cn(
                        "flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-medium transition-colors",
                        isActive
                          ? "bg-primary/20 text-primary"
                          : "text-muted-foreground hover:text-foreground hover:bg-muted/50"
                      )}
                    >
                      <Icon className="w-4 h-4" />
                      {label}
                    </span>
                  </Link>
                );
              })}
            </nav>
          </div>

          <div className="flex items-center gap-2 pl-2 border-l border-border">
            <Link href="/login">
              <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground">
                Sign in
              </Button>
            </Link>
            <Link href="/signup">
              <Button variant="primary" size="sm">
                Create account
              </Button>
            </Link>
          </div>
        </div>
      </header>

      <main className="flex-1">{children}</main>
    </div>
  );
}

