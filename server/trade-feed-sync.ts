/** Avoid circular imports: storage calls this after persist; routes registers the real invalidator. */
let invalidateAfterPersist: () => void = () => {};

export function registerTradeFeedInvalidator(fn: () => void): void {
  invalidateAfterPersist = fn;
}

export function notifyTradeFeedPersisted(): void {
  invalidateAfterPersist();
}
