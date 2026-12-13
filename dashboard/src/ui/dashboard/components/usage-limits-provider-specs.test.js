import { describe, expect, it } from "vitest";
import { PROVIDER_LIMIT_SPECS } from "./usage-limits-provider-specs.js";

describe("PROVIDER_LIMIT_SPECS.antigravity", () => {
  it("lists 5h above 7d per model group while keeping each label on its own slot", () => {
    const data = {
      primary_window: { used_percent: 89 }, // 3p-weekly
      secondary_window: { used_percent: 0 }, // 3p-5h
      tertiary_window: { used_percent: 26 }, // gemini-weekly
      quaternary_window: { used_percent: 100 }, // gemini-5h
    };
    const rows = PROVIDER_LIMIT_SPECS.antigravity
      .windows(data)
      .map(({ key, labelKey, window }) => [key, labelKey, window.used_percent]);
    expect(rows).toEqual([
      ["claude-5h", "limits.label.antigravity_claude_5h", 0],
      ["claude-weekly", "limits.label.antigravity_claude_weekly", 89],
      ["gemini-5h", "limits.label.antigravity_gemini_5h", 100],
      ["gemini-weekly", "limits.label.antigravity_gemini_weekly", 26],
    ]);
  });
});

describe("PROVIDER_LIMIT_SPECS.doubao", () => {
  const pool = { used_percent: 4, used_credits: 52, limit_credits: 1300, remaining_credits: 1248, reset_at: null };

  it("appends the pooled incentive balance and gives it no nominal cycle", () => {
    const rows = PROVIDER_LIMIT_SPECS.doubao.windows({ credits_window: pool });
    expect(rows.map(({ key }) => key)).toEqual(["5h", "7d", "monthly", "credits"]);
    const credits = rows.at(-1);
    expect(credits).toMatchObject({
      labelKey: "limits.label.doubao_credits",
      window: pool,
      showCreditDetail: true,
      creditPrecision: 2,
    });
    // The pool shrinks as individual grants expire instead of refilling, so a
    // nominal window length would let the even-burn pace marker claim a
    // replenishment cycle Doubao never promised.
    expect(credits.windowSeconds).toBeUndefined();
    expect(credits.windowSecondsField).toBeUndefined();
  });

  it("keeps an untouched pool but drops the row when there is no pool", () => {
    // Unlike a server 0/0 subscription bucket, zero used on a real grant pool
    // means the free balance is fully available, so it must stay visible.
    expect(PROVIDER_LIMIT_SPECS.doubao.windows({ credits_window: { ...pool, used_percent: 0 } }).at(-1).window)
      .not.toBeNull();
    expect(PROVIDER_LIMIT_SPECS.doubao.windows({}).at(-1).window).toBeFalsy();
  });
});
