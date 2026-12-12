import type { MemoryEntry } from "../api/types";

export const MEMORY_PAGE_SIZE = 20;
export const MAX_MEMORY_LIMIT = 200;

function lastUsedMs(memory: MemoryEntry): number {
  const parsed = Date.parse(memory.lastUsedAt);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/**
 * `lastUsedAt` descending. Ties use the same memory-id tie-break as the server
 * store so a refreshed page does not shuffle entries the user already saw.
 */
export function sortMemories(memories: readonly MemoryEntry[]): MemoryEntry[] {
  return [...memories].sort((left, right) => {
    const delta = lastUsedMs(right) - lastUsedMs(left);
    if (delta !== 0) return delta;
    if (left.memoryId === right.memoryId) return 0;
    return left.memoryId < right.memoryId ? 1 : -1;
  });
}

export function removeMemory(
  memories: readonly MemoryEntry[],
  memoryId: string,
): MemoryEntry[] {
  return memories.filter((memory) => memory.memoryId !== memoryId);
}

/**
 * `GET /v1/memory` has no cursor; it returns the first `limit` entries in
 * `lastUsedAt` order. Growing the limit is the only way to page forward, so the
 * UI asks for the next chunk and replaces the page with the server result.
 */
export function nextMemoryLimit(
  loadedCount: number,
  total: number,
  pageSize = MEMORY_PAGE_SIZE,
  max = MAX_MEMORY_LIMIT,
): number | null {
  if (!Number.isInteger(loadedCount) || !Number.isInteger(total)) return null;
  if (loadedCount < 0 || total < 0) return null;
  if (loadedCount >= total) return null;
  const target = Math.min(total, max, Math.max(pageSize, loadedCount + pageSize));
  return target > loadedCount ? target : null;
}

/** A deleted source conversation keeps the memory but clears its link. */
export function memorySourceDetached(memory: MemoryEntry): boolean {
  return memory.sourceConversationId === null;
}
