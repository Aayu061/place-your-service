export class CircuitOpenError extends Error {
  constructor(name: string) {
    super(`${name} is not answering. Please try again in a minute.`);
    this.name = 'CircuitOpenError';
  }
}

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

interface CircuitBreakerOptions {
  name: string;
  /** This many failures in a row open the breaker. */
  failures: number;
  openMs: number;
  now?: () => number;
  /** Which errors mean "the service is down". Any other error is an answer from a working service. Default: all. */
  isFailure?: (err: unknown) => boolean;
}

/** Stops calling a service that is down; after openMs one trial call decides whether it is back. */
export class CircuitBreaker {
  private failed = 0;
  private openedAt: number | null = null;
  private trialRunning = false;

  constructor(private readonly o: CircuitBreakerOptions) {}

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  get state(): CircuitState {
    if (this.openedAt === null) return 'CLOSED';
    return this.now() - this.openedAt >= this.o.openMs ? 'HALF_OPEN' : 'OPEN';
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const before = this.state;
    if (before === 'OPEN' || (before === 'HALF_OPEN' && this.trialRunning)) throw new CircuitOpenError(this.o.name);
    const trial = before === 'HALF_OPEN';
    if (trial) this.trialRunning = true;
    try {
      const result = await fn();
      this.answered(trial);
      return result;
    } catch (err) {
      if (this.o.isFailure?.(err) ?? true) this.failure(trial);
      else this.answered(trial);
      throw err;
    } finally {
      if (trial) this.trialRunning = false;
    }
  }

  /** Tests only: closed again, nothing counted. */
  reset(): void {
    this.failed = 0;
    this.openedAt = null;
    this.trialRunning = false;
  }

  private answered(trial: boolean): void {
    this.failed = 0;
    // A late answer to a call made before the breaker opened does not close it; only the trial call does.
    if (trial) this.openedAt = null;
  }

  private failure(trial: boolean): void {
    this.failed += 1;
    if (trial || (this.openedAt === null && this.failed >= this.o.failures)) this.openedAt = this.now();
  }
}
