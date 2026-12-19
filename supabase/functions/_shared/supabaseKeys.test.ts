import { describe, expect, it } from "vitest";

import { pickKey } from "./supabaseKeys.ts";

// pickKey is pure, so this runs the real code under Node. secretKey() and
// publishableKey() only add Deno.env.get on top of it.

const ENV_NAME = "SUPABASE_SECRET_KEYS";
const KEYS = JSON.stringify({ default: "sb_secret_aaa111", laptop: "sb_secret_bbb222" });

/** The message of the error a call throws, so a test can inspect all of it. */
function thrownBy(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the call to throw");
}

describe("pickKey", () => {
  it("returns the default key", () => {
    expect(pickKey(KEYS, ENV_NAME)).toBe("sb_secret_aaa111");
  });

  it("returns a named key", () => {
    expect(pickKey(KEYS, ENV_NAME, "laptop")).toBe("sb_secret_bbb222");
  });

  it("names the variable when it is missing", () => {
    expect(thrownBy(() => pickKey(undefined, ENV_NAME)).message).toBe(`${ENV_NAME} is not set`);
  });

  it("does not echo the input when it is not valid JSON", () => {
    // V8 quotes the start of the input in its own syntax error, so the helper
    // has to replace that message, not pass it on or attach it as a cause.
    const error = thrownBy(() => pickKey("sb_secret_not_json", ENV_NAME));
    expect(error.message).toContain(`${ENV_NAME} is not valid JSON`);
    expect(error.message).not.toContain("sb_secret");
    expect(error.cause).toBeUndefined();
  });

  it("lists the names, never the values, for an unknown key name", () => {
    const error = thrownBy(() => pickKey(KEYS, ENV_NAME, "missing"));
    expect(error.message).toContain('no key named "missing"');
    expect(error.message).toContain("default, laptop");
    expect(error.message).not.toContain("sb_secret");
  });
});
