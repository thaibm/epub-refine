import fs from 'node:fs';
import path from 'node:path';
import { Command } from 'commander';
import { loadEpubFromDir, unpackEpubToDir, packEpubFromDir, getSourceEpubMeta } from '../core/epubArchive.js';
import { selectOrResolveEpub } from '../core/fileSelector.js';
import { OpfManager } from '../core/opfManager.js';
import { GeminiClient } from '../ai/geminiClient.js';
import {
  BilingualProcessor,
  BILINGUAL_CSS,
  type BilingualFootnoteEntry
} from '../core/bilingualProcessor.js';
import { BookContextExtractor } from '../core/bookContextExtractor.js';
import { GlossaryManager } from '../core/glossaryManager.js';
import { buildBilingualBatchPrompt } from '../ai/bilingualPrompts.js';
import { ensureBilingualStyles } from '../core/styleManager.js';
import { TocBuilder } from '../core/tocBuilder.js';
import { TranslationValidator } from '../core/translationValidator.js';
import type {
  BilingualChapterResult,
  BilingualNoteLang,
  BilingualTranslationCache
} from '../types/index.js';
import dotenv from 'dotenv';

dotenv.config();

const program = new Command();

program
  .name('bilingual')
  .description('Tạo EPUB song ngữ Anh - Việt (EPUB 3 Pop-up Footnote)')
  .option('-i, --input <query>', 'Số thứ tự [1-N], tên file hoặc từ khoá file EPUB trong input/')
  .option('-d, --dir <path>', 'Thư mục workspace làm việc giải nén', './workspace')
  .option('-b, --batch-size <number>', 'Số đoạn văn mỗi lần gửi Gemini API (khuyến nghị 35-50)', '40')
  .option('-m, --model <name>', 'Tên model AI sử dụng (ghi đè AGY_MODEL / GEMINI_MODEL)')
  .option('--provider <name>', 'AI provider sử dụng: agy | gemini (mặc định theo AI_PROVIDER)')
  .option(
    '--note-lang <mode>',
    'Nội dung trong chú thích [*]: original (mặc định: bản dịch chính, gốc là chú thích) | translated (bản gốc chính, dịch là chú thích)'
  )
  .option('--fresh', 'Dịch lại từ đầu (xoá cache/checkpoint tiến độ)', false)
  .option('--pack', 'Tự động đóng gói ra file EPUB sau khi dịch xong', false)
  .option('--no-pack', 'Không đóng gói ra file EPUB sau khi dịch', false);

program.parse(process.argv);
const options = program.opts();

interface CheckpointData {
  noteLang?: BilingualNoteLang;
  completedFiles: string[];
  totalParagraphsTranslated: number;
  lastUpdated: string;
  nextNoteIndex?: number;
  footnotes?: BilingualFootnoteEntry[];
}

function resolveNoteLang(cliValue?: string): BilingualNoteLang {
  const raw = (cliValue || process.env.BILINGUAL_NOTE_LANG || 'original').trim().toLowerCase();
  if (raw === 'original' || raw === 'translated') {
    return raw;
  }
  throw new Error(
    `Giá trị --note-lang / BILINGUAL_NOTE_LANG không hợp lệ: "${raw}". Chỉ chấp nhận "original" hoặc "translated".`
  );
}

function loadTranslationCache(cachePath: string): BilingualTranslationCache {
  if (fs.existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as BilingualTranslationCache;
      if (parsed && typeof parsed.chapters === 'object') {
        return parsed;
      }
    } catch {
      // bỏ qua lỗi đọc cache
    }
  }
  return { version: 1, chapters: {} };
}

async function main() {
  const noteLang = resolveNoteLang(options.noteLang);
  const batchSize = Math.max(5, parseInt(options.batchSize, 10) || 15);
  let workspaceDir = path.resolve(options.dir);

  const isAlreadyUnpacked =
    fs.existsSync(path.join(workspaceDir, 'mimetype')) &&
    fs.existsSync(path.join(workspaceDir, 'META-INF'));

  let existingMeta = isAlreadyUnpacked ? getSourceEpubMeta(workspaceDir) : undefined;

  // 1. Lựa chọn file sách và unpack
  if (options.input) {
    const selected = await selectOrResolveEpub(options.input, { actionName: 'dịch song ngữ' });
    const sameBook = isAlreadyUnpacked && existingMeta?.fileName === selected.fileName;

    if (!isAlreadyUnpacked || options.fresh || !sameBook) {
      console.log(`📦 Đang giải nén EPUB "${selected.fileName}" vào "${workspaceDir}"...`);
      await unpackEpubToDir(selected.fullPath, workspaceDir, true);
      existingMeta = getSourceEpubMeta(workspaceDir);
    }
  } else if (!isAlreadyUnpacked || options.fresh) {
    const selected = await selectOrResolveEpub(undefined, { actionName: 'dịch song ngữ' });
    console.log(`📦 Đang giải nén EPUB "${selected.fileName}" vào "${workspaceDir}"...`);
    await unpackEpubToDir(selected.fullPath, workspaceDir, true);
    existingMeta = getSourceEpubMeta(workspaceDir);
  }

  // 1.5. Kiểm tra chuyển đổi chế độ (--note-lang) trên workspace đã dịch bằng cache bản dịch
  const checkpointPath = path.join(workspaceDir, '.bilingual_checkpoint.json');
  const translationCachePath = path.join(workspaceDir, '.bilingual_translations.json');

  if (!options.fresh && fs.existsSync(checkpointPath)) {
    try {
      const existingCheckpoint = JSON.parse(fs.readFileSync(checkpointPath, 'utf-8')) as CheckpointData;
      const previousNoteLang: BilingualNoteLang = existingCheckpoint.noteLang || 'original';

      if (existingCheckpoint.completedFiles?.length > 0 && previousNoteLang !== noteLang) {
        const existingCache = loadTranslationCache(translationCachePath);
        const cachedCount = Object.keys(existingCache.chapters).length;

        if (cachedCount > 0 && existingMeta?.sourcePath && fs.existsSync(existingMeta.sourcePath)) {
          console.log(
            `\n🔄 Phát hiện đổi chế độ chú thích (${previousNoteLang} → ${noteLang}). Đang khôi phục bản gốc sạch & tái sử dụng cache (${cachedCount} chương, không tốn token AI)...`
          );

          // Sao lưu tạm các file cache/context/glossary trước khi giải nén lại bản gốc sạch
          const preservedFiles: Array<{ name: string; content: string }> = [];
          for (const fileName of ['.bilingual_translations.json', 'book_context.json', 'glossary.json']) {
            const fullPath = path.join(workspaceDir, fileName);
            if (fs.existsSync(fullPath)) {
              preservedFiles.push({ name: fileName, content: fs.readFileSync(fullPath, 'utf-8') });
            }
          }

          await unpackEpubToDir(existingMeta.sourcePath, workspaceDir, true);
          existingMeta = getSourceEpubMeta(workspaceDir);

          for (const file of preservedFiles) {
            fs.writeFileSync(path.join(workspaceDir, file.name), file.content, 'utf-8');
          }
        } else {
          throw new Error(
            `Workspace hiện tại đã dịch theo chế độ "${previousNoteLang}" nhưng chưa có cache bản dịch (.bilingual_translations.json) hoặc không tìm thấy file EPUB nguồn để chuyển sang "${noteLang}". Vui lòng chạy lại kèm cờ --fresh.`
          );
        }
      }
    } catch (err: any) {
      if (err?.message?.includes('Workspace hiện tại đã dịch theo chế độ')) {
        throw err;
      }
      // bỏ qua lỗi đọc checkpoint hỏng
    }
  }

  // 2. Khởi tạo AI Client (Antigravity CLI hoặc Gemini API)
  const geminiClient = new GeminiClient({
    model: options.model,
    provider: options.provider
  });

  const modeDescription =
    noteLang === 'translated'
      ? 'Bản gốc là nội dung chính | Bản dịch tiếng Việt là chú thích [*]'
      : 'Bản dịch tiếng Việt là nội dung chính | Bản gốc là chú thích [*]';

  console.log(`\n======================================================`);
  console.log(`🌐 TẠO SÁCH SONG NGỮ ANH - VIỆT (EPUB 3 POP-UP FOOTNOTE)`);
  console.log(`📁 Thư mục: ${workspaceDir}`);
  console.log(`🎛️ Chế độ (--note-lang=${noteLang}): ${modeDescription}`);
  console.log(`⚡ Batch size: ${batchSize} đoạn/lần | Provider: ${geminiClient.getProvider()} | Model: ${geminiClient.getModelName()}`);
  console.log(`======================================================\n`);

  const unpacked = loadEpubFromDir(workspaceDir);
  const opfPath = OpfManager.findOpfPath(unpacked);
  const opfManager = new OpfManager(unpacked, opfPath);
  const pkg = opfManager.getPackageInfo();

  console.log(`📖 Tựa sách gốc: "${pkg.metadata.title}"`);
  console.log(`👤 Tác giả: "${pkg.metadata.creator || 'Chưa rõ'}"`);

  // 3. Khởi tạo BookContextExtractor và GlossaryManager
  const contextExtractor = new BookContextExtractor(workspaceDir);
  const bookContext = await contextExtractor.extractOrLoad(unpacked, geminiClient);

  const glossaryManager = new GlossaryManager(workspaceDir);
  console.log(`📚 Từ điển thuật ngữ: ${Object.keys(glossaryManager.getTerms()).length} từ | Bỏ qua: ${glossaryManager.getDoNotTranslate().length} từ`);

  // 4. Quản lý Checkpoint & Cache bản dịch
  const translationCache = loadTranslationCache(translationCachePath);
  const cachedChaptersCount = Object.keys(translationCache.chapters).length;
  if (cachedChaptersCount > 0) {
    console.log(`💾 Đã tải cache bản dịch: ${cachedChaptersCount} chương sẵn sàng tái sử dụng.`);
  }

  let checkpoint: CheckpointData = {
    noteLang,
    completedFiles: [],
    totalParagraphsTranslated: 0,
    lastUpdated: new Date().toISOString()
  };

  if (!options.fresh && fs.existsSync(checkpointPath)) {
    try {
      checkpoint = JSON.parse(fs.readFileSync(checkpointPath, 'utf-8'));
      checkpoint.noteLang = checkpoint.noteLang || noteLang;
      console.log(`🔄 Khôi phục tiến độ từ checkpoint: Đã hoàn thành ${checkpoint.completedFiles.length} file.`);
    } catch {
      // bỏ qua lỗi đọc checkpoint
    }
  }

  // 5. Lấy danh sách các file chương trong spine
  const spineFiles = opfManager.getSpineChapterFiles();
  const translatableChapters = spineFiles.filter((ch) => {
    const lower = ch.relativeHref.toLowerCase();
    // Bỏ qua trang bìa, titlepage thuần tuý
    if (lower.includes('cover') || lower.includes('titlepage')) return false;
    return true;
  });

  console.log(`📑 Tổng số file nội dung cần kiểm tra dịch: ${translatableChapters.length}`);

  let totalParagraphsInSession = 0;
  let slidingContext: string[] = [];
  let globalNoteIndex = checkpoint.nextNoteIndex || 1;
  const allBilingualFootnotes: BilingualFootnoteEntry[] = Array.isArray(checkpoint.footnotes)
    ? [...checkpoint.footnotes]
    : [];

  // 6. Lặp qua từng chương để dịch
  for (let cIdx = 0; cIdx < translatableChapters.length; cIdx++) {
    const ch = translatableChapters[cIdx];
    const fileName = ch.relativeHref.split('/').pop() || ch.relativeHref;
    const progressTag = `[${cIdx + 1}/${translatableChapters.length}]`;

    if (checkpoint.completedFiles.includes(ch.zipPath)) {
      console.log(`${progressTag} ⏩ Bỏ qua ${fileName} (đã dịch xong trong checkpoint trước)`);
      continue;
    }

    const htmlContent = unpacked.getFileString(ch.zipPath);
    const { paragraphs, h1Title, authorNotes } = BilingualProcessor.extractParagraphs(htmlContent);

    if (paragraphs.length === 0) {
      console.log(`${progressTag} ⚪ ${fileName}: Không có văn bản cần dịch.`);
      checkpoint.completedFiles.push(ch.zipPath);
      continue;
    }

    const translatedParagraphs: { idx: number; text: string }[] = [];
    const authorFootnotes: { num: string; textVi: string }[] = [];
    let chapterH1Vi: string | undefined;

    const cachedChapter = translationCache.chapters[ch.zipPath];
    if (cachedChapter && Array.isArray(cachedChapter.translatedParagraphs) && cachedChapter.translatedParagraphs.length > 0) {
      console.log(
        `\n${progressTag} ⚡ Tái sử dụng cache bản dịch cho "${fileName}" (${cachedChapter.translatedParagraphs.length} đoạn, 0 AI calls)...`
      );
      chapterH1Vi = cachedChapter.h1Vi;
      translatedParagraphs.push(...cachedChapter.translatedParagraphs);
      if (Array.isArray(cachedChapter.authorFootnotes)) {
        authorFootnotes.push(...cachedChapter.authorFootnotes);
      }
      slidingContext = paragraphs.slice(-2).map((p) => p.text);
    } else {
      console.log(`\n${progressTag} 🚀 Đang dịch chương: "${fileName}" (Gồm ${paragraphs.length} đoạn văn)...`);

      // Chia batch thông minh: nếu chương <= 50 đoạn văn thì gom dịch trong 1 request duy nhất!
      const totalBatches = paragraphs.length <= 50 ? 1 : Math.ceil(paragraphs.length / batchSize);
      const effectiveBatchSize = Math.ceil(paragraphs.length / totalBatches);

      for (let b = 0; b < totalBatches; b++) {
        const startIdx = b * effectiveBatchSize;
        const endIdx = Math.min(startIdx + effectiveBatchSize, paragraphs.length);
        const currentBatch = paragraphs.slice(startIdx, endIdx);

        console.log(`   ⏳ Batch ${b + 1}/${totalBatches} (đoạn ${startIdx + 1} - ${endIdx}/${paragraphs.length})...`);

        const prompt = buildBilingualBatchPrompt({
          bookContext,
          chapterTitle: h1Title || fileName,
          glossaryPromptFormatted: glossaryManager.getFormattedForPrompt(),
          slidingContext,
          currentBatch: currentBatch.map((p) => ({ idx: p.idx, text: p.text })),
          isFirstBatchOfChapter: b === 0,
          rawH1: h1Title,
          authorNotes: b === 0 && authorNotes.length > 0 ? authorNotes : undefined
        });

        try {
          const result = await geminiClient.analyzeGenericJson<BilingualChapterResult>(prompt);

          if (b === 0 && result.h1Vi) {
            chapterH1Vi = result.h1Vi;
            console.log(`      🏷️ Tiêu đề chương dịch: "${chapterH1Vi}"`);
          }

          if (Array.isArray(result.translatedParagraphs)) {
            // Kiểm tra và cảnh báo nếu có lỗi token glitch / từ ghép dị dạng
            const validation = TranslationValidator.validateBatch(result.translatedParagraphs);
            if (!validation.valid) {
              console.log(`      ⚠️ Cảnh báo chất lượng từ ngữ (${validation.issues.length} điểm nghi vấn):`);
              for (const issue of validation.issues) {
                console.log(`         - [p_idx=${issue.idx}] Từ '${issue.word}': ${issue.reason}`);
              }
            }

            for (const tp of result.translatedParagraphs) {
              translatedParagraphs.push(tp);
            }
          }

          if (Array.isArray(result.authorFootnotes)) {
            authorFootnotes.push(...result.authorFootnotes);
          }

          // Cập nhật thuật ngữ mới nếu AI phát hiện
          if (result.newTerms && typeof result.newTerms === 'object') {
            const newEntries = Object.entries(result.newTerms);
            if (newEntries.length > 0) {
              glossaryManager.addTerms(result.newTerms);
              console.log(`      💡 Bổ sung ${newEntries.length} thuật ngữ mới vào glossary.json`);
            }
          }

          // Cập nhật sliding context cho batch sau
          slidingContext = currentBatch.slice(-2).map((p) => p.text);

          // Giãn cách nhẹ 1s giữa các batch để tránh dồn dập RPM burst
          if (b < totalBatches - 1) {
            await new Promise((r) => setTimeout(r, 1000));
          }
        } catch (err: any) {
          console.error(`      ❌ Lỗi dịch batch ${b + 1}: ${err.message}`);
          throw err;
        }
      }

      // Lưu cache bản dịch chương để có thể chuyển đổi qua lại giữa 2 chế độ mà không cần dịch lại AI
      translationCache.chapters[ch.zipPath] = {
        h1Vi: chapterH1Vi,
        translatedParagraphs,
        authorFootnotes: authorFootnotes.length > 0 ? authorFootnotes : undefined,
        updatedAt: new Date().toISOString()
      };
      fs.writeFileSync(translationCachePath, JSON.stringify(translationCache, null, 2), 'utf-8');
    }

    // Áp dụng nội dung song ngữ và chèn marker chú thích modal Pop-up
    const { updatedHtml, footnotes, nextIndex } = BilingualProcessor.applyBilingualContent(
      htmlContent,
      fileName,
      translatedParagraphs,
      paragraphs,
      globalNoteIndex,
      chapterH1Vi,
      authorFootnotes,
      noteLang
    );

    allBilingualFootnotes.push(...footnotes);
    globalNoteIndex = nextIndex;

    unpacked.setFileString(ch.zipPath, updatedHtml);

    // Ghi nhận checkpoint (bao gồm cả mode, chỉ số và danh sách chú thích để resume không bị trùng ID/mất chú thích)
    checkpoint.noteLang = noteLang;
    checkpoint.completedFiles.push(ch.zipPath);
    checkpoint.totalParagraphsTranslated += paragraphs.length;
    checkpoint.nextNoteIndex = globalNoteIndex;
    checkpoint.footnotes = allBilingualFootnotes;
    checkpoint.lastUpdated = new Date().toISOString();
    fs.writeFileSync(checkpointPath, JSON.stringify(checkpoint, null, 2), 'utf-8');

    totalParagraphsInSession += paragraphs.length;
    console.log(`   ✅ Đã hoàn tất và lưu "${fileName}" (Tổng đã dịch: ${checkpoint.totalParagraphsTranslated} đoạn)`);
  }

  // 6.5. Tạo file chuthich.html chuyên biệt chuẩn EPUB 3 Pop-up và đăng ký vào content.opf
  if (allBilingualFootnotes.length > 0) {
    console.log(`\n📚 Đang tạo file chuthich.html với ${allBilingualFootnotes.length} chú thích pop-up EPUB 3...`);
    const firstChapterZip = translatableChapters[0].zipPath;
    const chuthichDir = path.posix.dirname(firstChapterZip);
    const chuthichZipPath = path.posix.join(chuthichDir, 'chuthich.html');
    const cssFiles = unpacked.listFiles().filter((f) => f.endsWith('.css'));
    const mainCss = cssFiles.find((f) => f.toLowerCase().includes('stylesheet')) || cssFiles[0];
    const relativeCssPath = mainCss
      ? path.posix.relative(chuthichDir === '.' ? '' : chuthichDir, mainCss)
      : '../stylesheet.css';
    const chuthichHtml = BilingualProcessor.generateChuthichHtml(allBilingualFootnotes, relativeCssPath, noteLang);
    unpacked.setFileString(chuthichZipPath, chuthichHtml);

    const relativeHrefToOpf = path.posix.relative(opfManager.opfDir || '.', chuthichZipPath);
    opfManager.ensureManifestItem('chuthich', relativeHrefToOpf, 'application/xhtml+xml');
    opfManager.addSpineItem('chuthich', 'no');
    console.log(`   ✅ Đã tạo ${chuthichZipPath} và đăng ký vào content.opf (spine linear="no")`);
  } else {
    const firstChapterZip = translatableChapters[0]?.zipPath;
    if (firstChapterZip) {
      const chuthichZipPath = path.posix.join(path.posix.dirname(firstChapterZip), 'chuthich.html');
      if (unpacked.hasFile(chuthichZipPath)) {
        const relativeHrefToOpf = path.posix.relative(opfManager.opfDir || '.', chuthichZipPath);
        opfManager.ensureManifestItem('chuthich', relativeHrefToOpf, 'application/xhtml+xml');
        opfManager.addSpineItem('chuthich', 'no');
      }
    }
  }

  // 7. Nhúng CSS song ngữ chuẩn EPUB Pop-up
  console.log('\n🎨 Đang tối ưu hoá CSS cho giao diện chú thích song ngữ Pop-up...');
  ensureBilingualStyles(unpacked, BILINGUAL_CSS);

  // 8. Cập nhật Metadata OPF
  console.log('📝 Đang cập nhật Metadata sách trong OPF...');
  let bilingualTitle: string;
  if (noteLang === 'translated') {
    // Giữ nguyên dc:language gốc để Kindle/Apple Books tra từ điển đúng ngôn ngữ gốc
    const baseTitle = bookContext.originalTitle || pkg.metadata.title;
    bilingualTitle = baseTitle.includes('Song ngữ') ? baseTitle : `${baseTitle} [Song ngữ Anh - Việt]`;
  } else {
    opfManager.setLanguage('vi');
    bilingualTitle = bookContext.bookTitle.includes('Song ngữ')
      ? bookContext.bookTitle
      : `${bookContext.bookTitle} [Song ngữ Anh - Việt]`;
  }
  opfManager.setTitle(bilingualTitle);
  opfManager.save();

  // 9. Đồng bộ Mục lục hệ thống (nav.xhtml, toc.ncx) + lọc anchor chết
  if (noteLang === 'translated') {
    console.log('🧭 Đang giữ nguyên Mục lục gốc và đồng bộ lại (nav.xhtml, toc.ncx)...');
    const tocResult = TocBuilder.preserveAndSyncToc(unpacked, opfManager, bilingualTitle);
    console.log(`   ✅ Đã đồng bộ ${tocResult.totalHeadings} mục tiêu đề gốc vào mục lục.`);
  } else {
    console.log('🧭 Đang dịch và đồng bộ lại Mục lục (nav.xhtml, toc.ncx)...');
    const tocResult = await TocBuilder.translateAndSyncToc(
      unpacked,
      opfManager,
      geminiClient,
      glossaryManager.getFormattedForPrompt(),
      bilingualTitle
    );
    console.log(`   ✅ Đã đồng bộ ${tocResult.totalHeadings} mục tiêu đề vào mục lục (dịch ${tocResult.translatedCount}/${tocResult.totalHeadings} mục).`);
  }

  // 10. Đóng gói ra file EPUB nếu được yêu cầu
  const shouldPack = options.pack === true;
  if (shouldPack) {
    console.log('\n📦 Đang đóng gói file EPUB song ngữ hoàn thiện...');
    const outputDir = path.resolve('output');
    if (!fs.existsSync(outputDir)) {
      await fs.promises.mkdir(outputDir, { recursive: true });
    }
    const baseName = existingMeta?.baseName || pkg.metadata.title.replace(/[/\\?%*:|"<>]/g, '_');
    const outputSuffix = noteLang === 'translated' ? 'Bilingual-OriginalMain' : 'Bilingual';
    const outputPath = path.join(outputDir, `${baseName}-${outputSuffix}.epub`);
    await packEpubFromDir(workspaceDir, outputPath);
    const stat = fs.statSync(outputPath);
    console.log(`\n🎉 XUẤT BẢN THÀNH CÔNG!`);
    console.log(`🚀 File thành phẩm: ${outputPath} (${(stat.size / 1024 / 1024).toFixed(2)} MB)`);
  } else {
    console.log(`\n🎉 HOÀN TẤT DỊCH SONG NGỮ TOÀN BỘ SÁCH!`);
    console.log(`📁 Sách song ngữ đã được cập nhật trong thư mục: "${workspaceDir}"`);
    console.log(`👉 Bạn có thể kiểm tra thay đổi bằng lệnh: git -C workspace diff`);
    console.log(`👉 Để đóng gói ra file EPUB, hãy chạy: pnpm run pack`);
  }
}

main().catch((err) => {
  console.error('\n❌ Có lỗi xảy ra trong quá trình xử lý:', err);
  process.exit(1);
});
