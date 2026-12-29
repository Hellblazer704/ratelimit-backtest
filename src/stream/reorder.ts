import type { LogRecord } from '../parse/record.js';
import { Heap } from './heap.js';

export interface OrderStats {
  /** Records with a timestamp earlier than one already read. */
  outOfOrder: number;
  /** Those too late for the buffer, which were moved forward to the current time. */
  late: number;
  maxBackwardMs: number;
}

export const newOrderStats = (): OrderStats => ({ outOfOrder: 0, late: 0, maxBackwardMs: 0 });

interface Entry {
  record: LogRecord;
  seq: number;
}

/**
 * Puts records in time order using a buffer that spans `windowMs` of log time.
 * Records with equal times keep their log order. One that arrives after its
 * place in the output has gone by is moved forward, counted as late, and never
 * dropped.
 */
export class Reorderer {
  private readonly heap = new Heap<Entry>((a, b) => a.record.time < b.record.time || (a.record.time === b.record.time && a.seq < b.seq));
  private seq = 0;
  private newest = -Infinity;
  private released = -Infinity;

  constructor(
    private readonly windowMs: number,
    private readonly stats: OrderStats,
    private readonly emit: (record: LogRecord) => void,
  ) {}

  push(record: LogRecord): void {
    if (record.time < this.newest) {
      this.stats.outOfOrder++;
      this.stats.maxBackwardMs = Math.max(this.stats.maxBackwardMs, this.newest - record.time);
      if (record.time < this.released) {
        this.stats.late++;
        record.time = this.released;
      }
    } else {
      this.newest = record.time;
    }
    this.heap.push({ record, seq: this.seq++ });
    while (this.heap.size > 0 && this.heap.peek()!.record.time < this.newest - this.windowMs) this.release();
  }

  flush(): void {
    while (this.heap.size > 0) this.release();
  }

  private release(): void {
    const { record } = this.heap.pop()!;
    this.released = record.time;
    this.emit(record);
  }
}
