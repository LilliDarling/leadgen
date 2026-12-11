/**
 * Counts outside calls (fetch) so one invocation stays under the Workers free
 * plan limit of 50 subrequests. D1 and Workers AI are bindings and do not count.
 * Stages check `has(n)` before starting a lead, so a lead is never left half done
 * because the budget ran out mid-way.
 */
export class Budget {
  private used = 0;
  constructor(readonly limit = 45) {} // a little headroom under 50

  has(n = 1) {
    return this.used + n <= this.limit;
  }

  get remaining() {
    return this.limit - this.used;
  }

  async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (!this.has(1)) throw new BudgetExhausted();
    this.used++;
    return fetch(input, init);
  }
}

export class BudgetExhausted extends Error {
  constructor() {
    super('outside-call budget for this run is used up');
  }
}
