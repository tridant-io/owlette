/**
 * a `Server-Timing` header for one request: coarse phase durations by name,
 * so the split can be read in a real browser's devtools. names only: a phase
 * never carries an id or a value, and a route opts in to sending one.
 */
export class ServerTiming {
  private readonly startedAt = performance.now();
  private readonly phases: Array<[string, number]> = [];

  /** awaits `work` and records how long it took under `name`. */
  async measure<T>(name: string, work: Promise<T>): Promise<T> {
    const from = performance.now();
    try {
      return await work;
    } finally {
      this.phases.push([name, performance.now() - from]);
    }
  }

  /** every phase so far, then `total`, from this object's creation to now. */
  header(): string {
    return [...this.phases, ['total', performance.now() - this.startedAt] as const]
      .map(([name, ms]) => `${name};dur=${ms.toFixed(1)}`)
      .join(', ');
  }
}

/** `timing.measure`, or `work` itself when the request is not timed. */
export function measured<T>(timing: ServerTiming | undefined, name: string, work: Promise<T>): Promise<T> {
  return timing ? timing.measure(name, work) : work;
}
