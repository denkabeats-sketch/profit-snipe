import { BacktestGalleryPage } from "@/components/backtest-gallery-page";

/** Static screenshots only — no interactive backtest on this route. */
export function BacktestResults() {
  return <BacktestGalleryPage variant="subscriber" />;
}
