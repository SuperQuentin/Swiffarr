import { randomBytes } from "node:crypto";

/** A change that has been worked out and described, but not made. */
export interface Change {
  title: string;
  /** What will happen, one line each. This is what the user approves. */
  effects: string[];
  warnings?: string[];
  run(): Promise<unknown>;
}

interface Plan {
  summary: string;
  expiresAt: number;
  run: Change["run"];
}

const LIFETIME_MS = 60 * 60_000;

/** Holds proposed changes until they are approved. Each can be applied once. */
export class PlanStore {
  #plans = new Map<string, Plan>();

  add(change: Change) {
    const summary = [
      change.title,
      ...change.effects.map((line) => `- ${line}`),
      ...(change.warnings ?? []).map((line) => `! ${line}`),
    ].join("\n");
    const id = randomBytes(4).toString("hex");
    this.#plans.set(id, { summary, expiresAt: Date.now() + LIFETIME_MS, run: change.run });
    return { plan_id: id, summary };
  }

  /**
   * The caller must repeat the summary. Clients show tool arguments in their
   * approval prompt, so this guarantees that the user reads the real effects
   * there and not just an opaque id.
   */
  check(id: string, summary: string): Plan {
    const plan = this.#plans.get(id);
    if (!plan || plan.expiresAt < Date.now()) {
      this.#plans.delete(id);
      throw new Error("Unknown, expired or already applied plan. Propose the change again.");
    }
    const normalise = (text: string) => text.replace(/\r\n/g, "\n").trim();
    if (normalise(summary) !== normalise(plan.summary)) {
      throw new Error("Nothing was changed: summary must be the proposed plan's summary, copied exactly.");
    }
    return plan;
  }

  /** Remove the plan so that it can't run twice. */
  consume(id: string) {
    if (!this.#plans.delete(id)) throw new Error("This plan was already applied.");
  }
}
