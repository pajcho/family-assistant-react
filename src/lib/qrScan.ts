// QR decoding, shared by the two scanners in the app: fiscal receipts in the
// grown-up app, and device linking in the kid shell. zxing-wasm is imported
// dynamically so it only ships in the lazy chunk that opens a scanner, never in
// the main bundle - which is also why this module must stay free of any import
// that would drag it into that bundle.
//
// Two decode paths:
//   • BarcodeDetector (native, fast) when the browser exposes it - used for the
//     live camera loop and as a first pass on uploaded images. iOS Safari has
//     no BarcodeDetector, so iPhones never take this path.
//   • zxing-wasm (ZXing C++ compiled to WASM) everywhere else. Far stronger
//     than the old jsQR on dense fiscal QR codes, low light, blur and skew.

/** Minimal shape of the (not-yet-in-lib.dom) BarcodeDetector API we rely on. */
interface BarcodeDetectorLike {
  detect(source: CanvasImageSource | ImageBitmap): Promise<Array<{ rawValue: string }>>;
}
interface BarcodeDetectorCtor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
}

/** Returns a QR-capable BarcodeDetector, or null when unsupported. */
export async function getBarcodeDetector(): Promise<BarcodeDetectorLike | null> {
  const Ctor = (globalThis as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  if (!Ctor) return null;
  try {
    if (Ctor.getSupportedFormats) {
      const formats = await Ctor.getSupportedFormats();
      if (!formats.includes("qr_code")) return null;
    }
    return new Ctor({ formats: ["qr_code"] });
  } catch {
    return null;
  }
}

type ZXingReader = typeof import("zxing-wasm/reader");

let zxingLoader: Promise<ZXingReader> | null = null;

/**
 * Loads the zxing-wasm reader once. The .wasm binary is served from our own
 * origin (Vite asset, precached by the SW) instead of the library's default
 * jsDelivr CDN, so scanning works without third-party requests.
 */
async function loadZXing(): Promise<ZXingReader> {
  zxingLoader ??= Promise.all([
    import("zxing-wasm/reader"),
    import("zxing-wasm/reader/zxing_reader.wasm?url"),
  ]).then(([mod, wasm]) => {
    mod.prepareZXingModule({
      overrides: {
        locateFile: (path: string, prefix: string) =>
          path.endsWith(".wasm") ? wasm.default : prefix + path,
      },
    });
    return mod;
  });
  return zxingLoader;
}

/**
 * Decodes a QR code from raw pixel data via zxing-wasm. Returns the payload or null.
 *
 * When ZXing finds a QR code but cannot correct its errors, the second pass
 * reads it again after repairing the thermal printer's damage (see
 * `repairThermalPrint`). Fiscal receipt QR codes use error correction level L
 * (about 7%), so streaks and faded ink alone are often enough to break them,
 * while the iPhone camera app still reads them.
 */
export async function decodeQrFromImageData(data: ImageData): Promise<string | null> {
  const { readBarcodes } = await loadZXing();
  const results = await readBarcodes(data, {
    formats: ["QRCode"],
    tryHarder: true,
    returnErrors: true,
  });
  const valid = results.find((r) => r.isValid);
  if (valid) return valid.text;

  // A failed read still reports where the symbol is and how many modules it
  // has. ZXing often reports one code more than once, some of the reports with
  // a distorted outline, so take the largest symbol's most square outline.
  const located = results
    .filter((r) => r.format === "QRCode" && r.symbol.width > 0)
    .sort(
      (a, b) =>
        b.symbol.width - a.symbol.width ||
        squareDistortion(a.position) - squareDistortion(b.position),
    )[0];
  if (!located) return null;
  const repaired = repairThermalPrint(data, located.position, located.symbol.width);
  // One code is all this pass needs. Without the cap, ZXing goes on to search
  // inverted and downscaled copies of the image after it has found it.
  const retry = await readBarcodes(repaired, {
    formats: ["QRCode"],
    tryHarder: true,
    maxNumberOfSymbols: 1,
  });
  return retry[0]?.text ?? null;
}

type Point = { x: number; y: number };
type Outline = { topLeft: Point; topRight: Point; bottomRight: Point; bottomLeft: Point };

const span = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);

/** The side lengths of an outline, clockwise from the top. */
const sides = (o: Outline) => [
  span(o.topLeft, o.topRight),
  span(o.topRight, o.bottomRight),
  span(o.bottomRight, o.bottomLeft),
  span(o.bottomLeft, o.topLeft),
];

/** How far an outline is from a square (equal sides, equal diagonals): 0 for a square. */
function squareDistortion(o: Outline): number {
  const s = sides(o);
  const d1 = span(o.topLeft, o.bottomRight);
  const d2 = span(o.topRight, o.bottomLeft);
  const longest = Math.max(...s);
  return (longest - Math.min(...s)) / longest + Math.abs(d1 - d2) / Math.max(d1, d2);
}

/**
 * Crops a located QR code out of `image` and repairs the damage a thermal
 * printer does to it, returning the crop in grayscale at 12 px per module.
 *
 * Receipt printers leave thin light streaks through the dark modules: along
 * the paper feed where a printhead dot fails to fire, and across it where a
 * row of the code prints faint. The ink also fades unevenly, leaving dark
 * modules mid-gray. Scaling the code to a fixed module size first keeps the
 * repair the same fraction of a module at any photo resolution:
 *
 * - A morphological closing over a 7 × 7 px square (a dark-favoring min, then
 *   a max over the same window) fills light gaps narrower than about 0.6
 *   module in either direction and gives the dark modules back their size:
 *   wide enough for a missing dot (about a third of a module on receipt
 *   printers), narrow enough to keep a one-module light gap open.
 * - A gamma of 2 pulls mid-grays toward black, so faded ink lands on the dark
 *   side of ZXing's local threshold.
 */
export function repairThermalPrint(
  image: { data: Uint8ClampedArray; width: number; height: number },
  position: Outline,
  moduleCount: number,
): ImageData {
  const { topLeft, topRight, bottomRight, bottomLeft } = position;
  const corners = [topLeft, topRight, bottomRight, bottomLeft];
  // From the mean side, so a lopsided outline from a failed read cannot blow
  // the scaled crop up past about twice its normal size.
  const moduleSize = sides(position).reduce((sum, side) => sum + side) / 4 / moduleCount;
  const scale = 12 / moduleSize;

  // Keep a quiet zone of 4 modules around the code (what the QR spec asks for).
  const margin = moduleSize * 4;
  const x0 = Math.max(0, Math.floor(Math.min(...corners.map((p) => p.x)) - margin));
  const y0 = Math.max(0, Math.floor(Math.min(...corners.map((p) => p.y)) - margin));
  const x1 = Math.min(image.width, Math.ceil(Math.max(...corners.map((p) => p.x)) + margin));
  const y1 = Math.min(image.height, Math.ceil(Math.max(...corners.map((p) => p.y)) + margin));
  const cropWidth = Math.max(1, x1 - x0);
  const cropHeight = Math.max(1, y1 - y0);

  const luma = new Uint8Array(cropWidth * cropHeight);
  for (let y = 0; y < cropHeight; y++) {
    for (let x = 0; x < cropWidth; x++) {
      const i = ((y0 + y) * image.width + x0 + x) * 4;
      const { data } = image;
      luma[y * cropWidth + x] = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
    }
  }

  // Bilinear resampling to 12 px per module. Every row reads the same source
  // columns with the same weights, so those are worked out once.
  const width = Math.max(1, Math.round(cropWidth * scale));
  const height = Math.max(1, Math.round(cropHeight * scale));
  const left = new Int32Array(width);
  const right = new Int32Array(width);
  const weight = new Float64Array(width);
  for (let x = 0; x < width; x++) {
    const sx = Math.min(cropWidth - 1, Math.max(0, (x + 0.5) / scale - 0.5));
    left[x] = Math.floor(sx);
    right[x] = Math.min(cropWidth - 1, left[x] + 1);
    weight[x] = sx - left[x];
  }
  const scaled = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(cropHeight - 1, Math.max(0, (y + 0.5) / scale - 0.5));
    const ya = Math.floor(sy);
    const above = ya * cropWidth;
    const below = Math.min(cropHeight - 1, ya + 1) * cropWidth;
    const fy = sy - ya;
    for (let x = 0, i = y * width; x < width; x++, i++) {
      const fx = weight[x];
      const top = luma[above + left[x]] * (1 - fx) + luma[above + right[x]] * fx;
      const bottom = luma[below + left[x]] * (1 - fx) + luma[below + right[x]] * fx;
      scaled[i] = top * (1 - fy) + bottom * fy;
    }
  }

  // The closing: a min over a 7 × 7 px square spreads the dark, and a max
  // over the same square shrinks it back. The max runs as a min of the
  // inverted image, which the output table below turns back.
  const spread = min7x7(scaled, width, height);
  for (let i = 0; i < spread.length; i++) spread[i] = 255 - spread[i];
  const inverted = min7x7(spread, width, height);

  // Gamma 2: mid-gray 128 becomes 64, while black and white stay put. Each
  // entry holds a whole RGBA pixel, so the loop writes one word per pixel.
  const table = new Uint32Array(256);
  const tableBytes = new Uint8Array(table.buffer);
  for (let v = 0; v < 256; v++) {
    const level = Math.round(((255 - v) * (255 - v)) / 255);
    tableBytes.set([level, level, level, 255], v * 4);
  }
  const data = new Uint8ClampedArray(width * height * 4);
  const pixels = new Uint32Array(data.buffer);
  for (let i = 0; i < inverted.length; i++) pixels[i] = table[inverted[i]];
  // A plain object, because jsdom has no ImageData; zxing-wasm only reads these fields.
  return { data, width, height, colorSpace: "srgb" };
}

/**
 * The darker of two gray levels, computed without a branch: the sign of
 * p - q selects p or q. On noisy paper which one is darker is a coin flip,
 * and a branch on it made the CPU mispredict so often that min7x7 ran more
 * than twice as slow.
 */
const darker = (p: number, q: number) => {
  const d = p - q;
  return q + (d & (d >> 31));
};

/**
 * The darkest pixel within 3 px of each pixel: a min over a 7 × 7 px square,
 * clipped at the image edges. It runs along the rows and then down the
 * columns, each time in three steps that keep 3 comparisons per pixel instead
 * of 6: pairs (x, x + 1), fours (two pairs, x .. x + 3), and the 7 px window
 * (two overlapping fours, x - 3 .. x + 3). Down the columns it combines whole
 * rows, so memory is read in order. This runs twice on every camera frame
 * that holds a damaged code.
 */
function min7x7(src: Uint8Array, width: number, height: number): Uint8Array {
  const a = new Uint8Array(src.length);
  const b = new Uint8Array(src.length);
  // to = min(from, from `shift` px further along each row, clipped to the row)
  const alongRows = (from: Uint8Array, to: Uint8Array, shift: number) => {
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const other = Math.min(width - 1, Math.max(0, x + shift));
        to[row + x] = darker(from[row + x], from[row + other]);
      }
    }
  };
  // to = min(from, from `shift` rows further down, clipped to the image)
  const downColumns = (from: Uint8Array, to: Uint8Array, shift: number) => {
    for (let y = 0; y < height; y++) {
      const row = y * width;
      const other = Math.min(height - 1, Math.max(0, y + shift)) * width;
      for (let x = 0; x < width; x++) {
        to[row + x] = darker(from[row + x], from[other + x]);
      }
    }
  };
  alongRows(src, a, 1);
  alongRows(a, b, 2);
  alongRows(b, a, -3);
  downColumns(a, b, 1);
  downColumns(b, a, 2);
  downColumns(a, b, -3);
  return b;
}

/**
 * Decodes a QR code from an uploaded image file. Tries the native detector
 * first when available (free on Chrome/Android), then zxing-wasm on a
 * high-resolution sample - dense fiscal QR codes often only resolve near full
 * resolution, and ZXing's own tryDownscale covers the smaller scales in the
 * same call. Returns the payload or null.
 */
export async function decodeQrFromFile(file: File): Promise<string | null> {
  const bitmap = await createImageBitmap(file);
  try {
    const detector = await getBarcodeDetector();
    if (detector) {
      try {
        const codes = await detector.detect(bitmap);
        if (codes[0]?.rawValue) return codes[0].rawValue;
      } catch {
        /* fall through to zxing-wasm */
      }
    }

    const maxDim = 3072;
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, width, height);
    const full = ctx.getImageData(0, 0, width, height);
    const decoded = await decodeQrFromImageData(full);
    if (decoded) return decoded;

    // A receipt shown on a dark screen (a screenshot of a receipt image) often
    // has the QR running edge to edge of the paper, so its finder patterns
    // touch the dark background and lose their quiet zone. Cropping to the
    // paper puts the QR against the image border, which ZXing does accept.
    const paper = paperBounds(full);
    if (!paper || (paper.width === width && paper.height === height)) return null;
    return await decodeQrFromImageData(
      ctx.getImageData(paper.x, paper.y, paper.width, paper.height),
    );
  } finally {
    bitmap.close();
  }
}

/**
 * Bounding box of the receipt paper in an image of a receipt against a darker
 * background. The paper is found as bright (luma above an Otsu threshold),
 * 4-connected areas: the largest one, merged with every other large one in the
 * same columns, because the separator rules printed across a fiscal receipt
 * cut its paper into stacked pieces. Returns null for an empty image.
 */
export function paperBounds(image: {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}): { x: number; y: number; width: number; height: number } | null {
  const { data, width, height } = image;
  const size = width * height;
  if (size === 0) return null;

  const luma = new Uint8Array(size);
  const histogram = new Uint32Array(256);
  for (let i = 0; i < size; i++) {
    const v = (data[i * 4] * 299 + data[i * 4 + 1] * 587 + data[i * 4 + 2] * 114) / 1000;
    luma[i] = v;
    histogram[luma[i]]++;
  }

  // Otsu: the threshold that maximizes the between-class variance.
  let total = 0;
  for (let v = 0; v < 256; v++) total += v * histogram[v];
  let threshold = 127;
  let best = -1;
  let countBelow = 0;
  let sumBelow = 0;
  for (let v = 0; v < 256; v++) {
    countBelow += histogram[v];
    if (countBelow === 0 || countBelow === size) continue;
    sumBelow += v * histogram[v];
    const meanBelow = sumBelow / countBelow;
    const meanAbove = (total - sumBelow) / (size - countBelow);
    const variance = countBelow * (size - countBelow) * (meanBelow - meanAbove) ** 2;
    if (variance > best) {
      best = variance;
      threshold = v;
    }
  }

  const visited = new Uint8Array(size);
  const stack = new Int32Array(size);
  const regions: Array<{ count: number; minX: number; minY: number; maxX: number; maxY: number }> =
    [];
  let top = 0;
  const push = (n: number) => {
    if (!visited[n] && luma[n] > threshold) {
      visited[n] = 1;
      stack[top++] = n;
    }
  };
  for (let start = 0; start < size; start++) {
    if (visited[start] || luma[start] <= threshold) continue;
    push(start);
    let count = 0;
    let minX = width;
    let minY = height;
    let maxX = 0;
    let maxY = 0;
    while (top > 0) {
      const p = stack[--top];
      const x = p % width;
      const y = (p - x) / width;
      count++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x > 0) push(p - 1);
      if (x < width - 1) push(p + 1);
      if (y > 0) push(p - width);
      if (y < height - 1) push(p + width);
    }
    regions.push({ count, minX, minY, maxX, maxY });
  }
  if (regions.length === 0) return null;

  const largest = regions.reduce((a, b) => (b.count > a.count ? b : a));
  let { minX, minY, maxX, maxY } = largest;
  for (const r of regions) {
    if (r.count * 4 < largest.count || r.maxX < largest.minX || r.minX > largest.maxX) continue;
    minX = Math.min(minX, r.minX);
    minY = Math.min(minY, r.minY);
    maxX = Math.max(maxX, r.maxX);
    maxY = Math.max(maxY, r.maxY);
  }
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}
