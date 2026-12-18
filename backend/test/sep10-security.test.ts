import { describe, it, expect } from "vitest";
import { buildInsertQuery, safeOrderBy } from "../src/db/safe-query";

describe("backend security utilities", () => {
  it("builds parameterized insert queries", () => {
    const q = buildInsertQuery("markets", { market_id: 1n, question: "Q?" });
    expect(q.text).toContain("$1");
    expect(q.values).toEqual([1n, "Q?"]);
  });

  it("rejects unsafe sort columns", () => {
    expect(() => safeOrderBy("id; DROP TABLE bets")).toThrow();
  });
});
