'use client';

import { Download, FolderSync } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

export const HIS_SYNC_SCRIPT_URL = '/downloads/his-sync.mjs';

/** 同步程式的設定檔內容（建立「HIS 資料匯入」金鑰時可直接下載） */
export function hisSyncConfig(apiKey: string, origin: string): string {
  return `${JSON.stringify(
    {
      apiUrl: `${origin}/api/v1`,
      apiKey,
      folder: 'C:\\HIS\\export',
      intervalMinutes: 5,
      updateExistingPatients: false,
    },
    null,
    2,
  )}\n`;
}

export function downloadText(filename: string, text: string, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const FILES = [
  ['病患名單', 'patients*.csv 或 病患*.csv'],
  ['預約', 'appointments*.csv 或 預約*.csv'],
  ['領藥紀錄', 'medications*.csv 或 領藥*.csv'],
];

const STEPS = [
  '在 HIS 設定定時匯出 CSV 到一個資料夾（例如 C:\\HIS\\export），檔名依下方規則開頭。',
  '在左側「API 金鑰」建立新金鑰，權限勾選「HIS 資料匯入」，下載同步設定檔。建議同時限制來源 IP 為診所的固定 IP。',
  '在診所電腦安裝 Node.js（20 版以上），把同步程式與設定檔放在同一個資料夾，修改設定檔中的 folder。',
  '執行 node his-sync.mjs --check 確認連線，再用 Windows「工作排程器」每 5 分鐘執行 node his-sync.mjs --once。',
];

/** HIS 資料夾自動匯入說明 */
export function HisSyncCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <FolderSync className="size-5 text-jade-700" aria-hidden />
          HIS 資料夾自動匯入
        </CardTitle>
      </CardHeader>
      <CardContent className="grid gap-6 text-sm lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
        <div className="space-y-3">
          <p className="text-ink-muted">
            不想每天手動上傳 CSV？在診所電腦裝上同步程式，HIS
            匯出的檔案會自動上傳，結果與上方手動匯入相同（重複的資料會略過）。
            上傳過的檔案移到「已匯入」資料夾並附上結果；欄位有問題的移到「匯入失敗」並寫下原因；網路中斷時留在原處，下一輪再傳。
          </p>
          <ol className="list-decimal space-y-1.5 pl-5">
            {STEPS.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          <a
            href={HIS_SYNC_SCRIPT_URL}
            download="his-sync.mjs"
            className="inline-flex items-center gap-1.5 rounded-md border border-line bg-surface px-3 py-1.5 font-medium text-ink hover:bg-paper"
          >
            <Download className="size-4" aria-hidden />
            下載同步程式（his-sync.mjs）
          </a>
        </div>
        <div>
          <p className="text-xs text-ink-muted">檔名規則（不分大小寫，上傳順序由上而下）</p>
          <ul className="mt-1.5 divide-y divide-line rounded-md border border-line">
            {FILES.map(([label, pattern]) => (
              <li key={label} className="flex flex-wrap justify-between gap-x-3 px-3 py-2">
                <span className="font-medium">{label}</span>
                <code className="text-xs text-ink-muted">{pattern}</code>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-ink-muted">
            UTF-8 與 Big5 編碼都可以。檔案寫入完成 30 秒後才會上傳，不會讀到寫一半的檔案。
          </p>
        </div>
      </CardContent>
    </Card>
  );
}
