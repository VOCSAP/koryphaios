import type { InboundMessage } from "./peer-link.ts";

/** Messages received for agy and not yet handed to it. */
export class Inbox {
  private items: InboundMessage[] = [];
  private waiters: Array<() => void> = [];

  push(m: InboundMessage): void {
    this.items.push(m);
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w();
  }

  get size(): number {
    return this.items.length;
  }

  shift(): InboundMessage | undefined {
    return this.items.shift();
  }

  drain(): InboundMessage[] {
    const all = this.items;
    this.items = [];
    return all;
  }

  /** Resolves when the inbox is non-empty, or after timeoutMs. */
  wait(timeoutMs: number): Promise<void> {
    if (this.items.length > 0 || timeoutMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters = this.waiters.filter((w) => w !== done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.push(done);
    });
  }

  async waitAndDrain(timeoutMs: number): Promise<InboundMessage[]> {
    await this.wait(timeoutMs);
    return this.drain();
  }
}
