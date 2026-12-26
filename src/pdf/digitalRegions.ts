import type { PdfTextSpan } from './types.js';

/** Một mẩu chữ thô kèm đường chân chữ */
export interface RawItem extends PdfTextSpan {
  y: number;
}

/** Khung bao của một nét vẽ vector, toạ độ hiển thị (gốc dưới-trái, point) */
export interface VectorPath {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Chỉ gồm các cạnh ngang/dọc (ô, đường kẻ), không có nét cong hay chéo */
  rectilinear: boolean;
  /** Có cạnh thẳng nằm chéo: chắc chắn là hình vẽ, không phải khung chữ */
  diagonal: boolean;
}

export interface RegionPage {
  pageNumber: number;
  items: RawItem[];
  width: number;
  height: number;
  paths: VectorPath[];
  /** Vùng ảnh bitmap đã trích xuất, theo point */
  imageBoxes: Box[];
}

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface ImageRegion extends Box {
  kind: 'figure' | 'form' | 'table';
  items: RawItem[];
}

export interface TableRegion extends Box {
  rows: RawItem[][][]; // hàng -> ô -> mẩu chữ
  items: RawItem[];
}

export interface PageRegions {
  imageRegions: ImageRegion[];
  tables: TableRegion[];
  /** Trang có nét vẽ đáng kể nhưng không đủ chắc để chụp thành hình */
  hasUnhandledDrawing: boolean;
  /** Trang có khe dọc chia cột chữ */
  hasGutter: boolean;
  /** Trang nhiều cột được giữ làm chữ thường vì không chắc là bảng */
  skippedColumns?: boolean;
}

interface Row {
  y: number;
  items: RawItem[];
  x0: number;
  x1: number;
  fontSize: number;
  text: string;
}

interface DocMetrics {
  bodyFont: number;
  columnWidth: number;
  leading: number;
}

const ROW_TOLERANCE = 3.5;
const CLUSTER_GAP = 14;
const MIN_FIGURE_WIDTH = 60;
const MIN_FIGURE_HEIGHT = 14;
const MIN_FIGURE_AREA = 2500;
const MAX_FIGURE_WORDS = 80;
const WIDE_GAP = 22;
const MIN_GUTTER = 5;
const ALIGN_TOLERANCE = 2;
const MARKER_REGEX = /^(?:[([]?(?:\d{1,3}(?:\.\d+)*|[a-zđ]|[ivx]{1,5})[.):\]]?|[-–—•●▪■◦*·+o§\uE000-\uF8FF])$/iu;

const NUMERIC_REGEX = /^\d[\d\s./–-]*$/;

const wordCount = (text: string) => text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
/** Ghép chữ, chỉ thêm khoảng trắng khi có khoảng hở thật (PDF.js hay cắt rời các chữ có dấu) */
const itemsText = (items: RawItem[]) =>
  items
    .map((item, i) => {
      const previous = items[i - 1];
      if (!previous) return item.text;
      const sameRow = Math.abs(previous.y - item.y) < ROW_TOLERANCE;
      const touching = sameRow && Math.abs(item.x - previous.x - previous.width) <= item.fontSize * 0.18;
      return touching ? item.text : ` ${item.text}`;
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();

export function groupRows(items: RawItem[]): Row[] {
  const buckets: { y: number; items: RawItem[] }[] = [];
  for (const item of items) {
    const bucket = buckets.find((b) => Math.abs(b.y - item.y) < ROW_TOLERANCE);
    if (bucket) bucket.items.push(item);
    else buckets.push({ y: item.y, items: [item] });
  }
  return buckets
    .sort((a, b) => b.y - a.y)
    .map(({ y, items: rowItems }) => {
      const sorted = [...rowItems].sort((a, b) => a.x - b.x);
      return {
        y,
        items: sorted,
        x0: sorted[0].x,
        x1: Math.max(...sorted.map((i) => i.x + i.width)),
        fontSize: Math.max(...sorted.map((i) => i.fontSize)),
        text: itemsText(sorted)
      };
    });
}

function computeDocMetrics(pages: RegionPage[]): DocMetrics {
  const chars = new Map<number, number>();
  const widths: number[] = [];
  const gaps: number[] = [];
  for (const page of pages) {
    const rows = groupRows(page.items);
    rows.forEach((row, i) => {
      for (const item of row.items) chars.set(item.fontSize, (chars.get(item.fontSize) || 0) + item.text.length);
      widths.push(row.x1 - row.x0);
      if (i > 0) gaps.push(rows[i - 1].y - row.y);
    });
  }
  widths.sort((a, b) => a - b);
  gaps.sort((a, b) => a - b);
  const bodyFont = [...chars.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 12;
  return {
    bodyFont,
    columnWidth: widths[Math.floor(widths.length * 0.8)] ?? 300,
    leading: gaps[gaps.length >> 1] ?? bodyFont * 1.2
  };
}

const pathKey = (p: Box) => [p.x0, p.y0, p.x1, p.y1].map((v) => Math.round(v / 2)).join(',');

/** Gom các nét vẽ nằm gần nhau thành từng cụm */
function clusterPaths(paths: VectorPath[]): (Box & { paths: VectorPath[] })[] {
  let clusters = paths.map((p) => ({ x0: p.x0, y0: p.y0, x1: p.x1, y1: p.y1, paths: [p] }));
  let merged = true;
  while (merged) {
    merged = false;
    const next: typeof clusters = [];
    for (const cluster of clusters) {
      const target = next.find(
        (c) =>
          cluster.x0 <= c.x1 + CLUSTER_GAP &&
          cluster.x1 >= c.x0 - CLUSTER_GAP &&
          cluster.y0 <= c.y1 + CLUSTER_GAP &&
          cluster.y1 >= c.y0 - CLUSTER_GAP
      );
      if (!target) {
        next.push(cluster);
        continue;
      }
      target.x0 = Math.min(target.x0, cluster.x0);
      target.y0 = Math.min(target.y0, cluster.y0);
      target.x1 = Math.max(target.x1, cluster.x1);
      target.y1 = Math.max(target.y1, cluster.y1);
      target.paths.push(...cluster.paths);
      merged = true;
    }
    clusters = next;
  }
  return clusters;
}

function hasWideGap(row: Row, minGap = WIDE_GAP): boolean {
  return row.items.some((item, i) => i > 0 && item.x - (row.items[i - 1].x + row.items[i - 1].width) >= minGap);
}

const rowTop = (row: Row) => row.y + row.fontSize * 0.85;
const rowBottom = (row: Row) => row.y - row.fontSize * 0.28;

/** Nới khung vùng thêm một chút nhưng không chạm vào các dòng chữ còn lại phía trên/dưới */
function padBox(box: Box, others: Row[], page: RegionPage): Box {
  const pad = 5;
  let y1 = Math.min(page.height, box.y1 + pad);
  let y0 = Math.max(0, box.y0 - pad);
  for (const row of others) {
    if (row.x1 < box.x0 || row.x0 > box.x1) continue;
    if (row.y >= box.y1 - 1) y1 = Math.min(y1, Math.max(box.y1, rowBottom(row) - 0.5));
    else if (rowTop(row) <= box.y0 + 1) y0 = Math.max(y0, Math.min(box.y0, rowTop(row) + 0.5));
  }
  return { x0: Math.max(0, box.x0 - pad), x1: Math.min(page.width, box.x1 + pad), y0, y1 };
}

function growBox(box: Box, rows: Row[]): Box {
  return rows.reduce(
    (b, row) => ({
      x0: Math.min(b.x0, row.x0),
      x1: Math.max(b.x1, row.x1),
      y0: Math.min(b.y0, rowBottom(row)),
      y1: Math.max(b.y1, rowTop(row))
    }),
    box
  );
}

function findFigures(
  page: RegionPage,
  metrics: DocMetrics,
  repeated: Set<string>
): { figures: ImageRegion[]; hasUnhandledDrawing: boolean } {
  const usable = page.paths.filter((p) => {
    const w = p.x1 - p.x0;
    const h = p.y1 - p.y0;
    if (w > page.width * 0.85 && h > page.height * 0.85) return false;
    if (w > page.width * 0.98 || h > page.height * 0.98) return false;
    return !repeated.has(pathKey(p));
  });

  const figures: ImageRegion[] = [];
  let hasUnhandledDrawing = false;
  const taken = new Set<RawItem>();

  for (const cluster of clusterPaths(usable)) {
    const w = cluster.x1 - cluster.x0;
    const h = cluster.y1 - cluster.y0;
    if (w < MIN_FIGURE_WIDTH || h < MIN_FIGURE_HEIGHT || w * h < MIN_FIGURE_AREA) continue;

    const insideImage = page.imageBoxes.some(
      (img) =>
        Math.max(0, Math.min(img.x1, cluster.x1) - Math.max(img.x0, cluster.x0)) *
          Math.max(0, Math.min(img.y1, cluster.y1) - Math.max(img.y0, cluster.y0)) >
        w * h * 0.5
    );
    if (insideImage) continue;

    // Ô và đường kẻ đơn thuần thường là khung chữ hoặc bảng, chỉ nhận khi có nhiều ô (ví dụ dải màu)
    const solid = cluster.paths.filter((p) => p.x1 - p.x0 > 3 && p.y1 - p.y0 > 3);
    const allRectilinear = cluster.paths.every((p) => p.rectilinear);
    const rows = groupRows(page.items.filter((i) => !taken.has(i)));
    const band = rows.filter((row) => row.y + row.fontSize * 0.3 > cluster.y0 && row.y + row.fontSize * 0.3 < cluster.y1);
    const inside = page.items.filter(
      (i) => i.x + i.width / 2 > cluster.x0 && i.x + i.width / 2 < cluster.x1 && i.y > cluster.y0 - 2 && i.y < cluster.y1
    );
    const insideWords = wordCount(itemsText(inside));

    if (solid.length === 0) continue;
    if (allRectilinear && (new Set(solid.map(pathKey)).size < 6 || insideWords > 40)) {
      if (solid.length >= 3) hasUnhandledDrawing = true;
      continue;
    }
    if (insideWords > MAX_FIGURE_WORDS || (cluster.paths.length <= 3 && insideWords >= 4 && !cluster.paths.some((p) => p.diagonal))) {
      hasUnhandledDrawing = true;
      continue;
    }

    // Chữ thân sách chạy song song bên cạnh hình (bố cục nhiều cột): chỉ lấy nhãn nằm trong khung hình
    const sideText = band.filter((row) => {
      const outside = row.items.filter((i) => i.x > cluster.x1 + 4 || i.x + i.width < cluster.x0 - 4);
      const width = outside.reduce((sum, i) => sum + i.width, 0);
      return outside.length > 0 && row.fontSize >= metrics.bodyFont - 0.6 && width > metrics.columnWidth * 0.5;
    });
    const wrapped = sideText.length >= 2;

    let box: Box = { x0: cluster.x0, y0: cluster.y0, x1: cluster.x1, y1: cluster.y1 };
    let absorbed: RawItem[];
    if (wrapped) {
      // Lấy cả nhãn cỡ nhỏ chạm mép hình để ảnh không cắt ngang chữ
      const touching = page.items.filter(
        (i) =>
          !inside.includes(i) &&
          !taken.has(i) &&
          i.fontSize < metrics.bodyFont - 0.5 &&
          i.x < cluster.x1 + 6 &&
          itemEnd(i) > cluster.x0 - 6 &&
          i.y > cluster.y0 - 6 &&
          i.y < cluster.y1 + 2
      );
      absorbed = [...inside, ...touching];
      if (absorbed.length > 0) box = growBox(box, groupRows(absorbed));
    } else {
      const absorbedRows = [...band];
      if (band.length > 0) box = growBox(box, band);
      const isLabelRow = (row: Row): boolean => {
        if (row.fontSize > metrics.bodyFont - 0.8 || row.items.every((i) => i.bold)) return false;
        // Một mục của danh sách chú giải bên dưới hình thì để lại làm chữ thường
        const tokens = row.text.split(' ');
        if (tokens.length > 1 && MARKER_REGEX.test(tokens[0]) && tokens.filter((t) => MARKER_REGEX.test(t)).length < 2) return false;
        return (
          row.fontSize < metrics.bodyFont * 0.65 || hasWideGap(row, 14) || row.x1 - row.x0 < metrics.columnWidth * 0.62
        );
      };
      const above = rows.filter((r) => !band.includes(r) && r.y >= cluster.y1 - 1).reverse();
      const below = rows.filter((r) => !band.includes(r) && r.y < cluster.y1 - 1);
      for (const [side, limit] of [[above, 14], [below, 24]] as const) {
        for (const row of side) {
          const gap = side === above ? rowBottom(row) - box.y1 : box.y0 - rowTop(row);
          if (gap > limit || !isLabelRow(row)) break;
          absorbedRows.push(row);
          box = growBox(box, [row]);
        }
      }
      absorbed = absorbedRows.flatMap((r) => r.items);
    }

    absorbed.forEach((i) => taken.add(i));
    const absorbedSet = new Set(absorbed);
    const others = groupRows(page.items.filter((i) => !absorbedSet.has(i)));
    figures.push({ kind: 'figure', items: absorbed, ...padBox(box, others, page) });
  }
  return { figures, hasUnhandledDrawing };
}

interface GutterRun {
  rows: Row[];
  cuts: number[];
}

const itemEnd = (i: RawItem) => i.x + i.width;

/** Tìm chuỗi dòng liên tiếp có một khe dọc trống và cột phải thẳng hàng tại x = cut */
function runForCut(rows: Row[], cut: number, metrics: DocMetrics): Row[][] {
  const runs: Row[][] = [];
  let current: Row[] = [];
  const flush = () => {
    if (current.length > 0) runs.push(current);
    current = [];
  };
  for (const row of rows) {
    const clear = !row.items.some((i) => i.x < cut - ALIGN_TOLERANCE && itemEnd(i) > cut - MIN_GUTTER);
    const right = row.items.find((i) => i.x >= cut - ALIGN_TOLERANCE);
    const aligned = !right || right.x <= cut + ALIGN_TOLERANCE;
    const previous = current[current.length - 1];
    // Cột đầu là số/năm dài hơn thường lệ ("1947-1954") đẩy cột sau lệch sang phải một chút
    const second = row.items.findIndex((item, i) => i > 0 && item.x - itemEnd(row.items[i - 1]) >= MIN_GUTTER);
    const shifted =
      previous !== undefined &&
      second > 0 &&
      Math.abs(row.x0 - current[0].x0) <= ALIGN_TOLERANCE &&
      row.items[second].x > cut &&
      row.items[second].x <= cut + 40 &&
      NUMERIC_REGEX.test(itemsText(row.items.slice(0, second)));
    if (!shifted && (!clear || !aligned)) {
      flush();
      continue;
    }
    if (previous && previous.y - row.y > metrics.leading * 4.2) flush();
    current.push(row);
  }
  flush();
  return runs;
}

function trimRun(run: Row[], cut: number, metrics: DocMetrics): Row[] {
  const hasRight = (row: Row) => row.items.some((i) => i.x >= cut - ALIGN_TOLERANCE);
  let start = 0;
  while (start < run.length && !hasRight(run[start])) start++;
  let end = run.length;
  while (end > start) {
    const row = run[end - 1];
    if (hasRight(row)) break;
    // Cột trái dài hơn cột phải thì dòng chỉ có cột trái vẫn thuộc ô cuối
    if (end - 2 >= start && run[end - 2].y - row.y <= metrics.leading * 1.2) {
      let tailStart = end - 1;
      while (tailStart > start && !hasRight(run[tailStart])) tailStart--;
      if (end - 1 - tailStart <= 3) break;
    }
    end--;
  }
  return run.slice(start, end);
}

function findTables(page: RegionPage, items: RawItem[], metrics: DocMetrics): { tables: TableRegion[]; hasGutter: boolean } {
  const tables: TableRegion[] = [];
  let hasGutter = false;
  let remaining = groupRows(items);

  for (let guard = 0; guard < 10; guard++) {
    const starts = new Map<number, number>();
    for (const row of remaining) {
      row.items.forEach((item, i) => {
        if (i === 0 || item.x - itemEnd(row.items[i - 1]) < MIN_GUTTER) return;
        const key = Math.round(item.x);
        starts.set(key, (starts.get(key) || 0) + 1);
      });
    }

    let best: { run: Row[]; cut: number } | null = null;
    for (const [cut, count] of starts) {
      if (count < 2) continue;
      for (const raw of runForCut(remaining, cut, metrics)) {
        const run = trimRun(raw, cut, metrics);
        if (run.length < 4 || !isColumnRun(run, cut)) continue;
        hasGutter = true;
        if (!isTableRun(run, cut, metrics)) continue;
        if (!best || run.length > best.run.length || (run.length === best.run.length && cut < best.cut)) {
          best = { run, cut };
        }
      }
    }
    if (!best) break;

    const cuts = [best.cut];
    for (const [cut, count] of [...starts].sort((a, b) => a[0] - b[0])) {
      if (cuts.some((c) => Math.abs(c - cut) < 12) || count < 3) continue;
      const again = runForCut(best.run, cut, metrics);
      if (again.length === 1 && again[0].length === best.run.length) {
        const both = best.run.filter((r) => splitCells(r, [...cuts, cut].sort((a, b) => a - b)).every((c) => c.length > 0));
        if (both.length >= Math.max(2, best.run.length * 0.4)) cuts.push(cut);
      }
    }
    cuts.sort((a, b) => a - b);
    tables.push(buildTable({ rows: best.run, cuts }, metrics));
    const used = new Set(best.run);
    remaining = remaining.filter((r) => !used.has(r));
  }
  return { tables, hasGutter };
}

function splitCells(row: Row, cuts: number[]): RawItem[][] {
  const cells: RawItem[][] = Array.from({ length: cuts.length + 1 }, () => []);
  for (const item of row.items) {
    let column = 0;
    while (column < cuts.length && item.x >= cuts[column] - ALIGN_TOLERANCE) column++;
    cells[column].push(item);
  }
  return cells;
}

/** Chuỗi dòng có hai cột chữ thật sự (không phải danh sách đánh số hay mục lục) */
function isColumnRun(run: Row[], cut: number): boolean {
  const split = run.map((row) => splitCells(row, [cut]));
  const lefts = split.map(([l]) => itemsText(l)).filter(Boolean);
  const rights = split.map(([, r]) => itemsText(r)).filter(Boolean);
  const both = split.filter(([l, r]) => l.length > 0 && r.length > 0).length;
  if (both < 2 || rights.length < run.length * 0.6) return false;
  // Danh sách đánh số, gạch đầu dòng, chữ cái đầu chương không phải bảng
  if (lefts.filter((t) => MARKER_REGEX.test(t) || t.length <= 2).length >= lefts.length * 0.5) return false;
  // Mục lục / chỉ mục: cột phải chỉ có số
  if (rights.filter((t) => /^[\d\s.,ivx–-]+$/i.test(t)).length >= rights.length * 0.7) return false;

  const x0 = Math.min(...run.map((r) => r.x0));
  const x1 = Math.max(...run.map((r) => r.x1));
  return cut - x0 >= 25 && x1 - cut >= 12;
}

/** Phân biệt bảng với hai dòng chảy chữ độc lập đặt cạnh nhau */
function isTableRun(run: Row[], cut: number, metrics: DocMetrics): boolean {
  const split = run.map((row) => splitCells(row, [cut]));
  const both = split.filter(([l, r]) => l.length > 0 && r.length > 0).length;

  // Trang dàn hai cột báo: hai bên đều đầy chữ và không có khoảng cách giữa các hàng
  const rowStarts = logicalRowStarts(run, [cut], metrics).length;
  const denseBoth = both >= run.length * 0.8 && rowStarts <= Math.max(1, run.length / 12);
  if (denseBoth || rowStarts < 2) return false;

  // Hàng của bảng thật mở đầu cùng lúc ở cả hai cột; hai dòng chảy chữ độc lập (cột ghi chú bên lề) thì không
  const heads = logicalRowStarts(run, [cut], metrics).map((i) => split[i]);
  const paired = heads.filter(([l, r]) => l.length > 0 && r.length > 0);
  if (paired.length < Math.max(2, heads.length * 0.6)) return false;
  const midSentence = paired.filter(([, r]) => /^\p{Ll}/u.test(itemsText(r))).length;
  return midSentence <= paired.length * 0.35;
}

/** Vị trí các dòng mở đầu một hàng mới của bảng */
function logicalRowStarts(run: Row[], cuts: number[], metrics: DocMetrics): number[] {
  const gaps = run.slice(1).map((row, i) => run[i].y - row.y);
  const line = Math.min(...gaps.filter((g) => g > metrics.leading * 0.5), metrics.leading * 1.6);
  const starts = [0];
  // Cột đầu không có dòng nào viết tiếp (mở đầu bằng chữ thường) thì mỗi dòng là một mục riêng
  const leftTexts = run.map((row) => itemsText(splitCells(row, cuts)[0]));
  const wraps = leftTexts.some((text) => /^\p{Ll}/u.test(text));
  for (let i = 1; i < run.length; i++) {
    const left = leftTexts[i].length > 0;
    if (left && (NUMERIC_REGEX.test(leftTexts[i]) || !wraps)) {
      starts.push(i);
      continue;
    }
    const previousLeft = splitCells(run[i - 1], cuts)[0].length > 0;
    if (left && (run[i - 1].y - run[i].y > line * 1.2 || !previousLeft)) starts.push(i);
  }
  return starts;
}

function buildTable({ rows, cuts }: GutterRun, metrics: DocMetrics): TableRegion {
  const starts = logicalRowStarts(rows, cuts, metrics);
  const tableRows = starts.map((start, index) => {
    const cells: RawItem[][] = Array.from({ length: cuts.length + 1 }, () => []);
    for (const row of rows.slice(start, starts[index + 1] ?? rows.length)) {
      splitCells(row, cuts).forEach((cell, c) => cells[c].push(...cell));
    }
    return cells;
  });
  const box = growBox({ x0: rows[0].x0, x1: rows[0].x1, y0: rows[0].y, y1: rows[0].y }, rows);
  return { ...box, rows: tableRows, items: rows.flatMap((r) => r.items) };
}

/** Biểu mẫu có chỗ trống để điền, hoặc nhóm nhãn nhiều cột không xác định được cột: chụp nguyên vùng */
function findLayoutRegions(
  page: RegionPage,
  items: RawItem[],
  metrics: DocMetrics,
  kind: 'form' | 'table'
): ImageRegion[] {
  const rows = groupRows(items);
  const isForm = (row: Row) => (row.text.match(/_{3,}/g) || []).length >= 2;
  const isLoose = (row: Row) => {
    if (!hasWideGap(row) || row.items.every((i) => i.bold)) return false;
    const last = row.items[row.items.length - 1].text.trim();
    return !/^[\d.\s]+$/.test(last) && !/\.{4,}|…/.test(row.text) && wordCount(row.text) <= 12;
  };

  const regions: ImageRegion[] = [];
  let i = 0;
  while (i < rows.length) {
    const test = kind === 'form' ? isForm : isLoose;
    if (!test(rows[i])) {
      i++;
      continue;
    }
    let end = i + 1;
    while (end < rows.length && test(rows[end]) && rows[end - 1].y - rows[end].y < metrics.leading * 3) end++;
    if (end - i >= (test === isForm ? 3 : 4)) {
      let first = i;
      let last = end;
      if (test === isForm) {
        // Tiêu đề cột ngay trên và dòng lẻ cuối cùng của một cột
        if (first > 0 && hasWideGap(rows[first - 1]) && rows[first - 1].y - rows[first].y < metrics.leading * 2.5) first--;
        while (last < rows.length && /^_{3,}/.test(rows[last].text) && rows[last - 1].y - rows[last].y < metrics.leading * 2.5) last++;
      }
      const picked = rows.slice(first, last);
      const pickedSet = new Set(picked);
      const box = growBox({ x0: picked[0].x0, x1: picked[0].x1, y0: picked[0].y, y1: picked[0].y }, picked);
      regions.push({
        kind,
        items: picked.flatMap((r) => r.items),
        ...padBox(box, rows.filter((r) => !pickedSet.has(r)), page)
      });
      end = last;
    }
    i = end;
  }
  return regions;
}

/** Nhận diện hình vẽ vector, biểu mẫu và bảng trên từng trang logic */
export function detectRegions(pages: RegionPage[]): PageRegions[] {
  const metrics = computeDocMetrics(pages);

  // Nét trang trí lặp lại ở cùng vị trí trên nhiều trang (khung, đường kẻ đầu trang)
  const seen = new Map<string, number>();
  for (const page of pages) {
    for (const key of new Set(page.paths.map(pathKey))) seen.set(key, (seen.get(key) || 0) + 1);
  }
  const repeated = new Set([...seen].filter(([, n]) => n >= 4).map(([key]) => key));

  const results = pages.map((page): PageRegions => {
    const { figures, hasUnhandledDrawing } = findFigures(page, metrics, repeated);
    const used = new Set(figures.flatMap((f) => f.items));
    const free = page.items.filter((i) => !used.has(i));

    const forms = findLayoutRegions(page, free, metrics, 'form');
    forms.forEach((f) => f.items.forEach((i) => used.add(i)));
    const { tables, hasGutter } = findTables(page, page.items.filter((i) => !used.has(i)), metrics);
    tables.forEach((t) => t.items.forEach((i) => used.add(i)));
    const loose = findLayoutRegions(page, page.items.filter((i) => !used.has(i)), metrics, 'table');

    return { imageRegions: [...figures, ...forms, ...loose], tables, hasUnhandledDrawing, hasGutter };
  });

  // Phần lớn khe cột trong sách không tạo thành bảng thật: đây là sách dàn nhiều cột (cột ghi chú bên lề, hai cột báo).
  // Khi đó không thể phân biệt chắc chắn bảng với bố cục trang nên giữ chữ thường.
  const gutterPages = results.filter((r) => r.hasGutter).length;
  const tablePages = results.filter((r) => r.tables.length > 0).length;
  if (gutterPages > pages.length * 0.15 && tablePages < gutterPages * 0.5) {
    for (const result of results) {
      result.skippedColumns = result.hasGutter;
      result.tables = [];
      result.imageRegions = result.imageRegions.filter((r) => r.kind !== 'table');
    }
  }
  return results;
}
