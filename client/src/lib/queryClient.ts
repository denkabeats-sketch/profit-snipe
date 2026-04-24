import { QueryClient, QueryFunction } from "@tanstack/react-query";
const DEBUG_API = import.meta.env.DEV && import.meta.env.VITE_DEBUG_API === "1";

async function throwIfResNotOk(res: Response) {
  if (!res.ok) {
    const text = (await res.text()) || res.statusText;
    throw new Error(`${res.status}: ${text}`);
  }
}

export async function apiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
): Promise<Response> {
  // Use production URL for API calls
  const baseUrl = import.meta.env.PROD ? "https://profitsnipe.net" : "";
  const fullUrl = url.startsWith("http") ? url : `${baseUrl}${url}`;
  
  if (DEBUG_API) console.log("API REQUEST:", method, fullUrl);
  
  try {
    const res = await fetch(fullUrl, {
      method,
      headers: data ? { "Content-Type": "application/json" } : {},
      body: data ? JSON.stringify(data) : undefined,
      credentials: "include",
      // Add timeout to prevent hanging requests
      signal: AbortSignal.timeout(10000), // 10 second timeout
    });
    
    if (DEBUG_API) console.log("API RESPONSE:", res.status, res.statusText);
    await throwIfResNotOk(res);
    return res;
  } catch (err) {
    if (DEBUG_API) console.error("API ERROR:", err);
    throw err;
  }
}

type UnauthorizedBehavior = "returnNull" | "throw";
export const getQueryFn: <T>(options: {
  on401: UnauthorizedBehavior;
}) => QueryFunction<T> =
  ({ on401: unauthorizedBehavior }) =>
  async ({ queryKey }) => {
    // Use production URL for API calls
    const baseUrl = import.meta.env.PROD ? "https://profitsnipe.net" : "";
    const url = queryKey.join("/") as string;
    const fullUrl = url.startsWith("http") ? url : `${baseUrl}${url}`;
    
    if (DEBUG_API) console.log("QUERY REQUEST:", fullUrl);
    
    try {
      const res = await fetch(fullUrl, {
        credentials: "include",
        signal: AbortSignal.timeout(10000), // 10 second timeout
      });

      if (DEBUG_API) console.log("QUERY RESPONSE:", res.status, res.statusText);
      
      if (unauthorizedBehavior === "returnNull" && res.status === 401) {
        return null;
      }

      await throwIfResNotOk(res);
      return await res.json();
    } catch (err) {
      if (DEBUG_API) console.error("QUERY ERROR:", err);
      throw err;
    }
  };

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: getQueryFn({ on401: "throw" }),
      refetchInterval: false,
      refetchOnWindowFocus: false,
      staleTime: Infinity,
      retry: false,
    },
    mutations: {
      retry: false,
    },
  },
});
