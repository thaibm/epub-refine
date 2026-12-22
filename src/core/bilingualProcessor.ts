import * as cheerio from 'cheerio';
import type { BilingualNoteLang } from '../types/index.js';

export interface TranslatableParagraph {
  idx: number;
  text: string;
  originalHtml: string;
  tagName: string;
}

export interface AuthorFootnoteSource {
  num: string;
  text: string;
}

export interface BilingualFootnoteEntry {
  id: number;
  chapterFile: string;
  noteText?: string;
  /** @deprecated Tương thích ngược với checkpoint cũ */
  enText?: string;
}

export interface ApplyBilingualResult {
  updatedHtml: string;
  footnotes: BilingualFootnoteEntry[];
  nextIndex: number;
}

export const BILINGUAL_CSS = `
/* ========================================================
   Quy chuẩn Hiển thị Chú thích Pop-up Modal EPUB
   ======================================================== */
a[epub\:type="noteref"],
a[id^="fnref_"],
a[id^="chuthich_"] {
  text-decoration: none !important;
  color: #1a73e8 !important;
  margin-left: 0.2em;
  font-weight: bold;
  cursor: pointer;
}

a[epub\:type="noteref"] sup,
a[id^="fnref_"] sup,
a[id^="chuthich_"] sup {
  font-size: 0.75em;
  line-height: 0;
  vertical-align: baseline;
  position: relative;
  top: -0.4em;
}

aside[epub\:type="footnote"],
p[id^="chuthich_"] {
  margin: 0.8em 0;
  line-height: 1.5;
}

aside[epub\:type="footnote"] a[role="doc-backlink"],
p[id^="chuthich_"] a[id^="p_"] {
  text-decoration: none !important;
  color: #1a73e8 !important;
  font-weight: bold;
  margin-right: 0.3em;
}
`;

export class BilingualProcessor {
  /**
   * Nhận diện trang Mục lục nằm trong nội dung sách (In-book TOC như part0003.html)
   * để tránh chèn dấu chú thích [*] và giữ nguyên cấu trúc liên kết mục lục.
   */
  static isInlineTocPage(htmlContent: string): boolean {
    const $ = cheerio.load(htmlContent, {
      xml: { decodeEntities: false }
    });

    const tocClassCount = $('body p[class*="toc"], body li[class*="toc"], body div[class*="toc"]').length;
    if (tocClassCount >= 5) return true;

    let totalItems = 0;
    let linkItems = 0;
    $('body p, body li').each((_, el) => {
      const $el = $(el);
      const text = $el.text().replace(/\s+/g, ' ').trim();
      if (!text || text.length < 2) return;
      totalItems++;
      const internalLink = $el.find('a[href]').filter((__, aEl) => {
        const href = $(aEl).attr('href') || '';
        const id = $(aEl).attr('id') || '';
        return (
          href.length > 0 &&
          !href.startsWith('http') &&
          !href.startsWith('mailto:') &&
          !href.startsWith('chuthich.html') &&
          !id.startsWith('fnref_') &&
          !id.startsWith('chuthich_') &&
          $(aEl).attr('epub:type') !== 'noteref'
        );
      });
      if (internalLink.length > 0) {
        linkItems++;
      }
    });

    return totalItems >= 5 && linkItems / totalItems >= 0.6;
  }

  /**
   * Trích xuất danh sách các đoạn văn, tiêu đề H1 và chú thích tác giả cần dịch trong file XHTML
   */
  static extractParagraphs(htmlContent: string): {
    paragraphs: TranslatableParagraph[];
    h1Title?: string;
    authorNotes: AuthorFootnoteSource[];
  } {
    const $ = cheerio.load(htmlContent, {
      xml: { decodeEntities: false }
    });

    const paragraphs: TranslatableParagraph[] = [];
    let idx = 0;

    // Lấy tiêu đề h1 nếu có
    const h1El = $('h1').first();
    const h1Title = h1El.length > 0 ? h1El.text().trim() : undefined;

    // Tìm các thẻ văn bản trong body
    $('body p, body blockquote, body li').each((_, el) => {
      const $el = $(el);

      // Bỏ qua các thẻ nằm trong chú thích cũ hoặc section footnote
      if (
        $el.closest(
          'aside[epub\\:type="footnote"], section[epub\\:type="footnotes"], .en-bilingual-notes, .chapter-footnotes-section, aside.chapter-footnote'
        ).length > 0
      ) {
        return;
      }

      // Bỏ qua đoạn rác hoặc đoạn chỉ chứa ảnh
      const text = $el.text().replace(/\s+/g, ' ').trim();
      if (!text || text.length < 2) return;

      // Bỏ qua các dòng chỉ chứa số trang hoặc header/footer rác
      if (/^\s*(page\s+\d+|\d+)\s*$/i.test(text)) return;

      paragraphs.push({
        idx: idx++,
        text,
        originalHtml: $el.html() || text,
        tagName: el.tagName ? el.tagName.toLowerCase() : 'p'
      });
    });

    // Trích xuất chú thích tác giả gốc (nếu có) để AI dịch đồng bộ
    const authorNotes: AuthorFootnoteSource[] = [];
    const seenAuthorNums = new Set<string>();
    $('aside[epub\\:type="footnote"], p.footnote, div.footnote, li.footnote').each((_, el) => {
      const $el = $(el);
      const id = $el.attr('id') || '';
      if (id.startsWith('chuthich_')) return;
      const match = id.match(/(\d+)/);
      if (!match) return;
      const num = match[1];
      if (seenAuthorNums.has(num)) return;

      const clone = $el.clone();
      clone.find('a[role="doc-backlink"], a[href*="#ref"], a.footnote-backlink').remove();
      const noteText = clone.text().replace(/\s+/g, ' ').trim();
      if (noteText.length >= 2) {
        seenAuthorNums.add(num);
        authorNotes.push({ num, text: noteText });
      }
    });

    return { paragraphs, h1Title, authorNotes };
  }

  /**
   * Áp dụng nội dung song ngữ vào DOM, đồng thời chèn thẻ marker chú thích modal Pop-up.
   * - noteLang = 'original' (mặc định): thân đoạn là bản dịch tiếng Việt, chú thích [*] là bản gốc.
   * - noteLang = 'translated': giữ nguyên bản gốc (bảo toàn 100% HTML), chú thích [*] là bản dịch tiếng Việt.
   */
  static applyBilingualContent(
    htmlContent: string,
    chapterFileName: string,
    translations: { idx: number; text: string }[],
    originalParagraphs: TranslatableParagraph[],
    startIndex = 1,
    h1Vi?: string,
    authorFootnotes?: { num: string; textVi: string }[],
    noteLang: BilingualNoteLang = 'original'
  ): ApplyBilingualResult {
    const $ = cheerio.load(htmlContent, {
      xml: { decodeEntities: false }
    });

    // 1. Đảm bảo thuộc tính xmlns:epub trên <html>
    const $html = $('html');
    if (!$html.attr('xmlns:epub')) {
      $html.attr('xmlns:epub', 'http://www.idpf.org/2007/ops');
    }

    const noteItems: BilingualFootnoteEntry[] = [];
    let currentNoteId = startIndex;
    const isInlineToc = BilingualProcessor.isInlineTocPage(htmlContent);

    // 2. Xử lý tiêu đề H1 theo chế độ noteLang
    if (h1Vi && h1Vi.trim()) {
      const h1El = $('h1').first();
      if (h1El.length > 0) {
        if (noteLang === 'translated') {
          // Giữ nguyên H1 gốc, gắn thêm chú thích [*] chứa bản dịch tiếng Việt
          if (!isInlineToc) {
            const noteId = currentNoteId++;
            const markerHtml = `<a id="fnref_${noteId}" epub:type="noteref" role="doc-noteref" href="chuthich.html#chuthich_${noteId}"><sup>[*]</sup></a>`;
            h1El.append(markerHtml);
            noteItems.push({
              id: noteId,
              chapterFile: chapterFileName,
              noteText: h1Vi.trim()
            });
          }
        } else {
          const originalH1 = h1El.text().trim();
          h1El.attr('data-original-title', originalH1);
          h1El.text(h1Vi.trim());
        }
      }
    }

    // 3. Xây dựng bản đồ dịch thuật theo idx
    const transMap = new Map<number, string>();
    for (const t of translations) {
      transMap.set(t.idx, t.text.trim());
    }

    // 4. Lấy lại danh sách phần tử DOM tương ứng với paragraphs
    let currentIdx = 0;
    $('body p, body blockquote, body li').each((_, el) => {
      const $el = $(el);

      if (
        $el.closest(
          'aside[epub\\:type="footnote"], section[epub\\:type="footnotes"], .en-bilingual-notes, .chapter-footnotes-section, aside.chapter-footnote'
        ).length > 0
      ) {
        return;
      }

      const text = $el.text().replace(/\s+/g, ' ').trim();
      if (!text || text.length < 2) return;
      if (/^\s*(page\s+\d+|\d+)\s*$/i.test(text)) return;

      const pIdx = currentIdx++;
      const translatedText = transMap.get(pIdx);
      const originalInfo = originalParagraphs.find((p) => p.idx === pIdx);

      if (translatedText && originalInfo) {
        if (noteLang === 'translated') {
          // Chế độ bản gốc là chính: trang mục lục giữ nguyên gốc không chèn [*]
          if (isInlineToc) return;

          const noteId = currentNoteId++;
          if (!$el.attr('id')) {
            $el.attr('id', `p_${noteId}`);
          }

          // Giữ nguyên 100% HTML gốc của đoạn, chỉ nối marker chú thích [*] ở cuối
          const markerHtml = `<a id="fnref_${noteId}" epub:type="noteref" role="doc-noteref" href="chuthich.html#chuthich_${noteId}"><sup>[*]</sup></a>`;
          $el.append(markerHtml);

          noteItems.push({
            id: noteId,
            chapterFile: chapterFileName,
            noteText: translatedText
          });
          return;
        }

        // Chế độ mặc định (noteLang === 'original'): bản dịch là nội dung chính, bản gốc là chú thích [*]
        // Bảo tồn các thẻ neo ẩn có ID (như <a id="page_5"/>, <span id="page_267"/>)
        // để không làm gãy liên kết từ mục lục (toc.ncx / nav.xhtml / in-book TOC)
        const preservedAnchors: string[] = [];
        $el.find('a[id]:not([href]), span[id]').each((__, anchorEl) => {
          const $anchor = $(anchorEl);
          const anchorId = $anchor.attr('id');
          if (!anchorId || anchorId.startsWith('fnref_') || anchorId.startsWith('chuthich_')) return;
          if ($anchor.text().trim() === '') {
            const tag = ((anchorEl as any).tagName || 'a').toLowerCase();
            preservedAnchors.push(`<${tag} id="${anchorId}"/>`);
          }
        });
        const anchorPrefix = preservedAnchors.join('');

        // Bảo tồn thẻ link gốc nếu có (ví dụ trong trang mục lục in-book TOC)
        const originalLink = $el.find('a[href]').first();
        const origHref =
          originalLink.length > 0 &&
          !originalLink.attr('id')?.startsWith('chuthich_') &&
          !originalLink.attr('id')?.startsWith('fnref_') &&
          !originalLink.hasClass('noteref')
            ? originalLink.attr('href')
            : undefined;
        const origLinkClass = origHref ? originalLink.attr('class') : undefined;
        const classAttr = origLinkClass ? ` class="${origLinkClass}"` : '';

        if (isInlineToc) {
          // Trang mục lục trong sách: chỉ dịch text hiển thị, giữ nguyên link/class và KHÔNG chèn [*] pop-up
          if (origHref) {
            $el.html(`${anchorPrefix}<a href="${origHref}"${classAttr}>${translatedText}</a>`);
          } else {
            $el.html(`${anchorPrefix}${translatedText}`);
          }
          return;
        }

        const noteId = currentNoteId++;

        // Gán id cho đoạn văn: p_1, p_2,... (chỉ gán nếu chưa có id gốc quan trọng như page_...)
        if (!$el.attr('id')) {
          $el.attr('id', `p_${noteId}`);
        }

        if (origHref) {
          $el.html(`${anchorPrefix}<a href="${origHref}"${classAttr}>${translatedText}</a> `);
        } else {
          $el.html(`${anchorPrefix}${translatedText}`);
        }

        // Nối marker chú thích chuẩn EPUB 3 Pop-up cho Kindle & Apple Books:
        // - epub:type="noteref" + role="doc-noteref" để Kindle KFX / Apple Books nhận diện pop-up
        // - id="fnref_N" duy nhất trên thẻ <a> để backlink trỏ trực tiếp về đúng thẻ gọi (bi-directional link)
        const markerHtml = `<a id="fnref_${noteId}" epub:type="noteref" role="doc-noteref" href="chuthich.html#chuthich_${noteId}"><sup>[*]</sup></a>`;
        $el.append(markerHtml);

        noteItems.push({
          id: noteId,
          chapterFile: chapterFileName,
          noteText: originalInfo.text
        });
      }
    });

    // 5. Cập nhật chú thích tác giả (nếu có bản dịch chú thích tác giả)
    if (authorFootnotes && authorFootnotes.length > 0) {
      const authorMap = new Map<string, string>();
      for (const fn of authorFootnotes) {
        authorMap.set(fn.num, fn.textVi);
      }

      $('aside[epub\\:type="footnote"], p.footnote, div.footnote, li.footnote').each((_, el) => {
        const $el = $(el);
        const id = $el.attr('id') || '';
        if (id.startsWith('chuthich_')) return;
        const match = id.match(/(\d+)/);
        if (match) {
          const num = match[1];
          const textVi = authorMap.get(num);
          if (textVi) {
            if (noteLang === 'translated') {
              // Giữ nguyên chú thích tác giả gốc, gắn thêm marker [*] chứa bản dịch tiếng Việt
              const noteId = currentNoteId++;
              const markerHtml = `<a id="fnref_${noteId}" epub:type="noteref" role="doc-noteref" href="chuthich.html#chuthich_${noteId}"><sup>[*]</sup></a>`;
              const backlink = $el.find('a[role="doc-backlink"], a[href*="#ref"], a.footnote-backlink').first();
              if (backlink.length > 0) {
                backlink.before(`${markerHtml} `);
              } else {
                const lastP = $el.children('p').last();
                if (lastP.length > 0) {
                  lastP.append(markerHtml);
                } else {
                  $el.append(markerHtml);
                }
              }
              noteItems.push({
                id: noteId,
                chapterFile: chapterFileName,
                noteText: textVi.trim()
              });
            } else {
              const backlink = $el.find('a[role="doc-backlink"], a[href*="#ref"], a.footnote-backlink').clone();
              $el.text(`${num}. ${textVi} `);
              if (backlink.length > 0) {
                $el.append(backlink);
              }
            }
          }
        }
      });
    }

    // 6. Xoá section footnotes cũ nếu đã tồn tại để tránh trùng lặp hoặc hiển thị ở cuối chương
    $('.en-bilingual-notes, .chapter-footnotes-section').remove();

    return {
      updatedHtml: $.xml(),
      footnotes: noteItems,
      nextIndex: currentNoteId
    };
  }

  /**
   * Tạo nội dung file chuthich.html chuyên biệt chuẩn EPUB 3 Pop-up cho Kindle và Apple Books
   */
  static generateChuthichHtml(
    footnotes: BilingualFootnoteEntry[],
    relativeCssPath = '../stylesheet.css',
    noteLang: BilingualNoteLang = 'original'
  ): string {
    const htmlLang = noteLang === 'translated' ? 'vi' : 'en';
    let html = `<?xml version="1.0" encoding="utf-8"?>\n`;
    html += `<!DOCTYPE html>\n`;
    html += `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${htmlLang}" lang="${htmlLang}">\n`;
    html += `  <head>\n`;
    html += `    <title>Chú thích</title>\n`;
    html += `    <meta charset="utf-8"/>\n`;
    html += `    <link href="${relativeCssPath}" rel="stylesheet" type="text/css"/>\n`;
    html += `  </head>\n`;
    html += `  <body epub:type="backmatter">\n`;
    html += `    <section epub:type="endnotes" role="doc-endnotes">\n`;

    for (const fn of footnotes) {
      const rawNote = fn.noteText ?? fn.enText ?? '';
      let escapedNote = rawNote
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

      while (escapedNote.includes('&amp;amp;')) {
        escapedNote = escapedNote.replace(/&amp;amp;/g, '&amp;');
      }

      html += `      <aside id="chuthich_${fn.id}" epub:type="footnote" role="doc-footnote"><p><a href="${fn.chapterFile}#fnref_${fn.id}" role="doc-backlink"><sup>[*]</sup></a> ${escapedNote}</p></aside>\n`;
    }

    html += `    </section>\n`;
    html += `  </body>\n`;
    html += `</html>\n`;
    return html;
  }
}
