import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export interface RegionRenderJob {
  page: number; // Trang vật lý trong PDF (1-based)
  x: number;
  y: number;
  w: number;
  h: number;
  out: string;
}

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function ensureBinary(): string {
  const binary = path.join(PROJECT_ROOT, 'bin/pdf-region-render');
  const source = path.join(PROJECT_ROOT, 'src/pdf/native/pdf_region_render.swift');
  if (fs.existsSync(binary) && fs.statSync(binary).mtimeMs >= fs.statSync(source).mtimeMs) return binary;
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  execFileSync('swiftc', ['-O', '-o', binary, source], { stdio: ['ignore', 'ignore', 'pipe'] });
  return binary;
}

/** Chụp các vùng trang PDF ra PNG. Trả về false nếu máy không hỗ trợ (chỉ chạy trên macOS có swiftc). */
export function renderPdfRegions(pdfPath: string, jobs: RegionRenderJob[]): boolean {
  if (jobs.length === 0) return true;
  if (process.platform !== 'darwin') return false;
  const jobsFile = `${jobs[0].out}.jobs.json`;
  try {
    const binary = ensureBinary();
    fs.writeFileSync(jobsFile, JSON.stringify(jobs), 'utf-8');
    execFileSync(binary, [path.resolve(pdfPath), jobsFile], { stdio: ['ignore', 'ignore', 'pipe'] });
    return jobs.every((job) => fs.existsSync(job.out));
  } catch (err: any) {
    console.warn(`\n   ⚠️ Không chụp được hình vẽ vector: ${err.message}`);
    for (const job of jobs) fs.rmSync(job.out, { force: true });
    return false;
  } finally {
    fs.rmSync(jobsFile, { force: true });
  }
}
