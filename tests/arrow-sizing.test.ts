import { describe, expect, test } from "bun:test";
import { LEVELS } from "../src/content/levels";
import { validateLevel } from "../src/core/validation";
import { arrowDimensions } from "../src/render/renderer";

describe("arrow presentation sizing", () => {
  test("gives introductory arrows a broad head on a slim ribbon", () => {
    const dimensions = arrowDimensions(4);
    expect(dimensions.ribbonWidth).toBeCloseTo(0.07, 10);
    expect(dimensions.headWidth).toBeCloseTo(0.23, 10);
    expect(dimensions.headLength).toBeCloseTo(0.21, 10);
  });

  test("scales heads and ribbons together without letting opposing tips touch", () => {
    const oldGrids = [8, 9, 10, 11, 12, 12, 13, 14, 14];
    for (const [index, level] of LEVELS.slice(1).entries()) {
      const oldGrid = oldGrids[index];
      if (!oldGrid) throw new Error("Missing baseline arrow size.");
      const dimensions = arrowDimensions(level.gridSize, level.arrowScale);
      const cellSize = 2 / level.gridSize;
      expect(dimensions.ribbonWidth).toBeCloseTo((2 / oldGrid) * 0.14, 10);
      expect(dimensions.headWidth).toBeCloseTo((2 / oldGrid) * 0.46, 10);
      expect(dimensions.headWidth).toBeLessThan(cellSize);
      expect(dimensions.headLength).toBeCloseTo(cellSize * 0.48, 10);
    }
  });

  test("rejects invalid display scales before rendering", () => {
    const level = LEVELS[0];
    if (!level) throw new Error("Missing introductory level.");
    for (const arrowScale of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(validateLevel({ ...level, arrowScale }).errors).toContain(
        "Arrow display scale must be a positive finite number.",
      );
    }
  });
});
