import { describe, expect, test } from "bun:test";
import { cardMorphMs, cardShape, liveCardState } from "./cardShape";

/**
 * Unit tests for the Live card's shape derivation. `OverlayCard` renders the
 * flags, `cardShape` reports the shape to the backend, and both read one rule.
 */

const NO_TEXT = { committed: "", tentative: "" };

describe("liveCardState", () => {
  test("text opens the panel, working or not", () => {
    expect(liveCardState(true, false)).toEqual({
      open: true,
      collapsed: false,
    });
    expect(liveCardState(true, true)).toEqual({
      open: true,
      collapsed: false,
    });
  });

  test("working with nothing to preserve collapses to the pill", () => {
    expect(liveCardState(false, true)).toEqual({
      open: false,
      collapsed: true,
    });
  });

  test("an idle stream is neither open nor collapsed", () => {
    expect(liveCardState(false, false)).toEqual({
      open: false,
      collapsed: false,
    });
  });
});

describe("cardShape", () => {
  test("reports the shapes liveCardState implies", () => {
    expect(
      cardShape("streaming", { committed: "hi", tentative: "" }, "working"),
    ).toBe("live_open");
    expect(
      cardShape("streaming", { committed: "", tentative: "hi" }, "listening"),
    ).toBe("live_open");
    expect(cardShape("streaming", NO_TEXT, "working")).toBe("live_working");
    expect(cardShape("streaming", NO_TEXT, "listening")).toBe("live_pill");
  });

  test("the compact form has one working shape and one resting shape", () => {
    expect(cardShape("transcribing", NO_TEXT, "listening")).toBe(
      "compact_working",
    );
    expect(cardShape("processing", NO_TEXT, "listening")).toBe(
      "compact_working",
    );
    expect(cardShape("recording", NO_TEXT, "listening")).toBe("compact_rest");
  });
});

test("loading and notice content keep the native Glass window in sync", () => {
  expect(cardShape("streaming", NO_TEXT, "listening", true)).toBe("live_open");
  expect(cardShape("notice", NO_TEXT, "working")).toBe("compact_working");
  expect(cardShape("live_notice", NO_TEXT, "working")).toBe("live_working");
  expect(cardShape("live_notice", NO_TEXT, "listening", true)).toBe(
    "live_open",
  );
});

test("card morph duration is an integer millisecond value on WebKit", () => {
  expect(cardMorphMs(" 0.46s ")).toBe(460);
  expect(cardMorphMs("460ms")).toBe(460);
  expect(cardMorphMs("0s")).toBe(0);
  expect(cardMorphMs("125.6ms")).toBe(126);
  expect(cardMorphMs("invalid")).toBe(460);
});
