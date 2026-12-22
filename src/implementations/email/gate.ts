/** `send` holds the emails a caller awaits one by one. They pass before the messages of a `batch`. */
export type Lane = "send" | "batch";

interface Waiter {
  lane: Lane;
  recipients: number;
  admit: (admitted: boolean) => void;
}

interface Grant {
  recipients: number;
  expiresAt: number;
}

/** Calls in flight at once, which is also the number of sockets the client keeps. */
export const MAX_CALLS_IN_FLIGHT = 50;

const SECOND_MS = 1000;

/** How long an email waits for its turn before it is refused unsent. */
const MAX_WAIT_MS: Record<Lane, number> = { send: 30_000, batch: 600_000 };

/**
 * Admits SES calls so that no second holds more recipients than the sending rate, and at most
 * `MAX_CALLS_IN_FLIGHT` calls run at once. A call with more recipients than the rate passes alone, then
 * holds the gate for as many seconds as its recipients take.
 */
export class SendGate {
  private rate = 0;
  private inFlight = 0;
  private grants: Grant[] = [];
  private readonly waiting: Waiter[] = [];
  private wakeUp: NodeJS.Timeout | undefined;
  private closed = false;

  /** Waits for a turn at `rate` recipients per second. Resolves `false`, with no turn to `leave`, when the wait was too long. */
  enter(lane: Lane, recipients: number, rate: number): Promise<boolean> {
    if (this.closed) {
      return Promise.resolve(false);
    }
    this.rate = rate;
    return new Promise((resolve) => {
      const waiter: Waiter = {
        lane,
        recipients,
        admit: (admitted) => {
          clearTimeout(expiry);
          resolve(admitted);
        },
      };
      const expiry = setTimeout(() => {
        this.waiting.splice(this.waiting.indexOf(waiter), 1);
        resolve(false);
        this.pump();
      }, MAX_WAIT_MS[lane]);

      this.enqueue(waiter);
      this.pump();
    });
  }

  leave(): void {
    this.inFlight -= 1;
    this.pump();
  }

  /** Refuses every email, waiting or to come. */
  close(): void {
    this.closed = true;
    clearTimeout(this.wakeUp);
    for (const waiter of this.waiting.splice(0)) {
      waiter.admit(false);
    }
  }

  private enqueue(waiter: Waiter): void {
    const firstBatch =
      waiter.lane === "send"
        ? this.waiting.findIndex(({ lane }) => lane === "batch")
        : -1;
    this.waiting.splice(
      firstBatch === -1 ? this.waiting.length : firstBatch,
      0,
      waiter,
    );
  }

  private pump(): void {
    clearTimeout(this.wakeUp);
    const now = performance.now();
    this.grants = this.grants.filter(({ expiresAt }) => expiresAt > now);
    let used = this.grants.reduce((sum, grant) => sum + grant.recipients, 0);

    let next = this.waiting[0];
    while (next && this.inFlight < MAX_CALLS_IN_FLIGHT) {
      const { recipients } = next;
      if (used > 0 && used + recipients > this.rate) {
        this.wakeAtNextExpiry(now);
        return;
      }
      this.waiting.shift();
      this.inFlight += 1;
      used += recipients;
      this.grants.push({
        recipients,
        expiresAt: now + SECOND_MS * Math.max(1, recipients / this.rate),
      });
      next.admit(true);
      next = this.waiting[0];
    }
  }

  private wakeAtNextExpiry(now: number): void {
    const expiresAt = Math.min(...this.grants.map((grant) => grant.expiresAt));
    this.wakeUp = setTimeout(
      () => {
        this.pump();
      },
      Math.ceil(expiresAt - now),
    );
  }
}
