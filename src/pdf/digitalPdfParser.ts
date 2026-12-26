import fs from 'node:fs';
import path from 'node:path';
import { collectVectorPaths, extractImagesFromDigitalPage } from './digitalImageExtractor.js';
import { detectRegions } from './digitalRegions.js';
import type { RawItem, VectorPath } from './digitalRegions.js';
import { renderPdfRegions } from './regionRenderer.js';
import type {
  PdfDigitalExtraction,
  PdfDigitalLine,
  PdfDigitalPage,
  PdfDigitalTable,
  PdfExtractedImage,
  PdfLinkAnnotation,
  PdfOutlineNode,
  PdfTextSpan
} from './types.js';

export interface DigitalPdfParserOptions {
  onProgress?: (current: number, total: number) => void;
  extractImagesDir?: string;
}

const LINE_TOLERANCE = 3.5;
const WORD_GAP_RATIO = 0.18;

interface RawPageData {
  pageNumber: number;
  items: RawItem[];
  width: number;
  height: number;
  imageCount: number;
  images?: PdfExtractedImage[];
  paths: VectorPath[];
  /** Vị trí trên tờ PDF vật lý, để chụp đúng vùng khi tờ bị tách làm 2 trang logic */
  sheet: { page: number; offsetX: number };
  tables?: PdfDigitalTable[];
  hasUnhandledDrawing?: boolean;
  hasUnresolvedColumns?: boolean;
}

/** Chuyển toạ độ PDF user-space sang toạ độ hiển thị (đã áp dụng page.rotate), gốc dưới-trái */
function toVisualPoint(
  viewport: { width: number; height: number; convertToViewportPoint(x: number, y: number): number[] },
  pdfX: number,
  pdfY: number
): { x: number; y: number } {
  const [vx, vy] = viewport.convertToViewportPoint(pdfX, pdfY);
  return { x: vx, y: viewport.height - vy };
}

/** Nhận diện tài liệu PDF dàn 2 trang/tờ (2-up landscape) để tách thành 2 trang logic trái/phải */
function detectTwoUpSpread(rawPages: RawPageData[]): boolean {
  let multiLinePages = 0;
  let twoUpPages = 0;

  for (const page of rawPages) {
    if (page.width <= page.height * 1.15) continue;
    if (page.items.length < 20) continue;
    multiLinePages++;

    const mid = page.width / 2;
    const topBand = page.height * 0.88;
    const bottomBand = page.height * 0.15;
    let leftCount = 0;
    let rightCount = 0;
    let crossingBodyCount = 0;

    for (const item of page.items) {
      // Bỏ qua dải header/footer sát mép trên/dưới (thường chứa ngày in hoặc vạch phân cách |)
      if (item.y > topBand || item.y < bottomBand) continue;
      const xEnd = item.x + item.width;
      if (item.x < mid - 12 && xEnd > mid + 12) {
        crossingBodyCount++;
      } else if (xEnd <= mid + 12) {
        leftCount++;
      } else if (item.x >= mid - 12) {
        rightCount++;
      }
    }

    const totalBody = leftCount + rightCount + crossingBodyCount;
    if (totalBody >= 15 && leftCount >= 5 && rightCount >= 5 && crossingBodyCount <= Math.max(1, totalBody * 0.02)) {
      twoUpPages++;
    }
  }

  return multiLinePages >= 2 && twoUpPages / multiLinePages >= 0.5;
}

/** Tách một tờ 2-up thành 2 trang logic (trái = 2p-1, phải = 2p) với hệ toạ độ x độc lập */
function splitTwoUpPage(raw: RawPageData): [RawPageData, RawPageData] {
  const mid = raw.width / 2;
  const leftItems: RawItem[] = [];
  const rightItems: RawItem[] = [];

  for (const item of raw.items) {
    const centerX = item.x + item.width / 2;
    // Bỏ vạch phân cách cột "|" nằm chính giữa khe 2 trang
    if (Math.abs(centerX - mid) <= 15 && item.text.trim() === '|') continue;

    if (centerX < mid) {
      leftItems.push(item);
    } else {
      rightItems.push({ ...item, x: Math.max(0, item.x - mid) });
    }
  }

  const leftPageNum = raw.pageNumber * 2 - 1;
  const rightPageNum = raw.pageNumber * 2;
  const leftImages: PdfExtractedImage[] = [];
  const rightImages: PdfExtractedImage[] = [];

  for (const img of raw.images || []) {
    if (!img.bbox) {
      leftImages.push({ ...img, pageNumber: leftPageNum });
      continue;
    }
    const imgCenterX = img.bbox.x + img.bbox.w / 2;
    if (imgCenterX < 0.5) {
      leftImages.push({
        ...img,
        pageNumber: leftPageNum,
        bbox: { ...img.bbox, x: Math.min(1, img.bbox.x * 2), w: Math.min(1, img.bbox.w * 2) }
      });
    } else {
      rightImages.push({
        ...img,
        pageNumber: rightPageNum,
        bbox: { ...img.bbox, x: Math.max(0, (img.bbox.x - 0.5) * 2), w: Math.min(1, img.bbox.w * 2) }
      });
    }
  }

  const leftPaths = raw.paths.filter((p) => (p.x0 + p.x1) / 2 < mid);
  const rightPaths = raw.paths
    .filter((p) => (p.x0 + p.x1) / 2 >= mid)
    .map((p) => ({ ...p, x0: p.x0 - mid, x1: p.x1 - mid }));

  return [
    {
      pageNumber: leftPageNum,
      paths: leftPaths,
      sheet: { page: raw.pageNumber, offsetX: 0 },
      items: leftItems,
      width: mid,
      height: raw.height,
      imageCount: leftImages.length,
      images: leftImages.length > 0 ? leftImages : undefined
    },
    {
      pageNumber: rightPageNum,
      paths: rightPaths,
      sheet: { page: raw.pageNumber, offsetX: mid },
      items: rightItems,
      width: mid,
      height: raw.height,
      imageCount: rightImages.length,
      images: rightImages.length > 0 ? rightImages : undefined
    }
  ];
}

/**
 * Đọc toàn bộ tài liệu PDF số: text kèm font và toạ độ, bookmark, link nội bộ và metadata.
 * Luôn đọc đủ mọi trang vì mục lục có thể nằm ngoài khoảng trang người dùng chọn.
 */
export async function parseDigitalPdf(
  pdfPath: string,
  options: DigitalPdfParserOptions = {}
): Promise<PdfDigitalExtraction> {
  const pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const absPdfPath = path.resolve(pdfPath);
  const data = new Uint8Array(await fs.promises.readFile(absPdfPath));
  const doc = await pdfjsLib.getDocument({ data, verbosity: 0 }).promise;

  const totalPages = doc.numPages;
  const imageOps = new Set<number>([
    pdfjsLib.OPS.paintImageXObject,
    pdfjsLib.OPS.paintInlineImageXObject,
    pdfjsLib.OPS.paintImageMaskXObject
  ]);

  const resolveDest = async (dest: unknown): Promise<{ page: number; y: number } | null> => {
    try {
      const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
      if (!Array.isArray(explicit) || !explicit[0]) return null;
      const page = (await doc.getPageIndex(explicit[0])) + 1;
      const fit = explicit[1]?.name;
      const rawY = fit === 'XYZ' ? explicit[3] : fit === 'FitH' || fit === 'FitBH' ? explicit[2] : null;
      return { page, y: typeof rawY === 'number' ? rawY : Number.POSITIVE_INFINITY };
    } catch {
      return null;
    }
  };

  const rawPages: RawPageData[] = [];
  const rawLinks: { link: PdfLinkAnnotation; pageWidth: number }[] = [];

  for (let p = 1; p <= totalPages; p++) {
    options.onProgress?.(p, totalPages);

    const page = await doc.getPage(p);
    const viewport = page.getViewport({ scale: 1.0 });
    // getOperatorList nạp font vào commonObjs để đọc được tên font thật (đậm/nghiêng)
    const operators = await page.getOperatorList();
    const textContent = await page.getTextContent();
    const imageCount = operators.fnArray.filter((op: number) => imageOps.has(op)).length;

    const fontStyle = (fontName: string): { bold: boolean; italic: boolean } => {
      try {
        const font = page.commonObjs.get(fontName) as { name?: string; bold?: boolean; italic?: boolean };
        const name = font.name || '';
        return {
          bold: Boolean(font.bold) || /bold|black|heavy/i.test(name),
          italic: Boolean(font.italic) || /italic|oblique/i.test(name)
        };
      } catch {
        return { bold: false, italic: false };
      }
    };

    const rawItems: RawItem[] = [];
    for (const item of textContent.items as any[]) {
      if (!item.str || item.str.trim() === '') continue;
      // Áp dụng viewport.transform để chuẩn hoá toạ độ theo góc xoay thực tế (0/90/180/270)
      const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
      const x = tx[4];
      const y = viewport.height - tx[5];
      const fontSize = Math.hypot(tx[0], tx[1]) || Math.hypot(tx[2], tx[3]) || item.height || 12;
      rawItems.push({
        text: item.str,
        x,
        y,
        width: item.width || 0,
        fontSize: Math.round(fontSize * 10) / 10,
        ...fontStyle(item.fontName)
      });
    }

    let images: PdfExtractedImage[] | undefined;
    if (options.extractImagesDir && imageCount > 0) {
      const extracted = await extractImagesFromDigitalPage(
        page,
        operators,
        pdfjsLib.OPS,
        p,
        viewport.width,
        viewport.height,
        options.extractImagesDir,
        viewport.transform as [number, number, number, number, number, number]
      );
      if (extracted.length > 0) images = extracted;
    }

    rawPages.push({
      pageNumber: p,
      items: rawItems,
      width: viewport.width,
      height: viewport.height,
      imageCount,
      images,
      paths: collectVectorPaths(
        operators,
        pdfjsLib.OPS,
        viewport.height,
        viewport.transform as [number, number, number, number, number, number]
      ),
      sheet: { page: p, offsetX: 0 }
    });

    for (const annotation of (await page.getAnnotations()) as any[]) {
      if (annotation.subtype !== 'Link' || !annotation.dest) continue;
      const target = await resolveDest(annotation.dest);
      if (!target) continue;
      const [rx1, ry1, rx2, ry2] = annotation.rect as [number, number, number, number];
      const p1 = toVisualPoint(viewport, rx1, ry1);
      const p2 = toVisualPoint(viewport, rx2, ry2);
      rawLinks.push({
        pageWidth: viewport.width,
        link: {
          page: p,
          rect: [Math.min(p1.x, p2.x), Math.min(p1.y, p2.y), Math.max(p1.x, p2.x), Math.max(p1.y, p2.y)],
          targetPage: target.page,
          targetY: target.y
        }
      });
    }
  }

  const outline: PdfOutlineNode[] = [];
  const walkOutline = async (items: any[] | null, depth: number): Promise<void> => {
    for (const item of items || []) {
      const target = await resolveDest(item.dest);
      if (target && item.title?.trim()) {
        outline.push({ title: item.title.trim(), depth, page: target.page, y: target.y });
      }
      await walkOutline(item.items, depth + 1);
    }
  };
  await walkOutline(await doc.getOutline(), 0);

  // Nếu PDF dàn 2 trang/tờ (2-up landscape), tách mỗi tờ thành 2 trang logic trái/phải
  const isTwoUp = detectTwoUpSpread(rawPages);
  const logicalRawPages = isTwoUp ? rawPages.flatMap(splitTwoUpPage) : rawPages;

  if (options.extractImagesDir) applyRegions(logicalRawPages, absPdfPath, options.extractImagesDir);

  const pages: PdfDigitalPage[] = logicalRawPages.map((rp) => {
    const lines = groupIntoLines(rp.items, rp.pageNumber, rp.width, rp.height);
    return {
      pageNumber: rp.pageNumber,
      lines,
      rawText: lines.map((l) => l.text).join('\n'),
      width: rp.width,
      height: rp.height,
      imageCount: rp.imageCount,
      images: rp.images,
      tables: rp.tables,
      hasUnhandledDrawing: rp.hasUnhandledDrawing,
      hasUnresolvedColumns: rp.hasUnresolvedColumns
    };
  });

  const finalOutline: PdfOutlineNode[] = isTwoUp
    ? outline.map((node) => ({ ...node, page: node.page * 2 - 1 }))
    : outline;

  const links: PdfLinkAnnotation[] = rawLinks.map(({ link, pageWidth }) => {
    if (!isTwoUp) return link;
    const mid = pageWidth / 2;
    const centerX = (link.rect[0] + link.rect[2]) / 2;
    const inRight = centerX >= mid;
    return {
      page: inRight ? link.page * 2 : link.page * 2 - 1,
      rect: inRight
        ? [Math.max(0, link.rect[0] - mid), link.rect[1], Math.max(0, link.rect[2] - mid), link.rect[3]]
        : link.rect,
      targetPage: link.targetPage * 2 - 1,
      targetY: link.targetY
    };
  });

  const metadata = (await doc.getMetadata()).info as { Title?: string; Author?: string };
  const fileName = path.basename(absPdfPath);

  return {
    totalPages: pages.length,
    pages,
    sourcePdfPath: absPdfPath,
    fileName,
    baseName: path.basename(fileName, path.extname(fileName)),
    pdfType: 'digital',
    extractedImagesDir: options.extractImagesDir,
    outline: finalOutline,
    links,
    info: { title: metadata.Title?.trim() || undefined, author: metadata.Author?.trim() || undefined }
  };
}

/**
 * Tách hình vẽ vector, biểu mẫu và bảng ra khỏi dòng chữ thường.
 * Hình và biểu mẫu được chụp thành ảnh; nhãn chữ bên trong chỉ bị bỏ khỏi thân sách khi chụp thành công.
 */
function applyRegions(rawPages: RawPageData[], pdfPath: string, outDir: string): void {
  const regions = detectRegions(
    rawPages.map((rp) => ({
      ...rp,
      imageBoxes: (rp.images || [])
        .filter((img) => img.bbox)
        .map(({ bbox }) => ({
          x0: bbox!.x * rp.width,
          y0: bbox!.y * rp.height,
          x1: (bbox!.x + bbox!.w) * rp.width,
          y1: (bbox!.y + bbox!.h) * rp.height
        }))
    }))
  );

  const jobs = regions.flatMap((region, index) => {
    const { sheet, pageNumber } = rawPages[index];
    return region.imageRegions.map((r, n) => {
      const fileName = `page_${String(pageNumber).padStart(4, '0')}_${r.kind}_${n + 1}.png`;
      return { index, region: r, fileName, page: sheet.page, x: r.x0 + sheet.offsetX, y: r.y0, w: r.x1 - r.x0, h: r.y1 - r.y0, out: path.resolve(outDir, fileName) };
    });
  });
  fs.mkdirSync(outDir, { recursive: true });
  const rendered = renderPdfRegions(
    pdfPath,
    jobs.map(({ page, x, y, w, h, out }) => ({ page, x, y, w, h, out }))
  );

  regions.forEach((region, index) => {
    const rp = rawPages[index];
    const removed = new Set<RawItem>();
    rp.hasUnhandledDrawing = region.hasUnhandledDrawing || (!rendered && region.imageRegions.length > 0);

    rp.hasUnresolvedColumns = region.skippedColumns;

    if (region.tables.length > 0) {
      rp.tables = region.tables.map((table) => {
        table.items.forEach((item) => removed.add(item));
        return {
          pageNumber: rp.pageNumber,
          top: table.y1,
          rows: table.rows.map((row) => row.map((cell) => groupIntoLines(cell, rp.pageNumber, rp.width, rp.height)))
        };
      });
    }
    if (rendered) {
      const pageImages = jobs
        .filter((job) => job.index === index)
        .map(({ region: r, fileName, w, h }): PdfExtractedImage => {
          r.items.forEach((item) => removed.add(item));
          const labels = groupIntoLines(r.items, rp.pageNumber, rp.width, rp.height).map((l) => l.text).join('; ');
          return {
            fileName,
            pageNumber: rp.pageNumber,
            kind: r.kind,
            alt: labels || undefined,
            bbox: { x: r.x0 / rp.width, y: r.y0 / rp.height, w: w / rp.width, h: h / rp.height }
          };
        });
      if (pageImages.length > 0) rp.images = [...(rp.images || []), ...pageImages];
    }
    if (removed.size > 0) rp.items = rp.items.filter((item) => !removed.has(item));
  });
}

function groupIntoLines(
  items: RawItem[],
  pageNumber: number,
  pageWidth: number,
  pageHeight: number
): PdfDigitalLine[] {
  const buckets: { y: number; items: RawItem[] }[] = [];
  for (const item of items) {
    const bucket = buckets.find((b) => Math.abs(b.y - item.y) < LINE_TOLERANCE);
    if (bucket) bucket.items.push(item);
    else buckets.push({ y: item.y, items: [item] });
  }
  buckets.sort((a, b) => b.y - a.y);

  const lines: PdfDigitalLine[] = [];
  for (const bucket of buckets) {
    bucket.items.sort((a, b) => a.x - b.x);
    const spans = joinSpans(bucket.items);
    const text = spans.map((s) => s.text).join('').replace(/\s+/g, ' ').trim();
    if (!text) continue;

    const first = bucket.items[0];
    const last = bucket.items[bucket.items.length - 1];
    const xEnd = last.x + last.width;
    const totalChars = spans.reduce((sum, s) => sum + s.text.length, 0);
    const boldChars = spans.filter((s) => s.bold).reduce((sum, s) => sum + s.text.length, 0);
    const fontSize = Math.max(...bucket.items.map((i) => i.fontSize));

    lines.push({
      text,
      pageNumber,
      x: first.x,
      xEnd,
      baseline: bucket.y,
      fontSize,
      spans,
      boldRatio: totalChars ? boldChars / totalChars : 0,
      confidence: 1,
      bbox: {
        x: Math.max(0, first.x / pageWidth),
        y: Math.max(0, bucket.y / pageHeight),
        w: Math.min(1, (xEnd - first.x) / pageWidth),
        h: Math.min(1, fontSize / pageHeight)
      }
    });
  }
  return lines;
}

/** Ghép các phần tử trên một dòng, chỉ thêm khoảng trắng khi trên trang thực sự có khoảng cách */
function joinSpans(items: RawItem[]): PdfTextSpan[] {
  const spans: PdfTextSpan[] = [];
  let previous: RawItem | null = null;

  for (const item of items) {
    let text = item.text;
    if (previous) {
      const gap = item.x - (previous.x + previous.width);
      const hasSpace = /\s$/.test(previous.text) || /^\s/.test(text);
      if (!hasSpace && gap > item.fontSize * WORD_GAP_RATIO) text = ` ${text}`;
    }

    const last = spans[spans.length - 1];
    if (last && last.bold === item.bold && last.italic === item.italic) {
      last.text += text;
      last.width = item.x + item.width - last.x;
    } else {
      const { y: _y, ...span } = item;
      spans.push({ ...span, text });
    }
    previous = item;
  }
  return spans;
}
