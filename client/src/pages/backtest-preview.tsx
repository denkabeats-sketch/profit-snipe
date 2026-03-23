import { BacktestGalleryPage } from "@/components/backtest-gallery-page";

/** Public route: same static gallery as subscribers, plus signup CTA. */
export function BacktestPreview() {
  return <BacktestGalleryPage variant="public" />;
}
