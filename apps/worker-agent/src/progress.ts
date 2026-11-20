import { parseProgressLine } from '@ks/contracts';

/** Shard k = the items at positions i with i mod P = k: round robin balances the instance sizes (P7). */
export const splitShards = <T>(items: readonly T[], processes: number): T[][] =>
  Array.from({ length: processes }, (_, k) => items.filter((_, i) => i % processes === k));

/**
 * Live counters of one environment from the `@@progress` lines of its processes (PLAN §6). An instance is done when
 * its process starts the next one, or exits successfully after it.
 */
export class ProgressTracker {
  currentAlgorithm: string | null = null;
  private readonly running = new Map<number, { instance: number; startedAt: number }>();
  private readonly durations: number[] = [];

  constructor(
    readonly total: number,
    readonly processes: number,
    private readonly now: () => number = Date.now,
  ) {}

  get instancesDone(): number {
    return this.durations.length;
  }

  /** One stdout line of shard K; true when it was a progress line. */
  line(shard: number, text: string): boolean {
    const event = parseProgressLine(text);
    if (!event) return false;
    if (event.event === 'start') {
      this.currentAlgorithm = event.algorithm;
      if (this.running.get(shard)?.instance !== event.instance) {
        this.finish(shard);
        this.running.set(shard, { instance: event.instance, startedAt: this.now() });
      }
    }
    return true;
  }

  /** The process of shard K exited with code 0. */
  exit(shard: number): void {
    this.finish(shard);
  }

  /** Mean done-instance time × remaining / P, in whole seconds; null until an instance is done. */
  get etaSeconds(): number | null {
    if (!this.durations.length) return null;
    const mean = this.durations.reduce((a, b) => a + b, 0) / this.durations.length;
    return Math.round((mean * (this.total - this.instancesDone)) / this.processes / 1000);
  }

  private finish(shard: number): void {
    const run = this.running.get(shard);
    if (!run) return;
    this.durations.push(this.now() - run.startedAt);
    this.running.delete(shard);
  }
}
