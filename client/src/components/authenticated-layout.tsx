import { Link, useLocation } from "wouter";
import { Button } from "@/components/ui-elements";
import { Radar, BookOpen, BarChart2, LogOut, LayoutDashboard, FlaskConical } from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { cn } from "@/lib/utils";

const BASE_TABS = [
  { path: "/", label: "Dashboard", icon: LayoutDashboard },
  { path: "/guide", label: "How to Use", icon: BookOpen },
  { path: "/backtest-results", label: "Backtest Results", icon: BarChart2 },
] as const;

const ADMIN_TABS = [
  { path: "/research", label: "Research", icon: FlaskConical },
] as const;

export function AuthenticatedLayout({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();
  const { user, logout } = useAuth();
  const plan = user?.plan ?? "starter";
  const tabs = user?.isAdmin ? [...BASE_TABS, ...ADMIN_TABS] : [...BASE_TABS];

  return (
    <div className="min-h-screen flex flex-col">
      {/* Top header with logo and tabs */}
      <header className="sticky top-0 z-40 border-b border-border/50 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60">
        <div className="max-w-[1600px] mx-auto px-3 sm:px-4 md:px-6 lg:px-8 py-3 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <Link href="/" className="flex items-center gap-3 hover:opacity-90 transition-opacity">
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
            <div className="flex items-center gap-2 sm:gap-3">
              <Link href="/pricing">
                <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-primary/20 text-primary cursor-pointer hover:bg-primary/30">
                  {plan}
                </span>
              </Link>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => logout()}
                className="gap-1.5 text-muted-foreground hover:text-foreground px-2 sm:px-3"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Log out</span>
              </Button>
            </div>
          </div>

          <div className="flex items-center gap-3 min-w-0">
            <nav className="flex-1 min-w-0 overflow-x-auto [scrollbar-width:none] [-ms-overflow-style:none]" aria-label="Main navigation">
              <div className="flex items-center gap-1 w-max pr-1">
              {tabs.map(({ path, label, icon: Icon }) => {
                const isActive = path === "/" ? location === "/" : location.startsWith(path);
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
            <span className="hidden md:inline text-xs text-muted-foreground truncate max-w-[220px]">{user?.email}</span>
          </div>
        </div>
      </header>

      <main className="flex-1">{children}</main>
    </div>
  );
}

