import type { Redis } from "ioredis";

export class TrackingHub {
  private readonly subscriber: Redis | null;
  private connectionPromise: Promise<void> | null = null;
  private readonly listeners = new Map<
    string,
    Set<(message: string) => void>
  >();
  private readonly subscriptions = new Map<string, Promise<void>>();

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
    let subscription = this.subscriptions.get(channel);
    if (!subscription) {
      subscription = this.connectSubscriber()
        .then(() => this.subscriber!.subscribe(channel))
        .then(() => undefined);
      this.subscriptions.set(channel, subscription);
    }
    try {
      await subscription;
    } catch (error) {
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.listeners.delete(channel);
        this.subscriptions.delete(channel);
      }
      throw error;
    }
    return () => {
      const current = this.listeners.get(channel);
      current?.delete(listener);
      if (current?.size === 0) {
        this.listeners.delete(channel);
        this.subscriptions.delete(channel);
        void this.subscriber?.unsubscribe(channel).catch(() => undefined);
      }
    };
  }

  private async connectSubscriber(): Promise<void> {
    const subscriber = this.subscriber;
    if (!subscriber || subscriber.status === "ready") return;

    if (!this.connectionPromise) {
      this.connectionPromise = (async (): Promise<void> => {
        if (subscriber.status === "wait") {
          await subscriber.connect();
          return;
        }
        if (subscriber.status === "connecting") {
          await new Promise<void>((resolve, reject) => {
            const onReady = (): void => {
              subscriber.off("error", onError);
              resolve();
            };
            const onError = (error: Error): void => {
              subscriber.off("ready", onReady);
              reject(error);
            };
            subscriber.once("ready", onReady);
            subscriber.once("error", onError);
          });
          return;
        }
        throw new Error(
          `Tracking Redis subscriber is not connectable (status: ${subscriber.status})`,
        );
      })().finally(() => {
        this.connectionPromise = null;
      });
    }

    await this.connectionPromise;
  }

  async close(): Promise<void> {
    this.listeners.clear();
    this.subscriptions.clear();
    if (this.subscriber && this.subscriber.status !== "end")
      await this.subscriber.quit();
  }
}
