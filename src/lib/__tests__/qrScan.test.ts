import { describe, expect, it } from "vitest";
import { paperBounds, repairThermalPrint } from "../qrScan";

/** A dark gray RGBA image with the given rectangles painted in a flat gray level. */
function image(
  width: number,
  height: number,
  rects: Array<[number, number, number, number, number]>,
) {
  const data = new Uint8ClampedArray(width * height * 4).fill(20);
  for (const [x0, y0, w, h, level] of rects) {
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) {
        data.set([level, level, level, 255], (y * width + x) * 4);
      }
    }
  }
  return { data, width, height };
}

describe("paperBounds", () => {
  it("finds a receipt cut into pieces by full-width separator rules", () => {
    const img = image(100, 80, [
      [30, 10, 40, 60, 250], // the paper
      [30, 25, 40, 2, 0], // separator rule across the whole paper (small header above)
      [30, 30, 15, 15, 0], // QR finder touching the paper's left edge
      [5, 5, 10, 8, 240], // unrelated bright spot outside the paper
    ]);
    expect(paperBounds(img)).toEqual({ x: 30, y: 10, width: 40, height: 60 });
  });
});

describe("repairThermalPrint", () => {
  // A 30px code of 5 modules: 6px modules, which the repair scales up to 12px.
  const outline = {
    topLeft: { x: 30, y: 30 },
    topRight: { x: 60, y: 30 },
    bottomRight: { x: 60, y: 60 },
    bottomLeft: { x: 30, y: 60 },
  };
  // Gray level where the output shows image pixel (x, y): the crop keeps a
  // 4-module (24px) quiet zone, so it starts at x/y 6, and is scaled 2x.
  const levelAt = (img: { data: Uint8ClampedArray; width: number }, x: number, y: number) =>
    img.data[(((y - 6) * 2 + 1) * img.width + (x - 6) * 2 + 1) * 4];

  it("fills streaks in both directions and keeps one-module gaps open", () => {
    const img = image(100, 100, [
      [0, 0, 100, 100, 240], // light paper
      [30, 30, 6, 6, 0], // dark module...
      [32, 30, 1, 6, 240], // ...with a streak along the paper feed (dead printhead dot)
      [42, 30, 6, 6, 0], // dark module one light module to the right...
      [42, 33, 6, 1, 240], // ...with a streak across the paper feed (faint printed row)
      [30, 42, 6, 6, 0], // dark module one light module below the first
    ]);
    const out = repairThermalPrint(img, outline, 5);
    // The 78px crop (x/y 6..83) at 12px per module.
    expect(out.width).toBe(156);
    expect(out.height).toBe(156);
    expect(levelAt(out, 32, 33)).toBeLessThan(40);
    expect(levelAt(out, 44, 33)).toBeLessThan(40);
    expect(levelAt(out, 39, 33)).toBeGreaterThan(200);
    expect(levelAt(out, 33, 39)).toBeGreaterThan(200);
  });

  it("darkens faded ink and keeps the paper light", () => {
    const img = image(100, 100, [
      [0, 0, 100, 100, 240],
      [30, 30, 12, 12, 128], // faded ink over two modules
    ]);
    const out = repairThermalPrint(img, outline, 5);
    expect(levelAt(out, 35, 35)).toBeLessThan(80);
    expect(levelAt(out, 50, 50)).toBeGreaterThan(200);
  });
});
