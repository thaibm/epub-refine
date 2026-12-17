import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import type { PdfExtractedImage } from './types.js';

const MIN_PT_SIZE = 45;
const MIN_PIXEL_SIZE = 80;
const MAX_IMAGE_DIM = 1600;
const JPEG_QUALITY = '82';

const HAS_SIPS = process.platform === 'darwin' && fs.existsSync('/usr/bin/sips');

interface RawImagePlacement {
  name: string;
  inlineData?: any;
  x: number;
  y: number;
  w: number;
  h: number;
}

type Matrix = [number, number, number, number, number, number];

function multiplyMatrix(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5]
  ];
}

function isContainedIn(inner: RawImagePlacement, outer: RawImagePlacement): boolean {
  const pad = 4;
  return (
    inner.x >= outer.x - pad &&
    inner.y >= outer.y - pad &&
    inner.x + inner.w <= outer.x + outer.w + pad &&
    inner.y + inner.h <= outer.y + outer.h + pad &&
    inner.w * inner.h < outer.w * outer.h * 0.9
  );
}

/** Chuyển dữ liệu pixel của PDF.js (Grayscale 1bpp, RGB 24bpp, RGBA 32bpp) sang buffer RGB 24bpp */
function toRgbBuffer(img: { width: number; height: number; kind?: number; data?: Uint8Array | Uint8ClampedArray }): Buffer | null {
  const { width, height, data } = img;
  if (!width || !height || !data) return null;

  const pixelCount = width * height;
  const kind = img.kind;

  // RGB_24BPP (kind === 2)
  if (kind === 2 || data.length === pixelCount * 3) {
    return Buffer.from(data.buffer, data.byteOffset, pixelCount * 3);
  }

  // RGBA_32BPP (kind === 3): trộn lên nền trắng
  if (kind === 3 || data.length === pixelCount * 4) {
    const rgb = Buffer.allocUnsafe(pixelCount * 3);
    for (let i = 0, j = 0; i < pixelCount * 4; i += 4, j += 3) {
      const a = data[i + 3];
      if (a === 255) {
        rgb[j] = data[i];
        rgb[j + 1] = data[i + 1];
        rgb[j + 2] = data[i + 2];
      } else {
        const inv = 255 - a;
        rgb[j] = (data[i] * a + 255 * inv) >> 8;
        rgb[j + 1] = (data[i + 1] * a + 255 * inv) >> 8;
        rgb[j + 2] = (data[i + 2] * a + 255 * inv) >> 8;
      }
    }
    return rgb;
  }

  // GRAYSCALE_1BPP (kind === 1)
  if (kind === 1) {
    const rowBytes = Math.ceil(width / 8);
    const rgb = Buffer.allocUnsafe(pixelCount * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const byte = data[y * rowBytes + (x >> 3)];
        const bit = (byte >> (7 - (x & 7))) & 1;
        const val = bit ? 255 : 0;
        const off = (y * width + x) * 3;
        rgb[off] = val;
        rgb[off + 1] = val;
        rgb[off + 2] = val;
      }
    }
    return rgb;
  }

  // Grayscale 8bpp
  if (data.length === pixelCount) {
    const rgb = Buffer.allocUnsafe(pixelCount * 3);
    for (let i = 0, j = 0; i < pixelCount; i++, j += 3) {
      const val = data[i];
      rgb[j] = val;
      rgb[j + 1] = val;
      rgb[j + 2] = val;
    }
    return rgb;
  }

  return null;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Fallback tạo file PNG thuần Node khi không chạy trên macOS */
function writeRgbAsPng(rgb: Buffer, width: number, height: number, outPath: string): void {
  const rowSize = width * 3;
  const raw = Buffer.allocUnsafe((rowSize + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (rowSize + 1)] = 0; // filter None
    rgb.copy(raw, y * (rowSize + 1) + 1, y * rowSize, (y + 1) * rowSize);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = zlib.deflateSync(raw, { level: 6 });
  const png = Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
  fs.writeFileSync(outPath, png);
}

/** Lưu RGB buffer thành JPEG (qua sips trên macOS) hoặc PNG fallback */
function saveRgbImage(rgb: Buffer, width: number, height: number, outDir: string, baseName: string): string {
  if (HAS_SIPS) {
    const tmpPpm = path.join(outDir, `${baseName}.tmp.ppm`);
    const outJpg = path.join(outDir, `${baseName}.jpg`);
    try {
      const header = Buffer.from(`P6\n${width} ${height}\n255\n`, 'ascii');
      fs.writeFileSync(tmpPpm, Buffer.concat([header, rgb]));
      const args = ['-s', 'format', 'jpeg', '-s', 'formatOptions', JPEG_QUALITY];
      if (Math.max(width, height) > MAX_IMAGE_DIM) {
        args.push('-Z', String(MAX_IMAGE_DIM));
      }
      args.push(tmpPpm, '--out', outJpg);
      execFileSync('/usr/bin/sips', args, { stdio: 'ignore' });
      return `${baseName}.jpg`;
    } finally {
      fs.rmSync(tmpPpm, { force: true });
    }
  }

  const outPng = path.join(outDir, `${baseName}.png`);
  writeRgbAsPng(rgb, width, height, outPng);
  return `${baseName}.png`;
}

async function resolvePageObject(page: any, name: string): Promise<any | null> {
  const getFromStore = (store: any): Promise<any | null> =>
    new Promise((resolve) => {
      if (!store) return resolve(null);
      try {
        if (store.has(name)) {
          resolve(store.get(name));
          return;
        }
      } catch {
        // Fallback sang callback async
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      }, 500);
      try {
        store.get(name, (obj: any) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(obj ?? null);
          }
        });
      } catch {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      }
    });

  const fromPage = await getFromStore(page.objs);
  if (fromPage) return fromPage;
  return getFromStore(page.commonObjs);
}

/**
 * Trích xuất tất cả ảnh minh hoạ có ý nghĩa trên một trang PDF số từ operatorList của PDF.js.
 * Lọc bỏ icon/ảnh rác quá nhỏ và các mảnh ảnh nằm lọt bên trong một ảnh lớn hơn.
 */
export async function extractImagesFromDigitalPage(
  page: any,
  operators: { fnArray: number[]; argsArray: any[] },
  ops: Record<string, number>,
  pageNumber: number,
  pageWidth: number,
  pageHeight: number,
  outDir: string
): Promise<PdfExtractedImage[]> {
  const placements: RawImagePlacement[] = [];
  const stack: Matrix[] = [];
  let ctm: Matrix = [1, 0, 0, 1, 0, 0];

  for (let i = 0; i < operators.fnArray.length; i++) {
    const fn = operators.fnArray[i];
    const args = operators.argsArray[i];

    if (fn === ops.save) {
      stack.push([...ctm]);
    } else if (fn === ops.restore) {
      ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
    } else if (fn === ops.transform) {
      ctm = multiplyMatrix(ctm, args as Matrix);
    } else if (fn === ops.paintImageXObject || fn === ops.paintInlineImageXObject) {
      const w = Math.hypot(ctm[0], ctm[1]);
      const h = Math.hypot(ctm[2], ctm[3]);
      if (w < MIN_PT_SIZE || h < MIN_PT_SIZE) continue;

      const x = Math.min(ctm[4], ctm[4] + ctm[0]);
      const y = Math.min(ctm[5], ctm[5] + ctm[3]);

      if (fn === ops.paintImageXObject && typeof args[0] === 'string') {
        placements.push({ name: args[0], x, y, w, h });
      } else if (fn === ops.paintInlineImageXObject && args[0]) {
        placements.push({ name: `inline_${i}`, inlineData: args[0], x, y, w, h });
      }
    }
  }

  if (placements.length === 0) return [];

  // Lọc bỏ các mảnh ảnh nằm lọt hoàn toàn bên trong một ảnh lớn hơn trên cùng trang
  const kept = placements.filter((item, idx) => !placements.some((other, oIdx) => oIdx !== idx && isContainedIn(item, other)));
  // Sắp xếp từ trên xuống dưới (y cao đến y thấp theo hệ toạ độ PDF gốc dưới-trái)
  kept.sort((a, b) => b.y + b.h - (a.y + a.h) || a.x - b.x);

  fs.mkdirSync(outDir, { recursive: true });
  const results: PdfExtractedImage[] = [];

  for (let idx = 0; idx < kept.length; idx++) {
    const item = kept[idx];
    const obj = item.inlineData ?? (await resolvePageObject(page, item.name));
    if (!obj || !obj.width || !obj.height) continue;
    if (obj.width < MIN_PIXEL_SIZE || obj.height < MIN_PIXEL_SIZE) continue;

    const rgb = toRgbBuffer(obj);
    if (!rgb) continue;

    const baseName = `page_${String(pageNumber).padStart(4, '0')}_img_${idx + 1}`;
    const fileName = saveRgbImage(rgb, obj.width, obj.height, outDir, baseName);

    results.push({
      fileName,
      pageNumber,
      width: obj.width,
      height: obj.height,
      bbox: {
        x: Math.max(0, item.x / pageWidth),
        y: Math.max(0, item.y / pageHeight),
        w: Math.min(1, item.w / pageWidth),
        h: Math.min(1, item.h / pageHeight)
      }
    });
  }

  return results;
}
