import { Link, useLocation } from "wouter";
import { Button } from "@/components/ui-elements";
import { Radar, BookOpen, BarChart2, LayoutDashboard } from "lucide-react";
import { cn } from "@/lib/utils";

// Public tabs: Dashboard routes to home and auth guards decide whether to show landing or dashboard.
const PUBLIC_TABS = [
  { path: "/", label: "Dashboard", icon: LayoutDashboard },
  { path: "/guide", label: "How to Use", icon: BookOpen },
  { path: "/backtest-results", label: "Backtest Results", icon: BarChart2 },
] as const;

export function PublicLayout({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();

  return (
    <div className="min-h-screen flex flex-col">
      <header className="sticky top-0 z-40 border-b border-border/50 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60">
        <div className="max-w-[1600px] mx-auto px-3 sm:px-4 md:px-6 lg:px-8 py-3 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <Link href="/pricing" className="flex items-center gap-3 hover:opacity-90 transition-opacity">
              <div className="bg-primary/20 p-2 rounded-lg box-glow text-primary">
                <Radar className="w-6 h-6" />
              </div>
              <div>
                <h1 className="text-lg sm:text-xl font-display font-bold bg-gradient-to-r from-white to-white/60 bg-clip-text text-transparent">
                  PROFIT SNIPE
                </h1>
                <p className="hidden sm:block text-xs text-muted-foreground">Options Flow & Unusual Activity</p>
              </div>
            </Link>
            <div className="flex items-center gap-2">
              <Link href="/login">
                <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground px-2 sm:px-3">
                  Sign in
                </Button>
              </Link>
              <Link href="/signup">
                <Button variant="primary" size="sm" className="px-2.5 sm:px-3.5">
                  Create account
                </Button>
              </Link>
            </div>
          </div>

          <nav className="overflow-x-auto [scrollbar-width:none] [-ms-overflow-style:none]" aria-label="Main navigation">
            <div className="flex items-center gap-1 w-max pr-1">
              {PUBLIC_TABS.map(({ path, label, icon: Icon }) => {
                const isActive =
                  (path === "/" ? location === "/" : location === path) ||
                  (path === "/guide" && location.startsWith("/guide")) ||
                  (path === "/backtest-results" && location.startsWith("/backtest-results"));
                return (
                  <Link key={path} href={path}>
                    <span
                      className={cn(
                        "flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap",
                        isActive
                          ? "bg-primary/20 text-primary"
                          : "text-muted-foreground hover:text-foreground hover:bg-muted/50"
                      )}
                    >
                      <Icon className="w-4 h-4" />
                      <span className="hidden sm:inline">{label}</span>
                    </span>
                  </Link>
                );
              })}
            </div>
          </nav>
        </div>
      </header>

      <main className="flex-1">{children}</main>
    </div>
  );
}

