import type { Redis } from "ioredis";

export class TrackingHub {
  private readonly subscriber: Redis | null;
  private readonly listeners = new Map<
    string,
    Set<(message: string) => void>
  >();

  constructor(redis: Redis) {
    this.subscriber =
      typeof redis.duplicate === "function"
        ? redis.duplicate({ lazyConnect: true })
        : null;
    this.subscriber?.on("message", (channel, message) => {
      for (const listener of this.listeners.get(channel) ?? [])
        listener(message);
    });
  }

  async listen(
    channel: string,
    listener: (message: string) => void,
  ): Promise<() => void> {
    if (!this.subscriber) return () => undefined;
    let listeners = this.listeners.get(channel);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(channel, listeners);
    }
    listeners.add(listener);
    if (listeners.size === 1) await this.subscriber.subscribe(channel);
    return () => {
      const current = this.listeners.get(channel);
      current?.delete(listener);
      if (current?.size === 0) {
        this.listeners.delete(channel);
        void this.subscriber?.unsubscribe(channel);
      }
    };
  }

  async close(): Promise<void> {
    if (this.subscriber) await this.subscriber.quit();
  }
}
