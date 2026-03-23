## Packages
date-fns | Date formatting for timestamps
recharts | Financial data visualization and charts
clsx | Class name utility
tailwind-merge | Tailwind class merging

## Notes
App relies on polling GET /api/trades every 3 seconds for live dashboard updates.
Numeric fields from the API (gamma, premium, impliedVolatility) are correctly cast to numbers on the frontend.
