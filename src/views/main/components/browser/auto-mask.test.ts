import { describe, expect, test } from "bun:test";
import { dropContained, maskSelectorFor, rectContains, rectsOverlap } from "./auto-mask";

const r = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

describe("auto-mask geometry", () => {
  test("rectsOverlap treats touching edges as non-overlapping", () => {
    expect(rectsOverlap(r(0, 0, 10, 10), r(5, 5, 10, 10))).toBe(true);
    expect(rectsOverlap(r(0, 0, 10, 10), r(10, 0, 10, 10))).toBe(false);
    expect(rectsOverlap(r(0, 0, 10, 10), r(0, 20, 10, 10))).toBe(false);
  });

  test("rectContains", () => {
    expect(rectContains(r(0, 0, 100, 100), r(10, 10, 20, 20))).toBe(true);
    expect(rectContains(r(0, 0, 100, 100), r(90, 90, 20, 20))).toBe(false);
  });

  test("dropContained removes nested rects (even-odd fill would un-mask them)", () => {
    const backdrop = { id: "backdrop", rect: r(0, 0, 100, 100) };
    const dialog = { id: "dialog", rect: r(20, 20, 40, 40) };
    const menu = { id: "menu", rect: r(90, 90, 40, 40) };
    expect(dropContained([dialog, backdrop, menu]).map((e) => e.id)).toEqual(["backdrop", "menu"]);
  });

  test("dropContained keeps exactly one of two identical rects", () => {
    const a = { id: "a", rect: r(0, 0, 10, 10) };
    const b = { id: "b", rect: r(0, 0, 10, 10) };
    expect(dropContained([a, b]).map((e) => e.id)).toEqual(["a"]);
  });

  test("maskSelectorFor contains no comma (the masks attribute is comma-split)", () => {
    expect(maskSelectorFor("browser-abc")).toBe('[data-tempest-mask~="browser-abc"]');
  });
});
