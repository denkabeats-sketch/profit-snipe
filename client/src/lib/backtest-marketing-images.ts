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
  highlights: string[];
}[] = [
  {
    id: "mar17",
    date: "Tuesday, Mar 17",
    title: "3-Month Polygon (All)",
    description: "As shown in the screenshot: 292 trades · 38 symbols · 83% win rate · 2.11× profit factor.",
    imageSrc: "/marketing/backtest-mar17.png",
    highlights: [
      "Baseline snapshot before our latest live-trading filter tighten.",
      "Use this image as the reference point for later comparison.",
    ],
  },
  {
    id: "mar18",
    date: "Wednesday, Mar 18",
    title: "Closing Bell Report",
    description:
      "As shown in the screenshot: 28 decisive closes · 86% win rate · +$642 total P&L · Today's Live tab.",
    imageSrc: "/marketing/backtest-mar18.png",
    highlights: [
      "Daily closeout view focused on realized closes, not the full 3-month matrix.",
      "Good for evaluating same-day execution quality and close discipline.",
    ],
  },
  {
    id: "mar19",
    date: "Thursday, Mar 19",
    title: "Today's Live",
    description: "As shown in the screenshot: 34 decisive closes · 91% win rate · +$1,070 total P&L · 20 open positions.",
    imageSrc: "/marketing/backtest-mar19.png",
    highlights: [
      "Intraday view with open positions still active at capture time.",
      "Useful for monitoring live signal quality before final closeout.",
    ],
  },
  {
    id: "mar20",
    date: "Friday, Mar 20",
    title: "Closing Bell Report",
    description: "As shown in the screenshot: 81 decisive closes · 83% win rate · +$1,217 total P&L.",
    imageSrc: "/marketing/backtest-mar20.png",
    highlights: [
      "After tightening live-trading filters, our latest 3-month backtest snapshot improved versus the earlier baseline image.",
      "Filter updates are designed to cut lower-quality setups and improve consistency, not to overfit.",
      "Backtest results are historical and can vary by market regime; they are not guaranteed future performance.",
    ],
  },
];
