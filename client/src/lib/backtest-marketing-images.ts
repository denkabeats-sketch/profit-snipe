/**
 * Backtest screenshots in real calendar order.
 * Each `date` must match the date shown inside that PNG (see header of the screenshot).
 *
 * Files live in `client/public/marketing/`.
 */
export const BACKTEST_SECTIONS: {
  id: string;
  date: string;
  title: string;
  description: string;
  imageSrc: string;
  highlights?: string[];
  comparisonImageSrc?: string;
}[] = [
  {
    id: "mar17",
    date: "Tuesday, Mar 17",
    title: "Multi-Symbol Backtest (Reference)",
    description: "As shown in the screenshot: 292 trades · 38 symbols · 83% win rate · 2.11× profit factor (historical marketing snapshot).",
    imageSrc: "/marketing/backtest-mar17.png",
    highlights: [
      "Baseline snapshot before our latest live-trading filter tighten.",
      "Latest run after tightening filters improved to 293 trades, 87% win rate, and 2.53x profit factor.",
      "Use this image as the baseline reference for comparison.",
      "Backtest results are historical and can vary by market regime; they are not guaranteed future performance.",
    ],
    comparisonImageSrc: "/marketing/backtest-mar23.png",
  },
  {
    id: "mar18",
    date: "Wednesday, Mar 18",
    title: "Closing Bell Report",
    description:
      "As shown in the screenshot: 28 decisive closes · 86% win rate · +$642 total P&L · Today's Live tab.",
    imageSrc: "/marketing/backtest-mar18.png",
  },
  {
    id: "mar19",
    date: "Thursday, Mar 19",
    title: "Today's Live",
    description: "As shown in the screenshot: 34 decisive closes · 91% win rate · +$1,070 total P&L · 20 open positions.",
    imageSrc: "/marketing/backtest-mar19.png",
  },
  {
    id: "mar20",
    date: "Friday, Mar 20",
    title: "Closing Bell Report",
    description: "As shown in the screenshot: 81 decisive closes · 83% win rate · +$1,217 total P&L.",
    imageSrc: "/marketing/backtest-mar20.png",
  },
];
