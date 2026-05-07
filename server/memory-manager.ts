/**
 * Memory Manager - Prevents memory leaks and crashes
 * Implements bounded arrays, cleanup intervals, and monitoring
 */

// Configuration constants
export const MAX_ITEMS = 200;
export const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
export const MEMORY_THRESHOLD_MB = 500; // Alert threshold
export const MAX_OPTION_CHAIN_ITEMS = 3; // Keep only top 3 candidates

// In-memory bounded arrays
const boundedArrays = new Map<string, any[]>();
const cleanupTimestamps = new Map<string, number>();
let memoryManagerInterval: NodeJS.Timeout | null = null;

/**
 * Create or get a bounded array that automatically limits size
 */
export function getBoundedArray(key: string, maxSize: number = MAX_ITEMS): any[] {
  if (!boundedArrays.has(key)) {
    boundedArrays.set(key, []);
  }
  
  const arr = boundedArrays.get(key)!;
  // Enforce size limit
  while (arr.length > maxSize) {
    arr.shift();
  }
  
  return arr;
}

/**
 * Safely push to a bounded array with automatic size limiting
 */
export function boundedPush(key: string, item: any, maxSize: number = MAX_ITEMS): void {
  const arr = getBoundedArray(key, maxSize);
  arr.push(item);
  
  // Update cleanup timestamp
  cleanupTimestamps.set(key, Date.now());
}

/**
 * Clean up stale data from bounded arrays
 */
export function cleanupStaleData(maxAgeMs: number = CLEANUP_INTERVAL_MS): void {
  const now = Date.now();
  const keysToDelete: string[] = [];
  
  for (const [key, timestamp] of cleanupTimestamps.entries()) {
    if (now - timestamp > maxAgeMs * 2) { // Delete if stale for 2x cleanup interval
      keysToDelete.push(key);
    }
  }
  
  for (const key of keysToDelete) {
    boundedArrays.delete(key);
    cleanupTimestamps.delete(key);
  }
}

/**
 * Get current memory usage
 */
export function getMemoryUsage(): NodeJS.MemoryUsage {
  return process.memoryUsage();
}

/**
 * Check if memory usage exceeds threshold
 */
export function isMemoryHigh(thresholdMb: number = MEMORY_THRESHOLD_MB): boolean {
  const usage = getMemoryUsage();
  const usedMb = usage.heapUsed / 1024 / 1024;
  return usedMb > thresholdMb;
}

/**
 * Force garbage collection if available
 */
export function forceGC(): void {
  if (global.gc) {
    global.gc();
  }
}

/**
 * Log memory statistics (limited in production)
 */
export function logMemoryStats(): void {
  const usage = getMemoryUsage();
  const usedMb = Math.round(usage.heapUsed / 1024 / 1024);
  const totalMb = Math.round(usage.heapTotal / 1024 / 1024);
  
  if (process.env.NODE_ENV === 'production') {
    // Only log if memory is high in production
    if (isMemoryHigh()) {
      console.warn(`MEMORY HIGH: ${usedMb}MB used / ${totalMb}MB total`);
    }
  } else {
    console.log(`MEMORY: ${usedMb}MB used / ${totalMb}MB total`);
  }
}

/**
 * Initialize memory manager with cleanup interval
 */
export function initMemoryManager(): void {
  if (memoryManagerInterval) {
    return;
  }
  // Start cleanup interval
  memoryManagerInterval = setInterval(() => {
    cleanupStaleData();
    logMemoryStats();
    
    // Force cleanup if memory is high
    if (isMemoryHigh()) {
      console.warn('Memory usage high, forcing cleanup...');
      forceGC();
    }
  }, CLEANUP_INTERVAL_MS);
  
  console.log('Memory manager initialized');
}

/**
 * Get statistics about bounded arrays
 */
export function getBoundedArrayStats(): Record<string, { size: number; maxSize: number }> {
  const stats: Record<string, { size: number; maxSize: number }> = {};
  
  for (const [key, arr] of boundedArrays.entries()) {
    stats[key] = {
      size: arr.length,
      maxSize: MAX_ITEMS
    };
  }
  
  return stats;
}
