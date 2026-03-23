import { z } from "zod";
import { insertOptionTradeSchema, optionTrades } from "./schema";

export const errorSchemas = {
  validation: z.object({
    message: z.string(),
    field: z.string().optional(),
  }),
  notFound: z.object({
    message: z.string(),
  }),
  internal: z.object({
    message: z.string(),
  }),
};

export const api = {
  trades: {
    list: {
      method: "GET" as const,
      path: "/api/trades" as const,
      responses: {
        200: z.array(z.custom<typeof optionTrades.$inferSelect>()),
      },
    },
    latest: {
      method: "GET" as const,
      path: "/api/trades/latest" as const,
      responses: {
        200: z.custom<typeof optionTrades.$inferSelect>(),
        404: errorSchemas.notFound,
      },
    },
  },
};

export function buildUrl(path: string, params?: Record<string, string | number>): string {
  let url = path;
  if (params) {
    Object.entries(params).forEach(([key, value]) => {
      if (url.includes(`:${key}`)) {
        url = url.replace(`:${key}`, String(value));
      }
    });
  }
  return url;
}

export type OptionTradeResponse = z.infer<typeof api.trades.list.responses[200]>[0];
export type OptionTradesListResponse = z.infer<typeof api.trades.list.responses[200]>;
