export interface DomainEvent {
  readonly type: string;
  readonly occurredAt: Date;
}

/**
 * Base class for aggregates. State-changing methods call `record()`;
 * the repository's save() calls `pullEvents()` and persists them in the same transaction.
 */
export abstract class AggregateRoot<E extends DomainEvent = DomainEvent> {
  private pending: E[] = [];

  protected record(event: E): void {
    this.pending.push(event);
  }

  /** The events recorded since the last pullEvents(), without clearing them. */
  protected peek(): readonly E[] {
    return this.pending;
  }

  /** Returns events recorded since the last call and clears them. */
  pullEvents(): E[] {
    const events = this.pending;
    this.pending = [];
    return events;
  }
}
