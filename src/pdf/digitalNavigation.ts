import { calculateTextSimilarity, normalizeTextForMatching } from './tocParser.js';
import type {
  PdfDigitalExtraction,
  PdfDigitalLine,
  PdfDigitalNavigation,
  PdfDigitalPage,
  PdfLinkAnnotation,
  PdfNavEntry,
  PdfTocRegion
} from './types.js';

const TOC_TITLE_REGEX = /^\s*(?:mục\s*lục|table\s+of\s+contents|contents)\s*$/iu;
const LEADER_WITH_NUMBER_REGEX = /[.…·_]{2,}\s*(?:(\d{1,4})|([ivxlcdm]{1,7}))?\s*$/iu;
const NEW_ITEM_REGEX = /^\s*(?:\d+\.|[IVXLCDM]+\.|(?:phần|chương|tiết|mục)\s+\S|lời\s+\S)/iu;
const ROMAN_NUMERAL_REGEX = /^(?:m{0,3})(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/i;
const MIN_LINKS_PER_TOC_PAGE = 3;
const MIN_ENTRIES = 3;
const MAX_TOC_LEVEL = 3;

export function parseRomanNumeral(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  if (!s || !ROMAN_NUMERAL_REGEX.test(s)) return null;
  const map: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
  let total = 0;
  for (let i = 0; i < s.length; i++) {
    const curr = map[s[i]];
    const next = map[s[i + 1]] || 0;
    total += curr < next ? -curr : curr;
  }
  return total > 0 ? total : null;
}

/**
 * Xác định cấu trúc mục lục của PDF số theo độ tin cậy giảm dần:
 * bookmark -> link trong trang mục lục -> mục lục dạng text.
 */
export function buildDigitalNavigation(extraction: PdfDigitalExtraction): PdfDigitalNavigation {
  const fromLinks = navigationFromLinks(extraction);
  const fromText = fromLinks ? null : navigationFromText(extraction.pages);
  const tocRegion = fromLinks?.tocRegion ?? fromText?.tocRegion;

  if (extraction.outline.length >= MIN_ENTRIES) {
    return {
      source: 'outline',
      tocRegion,
      entries: extraction.outline.map((node) => ({
        title: tidyTitle(node.title),
        level: Math.min(node.depth + 1, MAX_TOC_LEVEL),
        page: node.page,
        y: node.y
      }))
    };
  }
  if (fromLinks) return fromLinks;
  if (fromText) return fromText;
  return { source: 'none', entries: [] };
}

function tidyTitle(title: string): string {
  return title
    .replace(/\s+/g, ' ')
    .replace(/\s+:/g, ':')
    .replace(/:(?=\p{L})/gu, ': ')
    .trim();
}

interface StrippedReference {
  text: string;
  hadReference: boolean;
  printedPage?: number;
  numbering?: 'arabic' | 'roman';
}

/** Bỏ dải dấu chấm và số trang (Ả Rập hoặc La Mã) ở cuối dòng mục lục */
function stripPageReference(line: PdfDigitalLine): StrippedReference {
  const leaderMatch = line.text.match(LEADER_WITH_NUMBER_REGEX);
  if (leaderMatch) {
    const text = line.text.replace(LEADER_WITH_NUMBER_REGEX, '').trim();
    if (leaderMatch[1]) {
      return { text, hadReference: true, printedPage: parseInt(leaderMatch[1], 10), numbering: 'arabic' };
    }
    if (leaderMatch[2]) {
      const roman = parseRomanNumeral(leaderMatch[2]);
      if (roman !== null) {
        return { text, hadReference: true, printedPage: roman, numbering: 'roman' };
      }
    }
    return { text, hadReference: true };
  }
  const { spans } = line;
  if (spans.length >= 2) {
    const last = spans[spans.length - 1];
    const previous = spans[spans.length - 2];
    const detached = last.x - (previous.x + previous.width) >= 15;
    if (detached) {
      const lastTrim = last.text.trim();
      if (/^\d{1,4}$/.test(lastTrim)) {
        return {
          text: line.text.replace(/\s*\d{1,4}\s*$/, '').trim(),
          hadReference: true,
          printedPage: parseInt(lastTrim, 10),
          numbering: 'arabic'
        };
      }
      const roman = parseRomanNumeral(lastTrim);
      if (roman !== null && lastTrim.length <= 7) {
        return {
          text: line.text.replace(/\s*[ivxlcdm]{1,7}\s*$/i, '').trim(),
          hadReference: true,
          printedPage: roman,
          numbering: 'roman'
        };
      }
    }
  }
  return { text: line.text.trim(), hadReference: false };
}

/** Quy đổi toạ độ thụt lề của các mục thành cấp mục lục (lề trái nhất = cấp 1) */
function levelsFromIndents(indents: number[]): number[] {
  const clusters: number[] = [];
  for (const x of [...indents].sort((a, b) => a - b)) {
    if (clusters.length === 0 || x - clusters[clusters.length - 1] > 4) clusters.push(x);
  }
  return indents.map((x) => {
    let index = 0;
    while (index + 1 < clusters.length && x - clusters[index + 1] > -4) index++;
    return Math.min(index + 1, MAX_TOC_LEVEL);
  });
}

function findTocRun(links: PdfLinkAnnotation[]): number[] {
  const counts = new Map<number, number>();
  for (const link of links) counts.set(link.page, (counts.get(link.page) || 0) + 1);

  const candidates = [...counts.entries()]
    .filter(([, count]) => count >= MIN_LINKS_PER_TOC_PAGE)
    .map(([page]) => page)
    .sort((a, b) => a - b);

  let best: number[] = [];
  let run: number[] = [];
  const total = (pages: number[]) => pages.reduce((sum, p) => sum + (counts.get(p) || 0), 0);
  for (const page of candidates) {
    run = run.length > 0 && page === run[run.length - 1] + 1 ? [...run, page] : [page];
    if (total(run) > total(best)) best = run;
  }
  return best;
}

function navigationFromLinks(extraction: PdfDigitalExtraction): PdfDigitalNavigation | null {
  const tocPages = findTocRun(extraction.links);
  if (tocPages.length === 0) return null;

  const tocPageSet = new Set(tocPages);
  const links = extraction.links
    .filter((link) => tocPageSet.has(link.page))
    .sort((a, b) => a.page - b.page || b.rect[3] - a.rect[3]);

  interface Draft {
    text: string;
    x: number;
    page: number;
    y: number;
    hadReference: boolean;
    lineKey: string;
  }
  const drafts: Draft[] = [];

  for (const link of links) {
    const page = extraction.pages[link.page - 1];
    const line = page.lines.find(
      (candidate) => candidate.baseline >= link.rect[1] - 1 && candidate.baseline <= link.rect[3]
    );
    if (!line) continue;

    const { text, hadReference } = stripPageReference(line);
    const lineKey = `${link.page}:${Math.round(line.baseline)}`;
    const previous = drafts[drafts.length - 1];
    const sameTarget = previous && previous.page === link.targetPage && previous.y === link.targetY;

    // Một dòng mục lục có thể gồm nhiều link liền nhau
    if (previous && previous.lineKey === lineKey) continue;

    // Tiêu đề dài xuống dòng tạo thêm link cùng đích đến
    if (sameTarget && !previous.hadReference && !NEW_ITEM_REGEX.test(text)) {
      previous.text = `${previous.text} ${text}`;
      previous.hadReference = hadReference;
      previous.lineKey = lineKey;
      continue;
    }
    if (!text) continue;

    drafts.push({ text, x: line.x, page: link.targetPage, y: link.targetY, hadReference, lineKey });
  }

  if (drafts.length < MIN_ENTRIES) return null;

  const levels = levelsFromIndents(drafts.map((d) => d.x));
  const entries: PdfNavEntry[] = drafts.map((d, index) => ({
    title: tidyTitle(d.text),
    level: levels[index],
    page: d.page,
    y: d.y
  }));

  return { source: 'links', entries, tocRegion: tocRegionFromLinks(extraction.pages, links, tocPages) };
}

function tocRegionFromLinks(
  pages: PdfDigitalPage[],
  links: PdfLinkAnnotation[],
  tocPages: number[]
): PdfTocRegion {
  const firstPage = tocPages[0];
  const lastPage = tocPages[tocPages.length - 1];
  const firstLinkTop = Math.max(...links.filter((l) => l.page === firstPage).map((l) => l.rect[3]));
  const lastLinkBottom = Math.min(...links.filter((l) => l.page === lastPage).map((l) => l.rect[1]));

  const titleLine = pages[firstPage - 1].lines.find((line) => TOC_TITLE_REGEX.test(line.text));
  return {
    startPage: firstPage,
    startY: titleLine ? titleLine.baseline : firstLinkTop,
    endPage: lastPage,
    endY: lastLinkBottom
  };
}

/** Mục lục chỉ có chữ: mỗi mục kết thúc bằng dải chấm hoặc số trang tách xa tiêu đề */
function navigationFromText(pages: PdfDigitalPage[]): PdfDigitalNavigation | null {
  const titlePageIndex = pages.findIndex((page) =>
    page.lines.slice(0, 5).some((line) => TOC_TITLE_REGEX.test(line.text))
  );
  if (titlePageIndex === -1) return null;

  interface Draft {
    title: string;
    x: number;
    printedPage: number;
    numbering: 'arabic' | 'roman';
  }
  const drafts: Draft[] = [];
  let endPage = titlePageIndex;
  let endY = 0;

  for (let index = titlePageIndex; index < pages.length; index++) {
    const lines = pages[index].lines.filter((line) => !TOC_TITLE_REGEX.test(line.text));
    const parsed = lines.map(stripPageReference);
    const referenceCount = parsed.filter((item) => item.hadReference).length;
    if (referenceCount < 3) break;

    let pending = '';
    let pendingX: number | null = null;
    lines.forEach((line, lineIndex) => {
      const { text, hadReference, printedPage, numbering } = parsed[lineIndex];
      if (!hadReference) {
        if (/^\d{1,4}$/.test(text) || parseRomanNumeral(text) !== null) return;
        pending = pending ? `${pending} ${text}` : text;
        pendingX ??= line.x;
        return;
      }
      if (printedPage !== undefined && Number.isFinite(printedPage) && numbering) {
        drafts.push({
          title: tidyTitle(pending ? `${pending} ${text}` : text),
          x: pendingX ?? line.x,
          printedPage,
          numbering
        });
      }
      pending = '';
      pendingX = null;
      endPage = index;
      endY = line.baseline;
    });
  }

  if (drafts.length < MIN_ENTRIES) return null;

  const arabicDrafts = drafts.filter((d) => d.numbering === 'arabic');
  const romanDrafts = drafts.filter((d) => d.numbering === 'roman');

  const arabicResult = arabicDrafts.length > 0 ? bestPageOffset(pages, arabicDrafts) : { offset: 0, score: 0 };
  const romanResult = romanDrafts.length > 0 ? bestPageOffset(pages, romanDrafts) : { offset: 0, score: 0 };

  // Nếu không khớp được tiêu đề nào với offset đã tìm, tránh tạo mục lục lệch trang
  if (arabicDrafts.length > 0 && arabicResult.score === 0 && romanResult.score === 0) {
    return null;
  }

  const levels = levelsFromIndents(drafts.map((d) => d.x));
  const titleLine = pages[titlePageIndex].lines.find((line) => TOC_TITLE_REGEX.test(line.text))!;

  return {
    source: 'text',
    entries: drafts.map((d, index) => {
      const offset = d.numbering === 'roman' ? romanResult.offset : arabicResult.offset;
      return {
        title: d.title,
        level: levels[index],
        page: Math.min(pages.length, Math.max(1, d.printedPage + offset)),
        y: Number.POSITIVE_INFINITY
      };
    }),
    tocRegion: {
      startPage: titlePageIndex + 1,
      startY: titleLine.baseline,
      endPage: endPage + 1,
      endY
    }
  };
}

/** Kiểm tra tiêu đề mục lục có xuất hiện trên trang (hỗ trợ ghép 2 dòng và bỏ số thứ tự đầu dòng) */
function pageMatchesTitle(page: PdfDigitalPage, normalizedTitle: string): boolean {
  const titleHasLeadingNum = /^\d+\s+/.test(normalizedTitle);
  for (let i = 0; i < page.lines.length; i++) {
    const raw = normalizeTextForMatching(page.lines[i].text);
    if (!raw) continue;
    if (calculateTextSimilarity(raw, normalizedTitle) >= 0.8) return true;
    if (!titleHasLeadingNum && /^\d+\s+/.test(raw)) {
      const stripped = raw.replace(/^\d+\s+/, '');
      if (calculateTextSimilarity(stripped, normalizedTitle) >= 0.8) return true;
    }
    if (i + 1 < page.lines.length) {
      const combined = `${raw} ${normalizeTextForMatching(page.lines[i + 1].text)}`.trim();
      if (calculateTextSimilarity(combined, normalizedTitle) >= 0.8) return true;
    }
  }
  return false;
}

/** Tìm độ lệch giữa số trang in và số trang PDF sao cho nhiều tiêu đề khớp nhất */
function bestPageOffset(
  pages: PdfDigitalPage[],
  drafts: { title: string; printedPage: number }[]
): { offset: number; score: number } {
  const minPrinted = Math.min(...drafts.map((d) => d.printedPage));
  const maxPrinted = Math.max(...drafts.map((d) => d.printedPage));
  const minOffset = Math.max(-20, 1 - minPrinted);
  const maxOffset = Math.min(pages.length - 1, Math.max(40, pages.length - minPrinted));

  // Lấy tối đa 40 mẫu trải đều để tìm offset nhanh ngay cả khi sách có hàng trăm mục
  const maxSamples = 40;
  const step = drafts.length > maxSamples ? drafts.length / maxSamples : 1;
  const samples: { title: string; printedPage: number }[] = [];
  for (let i = 0; i < drafts.length; i += step) {
    const d = drafts[Math.floor(i)];
    samples.push({ title: normalizeTextForMatching(d.title), printedPage: d.printedPage });
  }

  let bestOffset = 0;
  let bestScore = 0;
  for (let offset = minOffset; offset <= maxOffset; offset++) {
    // Bỏ qua offset nếu phần lớn các trang sẽ văng ra ngoài phạm vi tài liệu
    if (minPrinted + offset > pages.length || maxPrinted + offset < 1) continue;
    let score = 0;
    for (const draft of samples) {
      const page = pages[draft.printedPage + offset - 1];
      if (!page) continue;
      if (pageMatchesTitle(page, draft.title)) score++;
    }
    if (score > bestScore) {
      bestScore = score;
      bestOffset = offset;
    }
  }
  return { offset: bestOffset, score: bestScore };
}
