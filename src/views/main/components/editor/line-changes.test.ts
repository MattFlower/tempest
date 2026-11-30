import { describe, expect, test } from "bun:test";
import { computeLineChanges, summarizeChanges } from "./line-changes";

describe("computeLineChanges", () => {
  test("no changes", () => {
    expect(computeLineChanges("a\nb\n", "a\nb\n")).toEqual([]);
  });

  test("added, modified and deleted ranges in current-file line numbers", () => {
    const before = "one\ntwo\nthree\nfour\nfive\n";
    const after = "one\nTWO\nthree\nextra\nfive\n";
    // two→TWO is modified; four→extra is modified
    expect(computeLineChanges(before, after)).toEqual([
      { kind: "modified", startLine: 2, endLine: 2, oldLines: ["two"] },
      { kind: "modified", startLine: 4, endLine: 4, oldLines: ["four"] },
    ]);
    expect(computeLineChanges("a\nb\n", "a\nx\ny\nb\n")).toEqual([
      { kind: "added", startLine: 2, endLine: 3, oldLines: [] },
    ]);
    expect(computeLineChanges("a\nb\nc\n", "a\nc\n")).toEqual([
      { kind: "deleted", startLine: 2, endLine: 2, oldLines: ["b"] },
    ]);
  });

  test("a deletion at the end sits on the last line", () => {
    expect(computeLineChanges("a\nb\nc\n", "a\n")).toEqual([
      { kind: "deleted", startLine: 1, endLine: 1, oldLines: ["b", "c"] },
    ]);
  });

  test("a new file is one added range", () => {
    const changes = computeLineChanges("", "x\ny\n");
    expect(changes).toEqual([{ kind: "added", startLine: 1, endLine: 2, oldLines: [] }]);
    expect(summarizeChanges(changes)).toEqual({ added: 2, removed: 0 });
  });
});
