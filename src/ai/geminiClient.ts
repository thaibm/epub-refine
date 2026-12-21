import { spawn } from 'node:child_process';
import os from 'node:os';
import { GoogleGenAI } from '@google/genai';
import type { AiChapterAnalysisResult } from '../types/index.js';

export type AiProvider = 'gemini' | 'agy';

export interface GeminiClientOptions {
  apiKey?: string | string[];
  model?: string;
  provider?: AiProvider;
  agyBin?: string;
  agyTimeout?: string;
}

function maskKey(key: string): string {
  if (key.length <= 8) return '***';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

function extractJsonText(raw: string): string {
  let clean = raw.trim();
  const fencedMatch = clean.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fencedMatch && fencedMatch[1]) {
    clean = fencedMatch[1].trim();
  }
  if (!clean.startsWith('{') && !clean.startsWith('[')) {
    const firstObj = clean.indexOf('{');
    const lastObj = clean.lastIndexOf('}');
    if (firstObj !== -1 && lastObj > firstObj) {
      clean = clean.slice(firstObj, lastObj + 1).trim();
    }
  }
  return clean;
}

export class GeminiClient {
  private provider: AiProvider;
  private apiKeys: string[] = [];
  private currentKeyIndex = 0;
  private keyClients: Map<string, GoogleGenAI> = new Map();
  private exhaustedKeys: Set<string> = new Set();
  private modelName: string;
  private agyBin: string;
  private agyTimeout: string;

  constructor(options: GeminiClientOptions = {}) {
    const envProvider = process.env.AI_PROVIDER?.trim().toLowerCase();
    this.provider = options.provider || (envProvider === 'agy' ? 'agy' : 'gemini');
    this.agyBin = options.agyBin || process.env.AGY_BIN || 'agy';
    this.agyTimeout = options.agyTimeout || process.env.AGY_TIMEOUT || '180s';

    if (this.provider === 'agy') {
      this.modelName = options.model || process.env.AGY_MODEL || 'gemini-4-hydrogen-low';
      console.log(`🤖 AI Provider: Antigravity CLI (${this.agyBin}) | Model: ${this.modelName}`);
      return;
    }

    const rawKeys: string[] = [];

    if (options.apiKey) {
      if (Array.isArray(options.apiKey)) {
        rawKeys.push(...options.apiKey);
      } else {
        rawKeys.push(...options.apiKey.split(','));
      }
    }

    if (process.env.GEMINI_API_KEYS) {
      rawKeys.push(...process.env.GEMINI_API_KEYS.split(','));
    }

    if (process.env.GEMINI_API_KEY) {
      rawKeys.push(...process.env.GEMINI_API_KEY.split(','));
    }

    // Hỗ trợ dạng GEMINI_API_KEY_1, GEMINI_API_KEY_2, ...
    for (const [k, v] of Object.entries(process.env)) {
      if (/^GEMINI_API_KEY_\d+$/i.test(k) && v) {
        rawKeys.push(v);
      }
    }

    this.apiKeys = Array.from(
      new Set(rawKeys.map((k) => k.trim()).filter((k) => k.length > 0))
    );

    if (this.apiKeys.length === 0) {
      throw new Error(
        'Không tìm thấy GEMINI_API_KEY! Hãy thêm vào file .env hoặc đổi sang AI_PROVIDER=agy.'
      );
    }

    this.modelName = options.model || process.env.GEMINI_MODEL || 'gemini-2.5-flash';

    if (this.apiKeys.length > 1) {
      console.log(`🔑 Đã nạp ${this.apiKeys.length} API Keys vào Pool luân phiên (Round-Robin & Failover).`);
    }
  }

  getProvider(): AiProvider {
    return this.provider;
  }

  getModelName(): string {
    return this.modelName;
  }

  private getClient(apiKey: string): GoogleGenAI {
    let client = this.keyClients.get(apiKey);
    if (!client) {
      client = new GoogleGenAI({ apiKey });
      this.keyClients.set(apiKey, client);
    }
    return client;
  }

  private runAgyOnce(prompt: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const args = [
        '--disable-slash-commands',
        '--model',
        this.modelName,
        '--output-format',
        'text',
        '--print-timeout',
        this.agyTimeout,
        `-p=${prompt}`
      ];

      const child = spawn(this.agyBin, args, {
        cwd: os.tmpdir(),
        stdio: ['ignore', 'pipe', 'pipe']
      });

      let stdout = '';
      let stderr = '';

      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf-8');
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf-8');
      });

      child.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') {
          reject(
            new Error(
              `Không tìm thấy lệnh "${this.agyBin}". Hãy kiểm tra Antigravity CLI đã cài đặt và nằm trong PATH (hoặc đặt AGY_BIN trong .env).`
            )
          );
          return;
        }
        reject(err);
      });

      child.on('close', (code) => {
        if (code !== 0) {
          const detail = (stderr || stdout).trim() || `Exit code ${code}`;
          reject(new Error(`Antigravity CLI (${this.modelName}) lỗi [code=${code}]: ${detail}`));
          return;
        }
        const trimmed = stdout.trim();
        if (!trimmed) {
          reject(new Error(`Antigravity CLI (${this.modelName}) không trả về nội dung.`));
          return;
        }
        resolve(trimmed);
      });
    });
  }

  private async executeWithAgy(prompt: string, expectJson: boolean): Promise<string> {
    const guardrail = expectJson
      ? 'CHỈ trả về DUY NHẤT JSON hợp lệ theo đúng cấu trúc yêu cầu bên dưới. KHÔNG gọi bất kỳ tool nào (không đọc/ghi file, không chạy lệnh), KHÔNG thêm giải thích hay văn bản ngoài JSON.\n\n'
      : 'CHỈ trả về kết quả trực tiếp theo đúng yêu cầu bên dưới. KHÔNG gọi bất kỳ tool nào (không đọc/ghi file, không chạy lệnh), KHÔNG thêm lời giải thích mở đầu/kết thúc.\n\n';

    const fullPrompt = `${guardrail}${prompt}`;
    const maxAttempts = 2;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await this.runAgyOnce(fullPrompt);
      } catch (err: any) {
        lastError = err instanceof Error ? err : new Error(String(err));
        const msg = lastError.message;

        // Fail fast với lỗi auth, quota hoặc không tìm thấy binary
        const isNonRetryable =
          msg.includes('Không tìm thấy lệnh') ||
          /unauthenticated|not logged in|quota|rate limit|limit reached|permission/i.test(msg);

        if (isNonRetryable || attempt === maxAttempts) {
          throw lastError;
        }

        console.log(`      ⚠️ Antigravity CLI lỗi tạm thời (thử lại lần ${attempt + 1}/${maxAttempts} sau 3s): ${msg.slice(0, 160)}`);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }

    throw lastError || new Error('Antigravity CLI thất bại không rõ nguyên nhân.');
  }

  /**
   * Bộ điều phối gọi Gemini thông minh:
   * 1. Luân phiên Round-Robin qua danh sách API Key để chia tải RPM.
   * 2. Tự động chuyển ngay sang Key khác nếu gặp 429 hoặc Hết quota ngày (PerDay).
   * 3. Fallback sang các model khác nếu model chính bị quá tải (503 High Demand).
   */
  private async executeWithKeyRotation<T>(
    operation: (ai: GoogleGenAI, model: string, key: string) => Promise<T>
  ): Promise<T> {
    const candidateModels = [
      this.modelName,
      'gemini-2.5-flash',
      'gemini-2.0-flash',
      'gemini-1.5-flash',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite'
    ];
    const uniqueModels = Array.from(new Set(candidateModels));

    let lastError: any = null;
    const totalKeys = this.apiKeys.length;

    // Duyệt qua các API key theo thứ tự round-robin
    for (let keyAttempt = 0; keyAttempt < totalKeys; keyAttempt++) {
      const keyIndex = (this.currentKeyIndex + keyAttempt) % totalKeys;
      const apiKey = this.apiKeys[keyIndex];

      // Nếu key này đã bị đánh dấu cạn kiệt quota ngày và vẫn còn key khác, bỏ qua
      if (this.exhaustedKeys.has(apiKey) && this.exhaustedKeys.size < totalKeys) {
        continue;
      }

      const client = this.getClient(apiKey);
      const masked = maskKey(apiKey);
      let skipKey = false;

      for (const model of uniqueModels) {
        if (skipKey) break;

        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            const result = await operation(client, model, apiKey);
            // Cập nhật key index cho lần gọi tiếp theo (Round-robin)
            this.currentKeyIndex = (keyIndex + 1) % totalKeys;
            return result;
          } catch (err: any) {
            lastError = err;
            const msg = err.message || '';

            // 0. Lỗi quyền / key không hợp lệ ở cấp Project (401/403) -> bỏ qua key này ngay
            if (msg.includes('403') || msg.includes('PERMISSION_DENIED') || msg.includes('API_KEY_INVALID') || msg.includes('401')) {
              this.exhaustedKeys.add(apiKey);
              console.log(`      ⛔ Key [${masked}] bị từ chối quyền trên model ${model}, bỏ qua key này.`);
              skipKey = true;
              break;
            }

            // 1. Hết hạn mức ngày (Daily Quota) của Key
            if (msg.includes('PerDay') || (msg.includes('PerProjectPerModel') && msg.includes('Day'))) {
              this.exhaustedKeys.add(apiKey);
              console.log(`      ⚡ Key [${masked}] hết quota ngày (${this.exhaustedKeys.size}/${totalKeys} keys cạn), chuyển key tiếp theo...`);
              skipKey = true;
              break;
            }

            // 2. Chạm trần RPM (429 Rate Limit)
            const isRateLimit = msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('quota');
            if (isRateLimit) {
              if (totalKeys > 1 && keyAttempt < totalKeys - 1) {
                console.log(`      ⏳ Key [${masked}] chạm trần RPM, tự động chuyển sang Key tiếp theo trong Pool...`);
                skipKey = true;
                break;
              }

              // Nếu là key duy nhất hoặc tất cả key đều bị rate limit
              let waitSeconds = 20;
              const match = msg.match(/retry in ([0-9.]+)s/i) || msg.match(/"retryDelay":\s*"([0-9]+)s"/i);
              if (match && match[1]) {
                waitSeconds = Math.ceil(parseFloat(match[1])) + 2;
              }
              console.log(`      ⏳ Toàn bộ key chạm giới hạn phút (RPM), tự động chờ ${waitSeconds}s...`);
              await new Promise((r) => setTimeout(r, waitSeconds * 1000));
              continue;
            }

            // 3. Model bận hoặc quá tải (503 High Demand)
            const isOverloaded = msg.includes('503') || msg.includes('high demand') || msg.includes('UNAVAILABLE');
            if (isOverloaded) {
              if (totalKeys > 1 && attempt === 1) {
                console.log(`      ⚠️ Model ${model} bận trên key [${masked}], thử sang Key khác trong Pool...`);
                skipKey = true;
                break;
              }
              console.log(`      ⚠️ Model ${model} bận (thử lại lần ${attempt}/2 sau 2s)...`);
              await new Promise((r) => setTimeout(r, 2000));
              continue;
            }

            console.log(`      ⚠️ Model ${model} lỗi trên key [${masked}]: ${msg.slice(0, 140)}`);
            break;
          }
        }
      }
    }

    throw new Error(`Tất cả các API Key và Model đều gặp sự cố: ${lastError?.message || 'Không rõ nguyên nhân'}`);
  }

  async analyzeChapter(prompt: string): Promise<AiChapterAnalysisResult> {
    if (this.provider === 'agy') {
      const text = await this.executeWithAgy(prompt, true);
      const parsed: AiChapterAnalysisResult = JSON.parse(extractJsonText(text));
      if (!parsed.h1 || typeof parsed.h1.title !== 'string') {
        throw new Error('Dữ liệu trả về thiếu trường h1.title hợp lệ.');
      }
      if (!Array.isArray(parsed.headings)) parsed.headings = [];
      if (!Array.isArray(parsed.spellingFixes)) parsed.spellingFixes = [];
      return parsed;
    }

    return this.executeWithKeyRotation(async (ai, model) => {
      const response = await ai.models.generateContent({
        model: model,
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          temperature: 0.1
        }
      });

      const text = response.text;
      if (!text) throw new Error('Gemini không trả về nội dung.');

      const parsed: AiChapterAnalysisResult = JSON.parse(extractJsonText(text));
      if (!parsed.h1 || typeof parsed.h1.title !== 'string') {
        throw new Error('Dữ liệu trả về thiếu trường h1.title hợp lệ.');
      }
      if (!Array.isArray(parsed.headings)) parsed.headings = [];
      if (!Array.isArray(parsed.spellingFixes)) parsed.spellingFixes = [];

      return parsed;
    });
  }

  async structurePdfContent(prompt: string): Promise<string> {
    const cleanOutput = (text: string): string => {
      let cleanText = text.trim();
      if (cleanText.startsWith('```html')) {
        cleanText = cleanText.replace(/^```html\s*/i, '').replace(/```$/i, '').trim();
      } else if (cleanText.startsWith('```xml')) {
        cleanText = cleanText.replace(/^```xml\s*/i, '').replace(/```$/i, '').trim();
      } else if (cleanText.startsWith('```markdown')) {
        cleanText = cleanText.replace(/^```markdown\s*/i, '').replace(/```$/i, '').trim();
      } else if (cleanText.startsWith('```')) {
        cleanText = cleanText.replace(/^```\s*/, '').replace(/```$/, '').trim();
      }
      return cleanText;
    };

    if (this.provider === 'agy') {
      const text = await this.executeWithAgy(prompt, false);
      return cleanOutput(text);
    }

    return this.executeWithKeyRotation(async (ai, model) => {
      const response = await ai.models.generateContent({
        model: model,
        contents: prompt,
        config: {
          temperature: 0.15
        }
      });

      const text = response.text;
      if (!text) throw new Error('Gemini không trả về nội dung.');

      return cleanOutput(text);
    });
  }

  async analyzeGenericJson<T>(prompt: string): Promise<T> {
    if (this.provider === 'agy') {
      const text = await this.executeWithAgy(prompt, true);
      const parsed: T = JSON.parse(extractJsonText(text));
      return parsed;
    }

    return this.executeWithKeyRotation(async (ai, model) => {
      const response = await ai.models.generateContent({
        model: model,
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          temperature: 0.15
        }
      });

      const text = response.text;
      if (!text) throw new Error('Gemini không trả về nội dung.');

      const parsed: T = JSON.parse(extractJsonText(text));
      return parsed;
    });
  }
}
