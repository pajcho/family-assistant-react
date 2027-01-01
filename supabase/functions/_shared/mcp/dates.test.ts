import { describe, expect, it } from "vitest";

import { assertDate, assertMonth, assertRange, assertTime, belgradeToday } from "./dates.ts";
import { SERVER_INSTRUCTIONS } from "./texts.ts";

describe("belgradeToday", () => {
  it("gives the Belgrade date and time, not UTC's", () => {
    // 23:30 UTC on a winter Sunday is already Monday 00:30 in Belgrade (CET).
    expect(belgradeToday(new Date("2026-12-20T23:30:00Z"))).toEqual({
      date: "2026-12-21",
      weekday: "Monday",
      time: "00:30",
      time_zone: "Europe/Belgrade",
    });
    // Summer time is two hours ahead.
    expect(belgradeToday(new Date("2026-07-01T10:05:00Z")).time).toBe("12:05");
  });
});

describe("date arguments", () => {
  it("accepts only real YYYY-MM-DD dates", () => {
    expect(assertDate("2028-02-29", "from")).toBe("2028-02-29");
    expect(() => assertDate("2026-02-29", "from")).toThrow(
      'from: "2026-02-29" is not a date. Use YYYY-MM-DD.',
    );
    expect(() => assertDate("21.12.2026", "to")).toThrow("Use YYYY-MM-DD.");
  });

  it("accepts 24h times and gives them back as HH:MM", () => {
    expect(assertTime("9:30", "start_time")).toBe("09:30");
    expect(assertTime("23:59", "start_time")).toBe("23:59");
    expect(() => assertTime("24:00", "end_time")).toThrow(
      'end_time: "24:00" is not a time. Use HH:MM, 24h.',
    );
    expect(() => assertTime("5pm", "end_time")).toThrow("Use HH:MM, 24h.");
  });

  it("accepts only YYYY-MM months", () => {
    expect(assertMonth("2026-12", "month")).toBe("2026-12");
    expect(() => assertMonth("2026-13", "month")).toThrow("Use YYYY-MM.");
  });

  it("stops at the year 2099, before dates no longer compare as text", () => {
    expect(assertDate("2099-12-31", "to")).toBe("2099-12-31");
    expect(() => assertDate("9999-12-31", "to")).toThrow(
      'to: "9999-12-31" is too far ahead. The last year is 2099.',
    );
    expect(() => assertMonth("2100-01", "month")).toThrow("is too far ahead.");
  });

  it("caps a range at its days, counting both ends", () => {
    expect(() => assertRange("2026-12-01", "2026-12-31", 31)).not.toThrow();
    expect(() => assertRange("2026-12-01", "2027-01-01", 31)).toThrow("At most 31 days per call");
    expect(() => assertRange("2026-12-05", "2026-12-01", 31)).toThrow("is before from");
  });
});

it("keeps the server instructions' first paragraph inside the 512 characters ChatGPT reads", () => {
  expect(SERVER_INSTRUCTIONS.split("\n\n")[0].length).toBeLessThanOrEqual(512);
});
