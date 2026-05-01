import { BookOpen, FileText, Shield } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";

type ExitSettingsResponse = {
  ok: boolean;
  stopLossPct?: number;
  trailActivatePct?: number;
  trailDrawdownPct?: number;
  fixedTakeProfitPct?: number | null;
  maxHoldDays?: number;
  trailingDisabled?: boolean;
};

function ActiveExitSettingsCard() {
  const q = useQuery<ExitSettingsResponse>({
    queryKey: ["/api/strategy/exit-settings"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/strategy/exit-settings");
      return res.json();
    },
    retry: false,
    staleTime: 60_000,
  });

  if (q.isPending) {
    return (
      <div className="rounded-xl border border-border bg-muted/10 px-4 py-3 text-sm text-muted-foreground">
        Loading active exit rules…
      </div>
    );
  }

  if (q.isError || !q.data?.ok) {
    return (
      <div className="rounded-xl border border-border bg-muted/10 px-4 py-3 text-sm text-muted-foreground">
        Sign in to view the server&apos;s active auto-exit settings (stop loss, trailing, optional fixed target, max hold days).
      </div>
    );
  }

  const d = q.data;
  return (
    <div className="rounded-xl border border-primary/25 bg-primary/5 px-4 py-4 text-sm">
      <h2 className="font-display font-semibold flex items-center gap-2 mb-3 text-foreground">
        <Shield className="w-4 h-4 text-primary" />
        Active auto-exit rules (live + historical engine)
      </h2>
      <ul className="font-mono text-[11px] sm:text-xs space-y-1.5 text-muted-foreground">
        <li>
          <span className="text-foreground/90">Stop loss:</span> {d.stopLossPct}% on premium (long options)
        </li>
        <li>
          <span className="text-foreground/90">Trailing arms after peak P&amp;L ≥</span> {d.trailActivatePct}%
        </li>
        <li>
          <span className="text-foreground/90">Trailing exit:</span> current ≤ peak − {d.trailDrawdownPct} percentage points
        </li>
        <li>
          <span className="text-foreground/90">Fixed take-profit bank:</span>{" "}
          {d.fixedTakeProfitPct == null
            ? "off"
            : `${d.fixedTakeProfitPct}% (only until peak reaches trailing arm level)`}
        </li>
        <li>
          <span className="text-foreground/90">Max hold (daily simulation):</span> {d.maxHoldDays} sessions
        </li>
        <li>
          <span className="text-foreground/90">Trailing exits:</span> {d.trailingDisabled ? "disabled" : "enabled"}
        </li>
      </ul>
      <p className="mt-3 text-[10px] text-muted-foreground/80 leading-relaxed">
        Defaults: bank on a retrace through the fixed target (usually 20%) until peak P&amp;L reaches the trailing arm level (usually 25%); above that, exits follow trailing only. Override via{" "}
        <code className="text-primary/90">POSITION_*</code> in{" "}
        <code className="text-primary/90">shared/position-exit-config.ts</code>{" "}
        (<code className="text-primary/90">POSITION_FIXED_TAKE_PROFIT_PCT=off</code> disables the bank).
      </p>
    </div>
  );
}

type NumberedCallout = {
  n: number;
  title: string;
  body: string;
};

type AnnotatedFigure = {
  figureTitle: string;
  imageSrc: string;
  imageAlt: string;
  numberedCallouts?: NumberedCallout[];
  /** Prose breakdown when there are no numbered arrows on the image. */
  breakdownBullets?: string[];
};

type AlertLight = {
  key: string;
  meaning: string;
};

type GuideSection = {
  id: string;
  title: string;
  description: string;
  /** Single image sections (most guides). */
  imageSrc?: string;
  imageAlt?: string;
  numberedCallouts?: NumberedCallout[];
  /** Multi-image sections (e.g. Overview) — each figure has its own legend. */
  annotatedFigures?: AnnotatedFigure[];
  /** Brief alert-light glossary (e.g. Live Scanner). */
  alertLights?: AlertLight[];
  /** Prose breakdown for single-image sections (e.g. ORB Tracker). */
  breakdownBullets?: string[];
};

const sections: GuideSection[] = [
  {
    id: "overview",
    title: "Overview",
    description:
      "Annotated dashboard map: numbers 1–7 match red arrows on the screenshot; #8 explains the High Gamma Alerts stat card on the summary row. Figure 1 covers the top bar, stats, and main flow; figure 2 covers the alert table and right-hand widgets.",
    annotatedFigures: [
      {
        figureTitle: "Figure 1 — Top bar, summary stats & main flow",
        imageSrc: "/how-to/overview-dashboard-numbered.png",
        imageAlt: "Profit Snipe dashboard with numbered arrows for nav, sentiment, market clock, journal, stats row, live flow, and volume chart",
        numberedCallouts: [
          {
            n: 1,
            title: "How to Use",
            body: "Opens this guide—step-by-step documentation for Profit Snipe features and workflows.",
          },
          {
            n: 2,
            title: "Backtest Results",
            body: "Jumps to strategy performance reports: today’s live-style backtest plus longer historical runs and stats.",
          },
          {
            n: 3,
            title: "Market sentiment (e.g. NEUTRAL)",
            body: "Quick headline read of overall market tone so you can align flow reading with the broader tape.",
          },
          {
            n: 4,
            title: "Market status & countdown",
            body: "Shows whether the session is open or closed, current ET context, and time until the next regular session open.",
          },
          {
            n: 5,
            title: "Journal",
            body: "Opens the trade journal to log trades and notes and review how setups played out over time.",
          },
          {
            n: 6,
            title: "Live Order Flow",
            body: "Main real-time table of options prints: time, ticker, strike, premium, size, open interest, IV, gamma, and scanner tags.",
          },
          {
            n: 7,
            title: "Volume Distribution",
            body: "Bar chart for the most active symbols; green vs red segments compare call vs put volume for a fast bias check.",
          },
          {
            n: 8,
            title: "High Gamma Alerts",
            body: "Stat card in the row above the main feed: how many prints currently have option gamma above 0.05—usually short-dated, near-the-money contracts where delta swings fast and pin risk is elevated. Click the card to open a list sorted by gamma; click any row for the full strategy breakdown.",
          },
        ],
      },
      {
        figureTitle: "Figure 2 — Live feed rows & right sidebar",
        imageSrc: "/how-to/overview-dashboard-sidebar-numbered.png",
        imageAlt: "Scanner feed with gamma widget, watchlist, opening range panel control, and per-row notification toggle",
        numberedCallouts: [
          {
            n: 1,
            title: "Gamma Distribution",
            body: "Per-symbol gamma exposure chart (e.g. spot vs strikes): put/call volume context, live price, and Analyze Trade to dig into the highlighted contract.",
          },
          {
            n: 2,
            title: "Watchlist",
            body: "Symbols you star from the feed show up here; use Filter feed to show only (or prioritize) watchlist names in the main table.",
          },
          {
            n: 3,
            title: "Opening range panel",
            body: "Opens the Opening Range (ORB) panel—the 30‑minute opening-range breakout strip with levels, breakout tags, and session context for the names in play.",
          },
          {
            n: 4,
            title: "Add to watchlist",
            body: "Click the star icon on any alert row to add that ticker to your watchlist so you can track it in the sidebar and filter the feed.",
          },
        ],
      },
    ],
  },
  {
    id: "live-scanner",
    title: "Live Options Flow Scanner",
    description: "How the real-time scanner detects unusual activity and filters signals.",
    imageSrc: "/how-to/live-scanner.png",
    alertLights: [
      { key: "ORB", meaning: "Opening range breakout—price broke above/below the first 15 minutes’ range." },
      { key: "γ", meaning: "Gamma meets minimum threshold (≥ 0.006)." },
      { key: "V/OI", meaning: "At least 1,000 contracts traded today, OI at least 1, and volume must be strictly greater than open interest." },
      { key: "$$$", meaning: "Notional value ≥ $90k." },
      { key: "BLK", meaning: "Block trade (≥ 175 contracts)." },
    ],
  },
  {
    id: "alert-detail",
    title: "Inside an Alert",
    description:
      "When you click an alert row, a detail panel opens with the full breakdown—why the signal fired, ORB context, and suggested strategies. Here’s what each part means.",
    annotatedFigures: [
      {
        figureTitle: "Contract info, signal conditions & opening range",
        imageSrc: "/how-to/alert-detail-signals.png",
        imageAlt: "META PUT alert detail showing signal conditions, ORB breakdown, and 30-day chart",
        breakdownBullets: [
          "Header: Ticker, option type (PUT/CALL), strike, expiry, IV, and gamma. PUT in red = bearish; CALL in green = bullish.",
          "Metrics: Rel. volume vs open interest (e.g. 492.8% means heavy conviction), premium per contract, and sentiment (SELL SIDE AGGRESSIVE = sellers were more aggressive).",
          "Signal conditions: Each of the five filters (ORB, γ, V/OI, $$$, BLK) shows pass/fail with live numbers—e.g. ORB shows price vs range, V/OI shows the ratio, $$$ shows notional premium flow.",
          "Opening range breakdown: ORB high, ORB low, current price, and range width. The bar shows where price sits vs the opening range; a confirmation line explains whether the breakout is bullish or bearish.",
          "30‑day chart: Spot price history and % change so you see the move in context.",
        ],
      },
      {
        figureTitle: "Strategy breakdown",
        imageSrc: "/how-to/alert-detail-strategies.png",
        imageAlt: "Strategy breakdown with single option, credit spread, and debit spread choices",
        breakdownBullets: [
          "Single option: The simplest play—BUY the same contract the flow detected. Shows mid cost, max risk ($182), and a short rationale (e.g. follow the PUT flow).",
          "Credit spread: Multi-leg income play (e.g. bear call spread). Sell a call, buy a higher call; collect premium if the stock stays below the sold strike. Shows legs, net credit, and max risk.",
          "Debit spread: Defined-risk directional play (e.g. bear put spread). Buy a put, sell a lower put; fixed max risk and max profit. Good when you want exposure with capped downside.",
          "Log This Trade: Records the setup in your journal for later review.",
        ],
      },
    ],
  },
  {
    id: "orb-panel",
    title: "ORB Opening Range Tracker",
    description:
      "The ORB (Opening Range Breakout) panel tracks where each symbol sits vs its first 15 minutes of trading. Symbols are sorted by proximity so the names closest to or just past their range boundaries appear first.",
    imageSrc: "/how-to/orb-tracker.png",
    imageAlt: "ORB Opening Range Tracker grid of symbol cards with H/L range, price, and proximity bar",
    breakdownBullets: [
      "Header: Total symbol count and sort order (by proximity). Use the summary badges to filter: Above ORB (green), Below ORB (red), or Inside Range (grey).",
      "Each card: Ticker, trade bias (CALL = bullish flow, PUT = bearish flow, BOTH = mixed), trend arrow, and current price. Price is green when above the opening high, red when below the opening low.",
      "H (High) and L (Low): The opening range high and low from the first 15 minutes. These define the breakout/breakdown levels.",
      "Proximity bar: Shows where price sits relative to H and L. A pill moves along (or outside) the bar—above the bar = breakout, below = breakdown.",
      "Percentage past: How far beyond the range boundary price has moved (e.g. 2.17% past low). Helps gauge conviction and follow-through.",
    ],
  },
  {
    id: "trade-journal",
    title: "Trade Journal",
    description:
      "How to record trades from alerts, save them to your journal, and log exits for P&L tracking. The main entry point is Log This Trade at the bottom of every alert’s Strategy section.",
    annotatedFigures: [
      {
        figureTitle: "Step 1 — Where to log a trade",
        imageSrc: "/how-to/journal-log-trade-link.png",
        imageAlt: "Log This Trade link at bottom of alert Strategy section",
        breakdownBullets: [
          "At the bottom of every alert (after the Strategy Breakdown), find Log This Trade—the book icon with cyan text.",
          "This opens the log form pre-filled with the alert’s contract (strike, expiry, strategy type).",
          "You can also open the Journal anytime from the main nav: click the Journal button (book icon) next to Market Status.",
        ],
      },
      {
        figureTitle: "Step 2 — Fill the log form & save",
        imageSrc: "/how-to/journal-log-form.png",
        imageAlt: "Log Trade form with fill price, notes, and Save to Journal",
        numberedCallouts: [
          {
            n: 1,
            title: "Est. fill price",
            body: "Shows mid price; adjust for slippage if needed (e.g. mid $1.82 → fill $1.91).",
          },
          {
            n: 2,
            title: "Notes (optional)",
            body: "Add rationale, setup notes, or context for later review.",
          },
          {
            n: 3,
            title: "Save to Journal",
            body: "Click to record the trade. Choose Single, Credit Spread, or Debit Spread to match the strategy you took.",
          },
        ],
      },
      {
        figureTitle: "Step 3 — View the entry & exit the trade",
        imageSrc: "/how-to/journal-entry-exit.png",
        imageAlt: "Trade Journal entry with Exit button",
        breakdownBullets: [
          "Saved trades appear in the Trade Journal with ticker, type (PUT/CALL), strike, expiry, entry price, and total invested.",
          "Target price is shown when available. Use the Exit button when you close the position.",
        ],
      },
      {
        figureTitle: "Step 4 — Enter exit price to close",
        imageSrc: "/how-to/journal-exit-price-input.png",
        imageAlt: "Exit price input field to record closing trade",
        breakdownBullets: [
          "Enter your exit price per share in the field at the bottom of the entry, then confirm.",
          "The journal calculates P&L, updates your stats (winners, losers, profit factor), and marks the trade as closed.",
        ],
      },
      {
        figureTitle: "Step 5 — Review performance",
        imageSrc: "/how-to/journal-performance.png",
        imageAlt: "Trade Journal performance summary and closed trade",
        breakdownBullets: [
          "Top stats show: winners vs losers, % win rate, total gain/loss, profit, profit factor, and average return.",
          "Each closed entry shows entry price, exit price, invested amount, and realized P&L (+$59, +30.89%).",
          "Use the journal to track which setups work and refine your strategy over time.",
        ],
      },
    ],
  },
];

export function HowToUse() {
  return (
    <div className="max-w-[1600px] mx-auto p-4 md:p-6 lg:p-8">
      <div className="mb-10">
        <h1 className="text-3xl font-display font-bold flex items-center gap-3">
          <BookOpen className="w-8 h-8 text-primary" />
          How to Use Guide
        </h1>
        <p className="mt-2 text-muted-foreground max-w-2xl">
          Step-by-step breakdown of each feature. Add images, diagrams, and video walkthroughs below.
        </p>
      </div>

      <div className="mb-6">
        <ActiveExitSettingsCard />
      </div>

      <div className="space-y-12">
        {sections.map((section) => (
          <section
            key={section.id}
            id={section.id}
            className="rounded-xl border border-border bg-card/40 p-6 md:p-8"
          >
            <h2 className="text-xl font-semibold flex items-center gap-2">
              <FileText className="w-5 h-5 text-primary" />
              {section.title}
            </h2>
            <p className="mt-2 text-muted-foreground">{section.description}</p>

            {section.annotatedFigures && section.annotatedFigures.length > 0 ? (
              <div className="mt-8 space-y-12">
                {section.annotatedFigures.map((fig) => (
                  <div key={fig.figureTitle}>
                    <h3 className="text-sm font-semibold text-foreground mb-4">{fig.figureTitle}</h3>
                    <div className="rounded-lg border border-border/60 bg-muted/10 p-2 sm:p-3">
                      <img
                        src={fig.imageSrc}
                        alt={fig.imageAlt}
                        className="block h-auto max-w-full w-auto mx-auto rounded-md"
                        loading="lazy"
                        decoding="async"
                      />
                    </div>
                    <div className="mt-6">
                      {fig.numberedCallouts && fig.numberedCallouts.length > 0 ? (
                        <>
                          <h4 className="text-xs font-semibold text-foreground uppercase tracking-wide mb-3">
                            What each number means
                          </h4>
                          <ol className="list-decimal list-outside space-y-3 pl-5 text-sm sm:text-base text-muted-foreground marker:text-primary marker:font-semibold">
                            {fig.numberedCallouts.map((c) => (
                              <li key={`${fig.figureTitle}-${c.n}`} className="pl-1">
                                <span className="font-medium text-foreground">{c.title}</span>
                                <span className="text-muted-foreground"> — {c.body}</span>
                              </li>
                            ))}
                          </ol>
                        </>
                      ) : fig.breakdownBullets && fig.breakdownBullets.length > 0 ? (
                        <>
                          <h4 className="text-xs font-semibold text-foreground uppercase tracking-wide mb-3">
                            What you’re seeing
                          </h4>
                          <ul className="list-disc list-outside space-y-2 pl-5 text-sm sm:text-base text-muted-foreground">
                            {fig.breakdownBullets.map((bullet, i) => (
                              <li key={`${fig.figureTitle}-${i}`} className="pl-1">{bullet}</li>
                            ))}
                          </ul>
                        </>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <>
                {section.imageSrc && (
                  <div className="mt-6 rounded-lg border border-border/60 bg-muted/10 p-2 sm:p-3">
                    <img
                      src={section.imageSrc}
                      alt={section.imageAlt ?? section.title}
                      className="block h-auto max-w-full w-auto mx-auto rounded-md"
                      loading="lazy"
                      decoding="async"
                    />
                  </div>
                )}

                {section.numberedCallouts && section.numberedCallouts.length > 0 && (
                  <div className="mt-8">
                    <h3 className="text-sm font-semibold text-foreground uppercase tracking-wide mb-4">
                      What each number means
                    </h3>
                    <ol className="list-decimal list-outside space-y-3 pl-5 text-sm sm:text-base text-muted-foreground marker:text-primary marker:font-semibold">
                      {section.numberedCallouts.map((c) => (
                        <li key={c.n} className="pl-1">
                          <span className="font-medium text-foreground">{c.title}</span>
                          <span className="text-muted-foreground"> — {c.body}</span>
                        </li>
                      ))}
                    </ol>
                  </div>
                )}

                {section.alertLights && section.alertLights.length > 0 && (
                  <div className="mt-8">
                    <h3 className="text-sm font-semibold text-foreground uppercase tracking-wide mb-4">
                      Alert lights
                    </h3>
                    <ul className="space-y-2 text-sm sm:text-base text-muted-foreground">
                      {section.alertLights.map((light) => (
                        <li key={light.key} className="flex items-baseline gap-2">
                          <span className="font-mono font-bold text-foreground shrink-0">{light.key}</span>
                          <span>{light.meaning}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {section.breakdownBullets && section.breakdownBullets.length > 0 && (
                  <div className="mt-8">
                    <h3 className="text-sm font-semibold text-foreground uppercase tracking-wide mb-4">
                      How it works
                    </h3>
                    <ul className="list-disc list-outside space-y-2 pl-5 text-sm sm:text-base text-muted-foreground">
                      {section.breakdownBullets.map((bullet, i) => (
                        <li key={i} className="pl-1">{bullet}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            )}

          </section>
        ))}

        <div className="mt-12 space-y-6 text-lg md:text-xl text-muted-foreground max-w-3xl">
          <p>
            We're always building and improving, and we genuinely welcome any feedback on how we can
            make this even better for you. New features, better tools, smarter insights—everything we
            do is with the goal of helping you win.
          </p>
          <p>
            At the end of the day, this is bigger than just trading. This is your way of taking back
            control—outsmarting Wall Street and all the noise and scams online by becoming a
            consistently profitable trader.
          </p>
        </div>
      </div>
    </div>
  );
}
