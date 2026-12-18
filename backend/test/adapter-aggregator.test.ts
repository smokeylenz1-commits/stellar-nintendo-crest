import { aggregateOutcomes } from "../src/oracle/adapter-aggregator";

describe("aggregateOutcomes", () => {
  it("escalates a 2-2 tie at required=2 instead of declaring YES", () => {
    const result = aggregateOutcomes(["YES", "YES", "NO", "NO"], 2);
    expect(result.status).toBe("escalate");
    expect(result.reason).toBe("adapters tied at threshold");
    expect(result.tally).toEqual({ YES: 2, NO: 2 });
  });

  it("escalates a 3-3 tie at required=3", () => {
    const result = aggregateOutcomes(
      ["YES", "YES", "YES", "NO", "NO", "NO"],
      3
    );
    expect(result.status).toBe("escalate");
    expect(result.tally).toEqual({ YES: 3, NO: 3 });
  });

  it("escalates a 3-2 split when both reach required=2", () => {
    const result = aggregateOutcomes(
      ["YES", "YES", "YES", "NO", "NO"],
      2
    );
    expect(result.status).toBe("escalate");
    expect(result.tally).toEqual({ YES: 3, NO: 2 });
  });

  it("resolves a 2-0 unanimous supermajority at required=2", () => {
    const result = aggregateOutcomes(["YES", "YES"], 2);
    expect(result).toEqual({ status: "agreed", outcome: "YES" });
  });

  it("resolves a 3-1 supermajority at required=2", () => {
    const result = aggregateOutcomes(["YES", "YES", "YES", "NO"], 2);
    expect(result).toEqual({ status: "agreed", outcome: "YES" });
  });

  it("resolves unanimous NO consensus", () => {
    const result = aggregateOutcomes(["NO", "NO", "NO"], 2);
    expect(result).toEqual({ status: "agreed", outcome: "NO" });
  });

  it("escalates a 1-1 disagreement below threshold", () => {
    const result = aggregateOutcomes(["YES", "NO"], 2);
    expect(result.status).toBe("escalate");
    expect(result.tally).toEqual({ YES: 1, NO: 1 });
  });

  it("reports insufficient responses when no outcome reaches required", () => {
    const result = aggregateOutcomes(["YES", "NO", "NO"], 3);
    expect(result.status).toBe("insufficient");
    expect(result.tally).toEqual({ YES: 1, NO: 2 });
  });
});
