/** HIS 匯出的 CSV 常是 Big5（Excel 另存 CSV 的預設），自動判斷：UTF-8 解不開就改用 Big5 */
export async function readCsv(file: File, encoding: 'auto' | 'utf-8' | 'big5'): Promise<string> {
  const buf = await file.arrayBuffer();
  if (encoding !== 'auto') return new TextDecoder(encoding).decode(buf);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('big5').decode(buf);
  }
}

const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);

/** 在瀏覽器產生並下載 CSV（加上 BOM，Excel 開啟不會變亂碼） */
export function downloadCsv(filename: string, rows: string[][]): void {
  const text = '﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
