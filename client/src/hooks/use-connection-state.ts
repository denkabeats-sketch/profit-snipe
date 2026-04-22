import { useState, useEffect, useCallback } from "react";
import { apiRequest } from "@/lib/queryClient";

type ConnectionState = "connecting" | "connected" | "reconnecting" | "error";

export function useConnectionState() {
  const [state, setState] = useState<ConnectionState>("connecting");
  const [lastError, setLastError] = useState<string | null>(null);
  const [isHealthy, setIsHealthy] = useState(false);

  const checkHealth = useCallback(async () => {
    try {
      console.log("HEALTH CHECK: Checking connection...");
      const res = await apiRequest("GET", "/api/health");
      const data = await res.json();
      
      console.log("HEALTH CHECK RESPONSE:", data);
      
      if (data.status === "ok") {
        setIsHealthy(true);
        setState("connected");
        setLastError(null);
        return true;
      } else {
        throw new Error(data.message || "Health check failed");
      }
    } catch (err) {
      console.error("HEALTH CHECK ERROR:", err);
      setIsHealthy(false);
      setLastError(err instanceof Error ? err.message : "Connection failed");
      setState("error");
      return false;
    }
  }, []);

  const reconnect = useCallback(async () => {
    if (state === "reconnecting") {
      console.log("RECONNECT: Already reconnecting, skipping...");
      return;
    }

    console.log("RECONNECT: Starting reconnection...");
    setState("reconnecting");
    
    // Add exponential backoff
    let attempts = 0;
    const maxAttempts = 5;
    const baseDelay = 2000; // 2 seconds
    
    while (attempts < maxAttempts) {
      attempts++;
      const delay = baseDelay * Math.pow(2, attempts - 1); // 2s, 4s, 8s, 16s, 32s
      
      console.log(`RECONNECT: Attempt ${attempts}/${maxAttempts} after ${delay}ms delay...`);
      
      try {
        await new Promise(resolve => setTimeout(resolve, delay));
        const success = await checkHealth();
        
        if (success) {
          console.log("RECONNECT: Successfully reconnected!");
          return;
        }
      } catch (err) {
        console.error(`RECONNECT: Attempt ${attempts} failed:`, err);
      }
    }
    
    console.error("RECONNECT: All attempts failed");
    setState("error");
  }, [state, checkHealth]);

  useEffect(() => {
    // Initial health check
    checkHealth();
  }, [checkHealth]);

  return {
    state,
    lastError,
    isHealthy,
    reconnect,
    checkHealth
  };
}
