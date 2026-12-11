#!/usr/bin/env node
/**
 * 養本簿 HIS 資料夾同步程式
 *
 * 裝在診所電腦上，定時把 HIS 匯出到資料夾的 CSV 上傳到養本簿：
 *   病患名單 patients*.csv／病患*.csv、預約 appointments*.csv／預約*.csv、領藥紀錄 medications*.csv／領藥*.csv
 * 上傳成功的檔案移到「已匯入」資料夾（附上結果），格式有問題的移到「匯入失敗」資料夾（附上原因）；
 * 網路或伺服器暫時有問題時檔案留在原處，下一輪再試。
 *
 * 需要 Node.js 20 以上，不需要安裝其他套件。
 *   node his-sync.mjs --check          確認設定、金鑰與連線
 *   node his-sync.mjs --once           執行一輪後結束（適合 Windows 工作排程器）
 *   node his-sync.mjs                  持續執行，每隔 intervalMinutes 分鐘檢查一次
 *   node his-sync.mjs --config 路徑    指定設定檔（預設是同一個資料夾的 his-sync.config.json）
 */
import { appendFile, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const VERSION = '1.0.0';
export const PROCESSED_DIR = '已匯入';
export const FAILED_DIR = '匯入失敗';
const LOG_FILE = 'his-sync.log';

/** 依檔名判斷資料種類；上傳順序：先病患，再預約與領藥（預約與領藥要對得到病患） */
export const KINDS = [
  { kind: 'patients', label: '病患名單', prefixes: ['patients', '病患'] },
  { kind: 'appointments', label: '預約', prefixes: ['appointments', '預約'] },
  { kind: 'medications', label: '領藥紀錄', prefixes: ['medications', '領藥'] },
];

export function kindOf(filename) {
  if (extname(filename).toLowerCase() !== '.csv') return null;
  const name = basename(filename).toLowerCase();
  return KINDS.find((k) => k.prefixes.some((p) => name.startsWith(p))) ?? null;
}

/** HIS 匯出的 CSV 常是 Big5：UTF-8 解不開就改用 Big5 */
export function decodeCsv(buf) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('big5').decode(buf);
  }
}

export class ConfigError extends Error {}

export function parseConfig(raw, baseDir = process.cwd()) {
  const c = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const apiUrl = String(c.apiUrl ?? '').replace(/\/+$/, '');
  if (
    !/^https:\/\//.test(apiUrl) &&
    !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(apiUrl + '/')
  )
    throw new ConfigError('apiUrl 必須是 https:// 開頭的網址（例如 https://你的網域/api/v1）');
  if (!/^ybk_[\w-]{20,}$/.test(String(c.apiKey ?? '')))
    throw new ConfigError('apiKey 格式不正確，請貼上在「資料介接」頁建立的完整金鑰（ybk_ 開頭）');
  if (!c.folder) throw new ConfigError('請設定 folder：HIS 匯出檔案的資料夾');
  return {
    apiUrl,
    apiKey: c.apiKey,
    folder: resolve(baseDir, c.folder),
    intervalMinutes: Math.max(1, Number(c.intervalMinutes ?? 5)),
    /** 檔案最後修改超過幾秒才上傳，避免讀到 HIS 還沒寫完的檔案 */
    settleSeconds: Math.max(0, Number(c.settleSeconds ?? 30)),
    /** 病患已存在（病歷號或身分證相同）時是否更新聯絡資料 */
    updateExistingPatients: c.updateExistingPatients === true,
  };
}

function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 伺服器暫時無法處理（網路、5xx、429）：檔案留著下一輪再試 */
class RetryLater extends Error {}
/** 金鑰無效、權限不足、IP 不允許：整輪停止，需要人處理 */
export class FatalError extends Error {}

async function request(config, method, path, body, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(`${config.apiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        'content-type': 'application/json',
        'user-agent': `yangbenbu-his-sync/${VERSION}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
  } catch (err) {
    throw new RetryLater(`無法連線：${err?.cause?.code ?? err?.message ?? err}`);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON 回應 */
  }
  const message =
    json?.errors?.[0]?.message ??
    json?.detail ??
    json?.message ??
    json?.title ??
    `HTTP ${res.status}`;
  if (res.ok) return json;
  if (res.status === 401 || res.status === 403)
    throw new FatalError(`金鑰無法使用（HTTP ${res.status}）：${message}`);
  if (res.status === 429 || res.status >= 500)
    throw new RetryLater(`伺服器暫時無法處理（HTTP ${res.status}）：${message}`);
  const err = new Error(message);
  err.status = res.status;
  throw err;
}

/** 確認金鑰、權限與連線 */
export async function checkConnection(config, fetchImpl = fetch) {
  const info = await request(config, 'GET', '/integration/key-info', undefined, fetchImpl);
  if (!info.scopes?.includes('import:write'))
    throw new FatalError(`金鑰「${info.name}」沒有「HIS 資料匯入」權限，請建立新的金鑰並勾選`);
  return info;
}

async function uploadOne(config, kind, csv, fetchImpl) {
  const body =
    kind === 'patients' ? { csv, updateExisting: config.updateExistingPatients } : { csv };
  const preview = await request(config, 'POST', `/imports/${kind}/preview`, body, fetchImpl);
  if (preview.missingColumns?.length)
    throw Object.assign(
      new Error(`缺少必要欄位：${preview.missingColumns.map((c) => c.label).join('、')}`),
      { status: 400 },
    );
  if (preview.tooManyRows)
    throw Object.assign(new Error(`一個檔案最多 ${preview.maxRows} 筆，請分成多個檔案`), {
      status: 400,
    });
  const result = await request(config, 'POST', `/imports/${kind}`, body, fetchImpl);
  // 有問題的列：只記錄列號、病歷號與原因（不記錄姓名等個資）
  const problems = (preview.rows ?? [])
    .filter((r) => r.action === 'error')
    .map((r) => ({ line: r.line, chartNo: r.chartNo ?? null, messages: r.messages ?? [] }));
  return { result, problems };
}

/**
 * 執行一輪：依序上傳資料夾內的 CSV。回傳每個檔案的結果。
 * 遇到暫時性錯誤（網路、伺服器忙碌）就停止這一輪，剩下的檔案下次再傳。
 */
export async function syncOnce(
  config,
  { fetchImpl = fetch, now = () => new Date(), log = () => {} } = {},
) {
  const outcomes = [];
  const entries = await readdir(config.folder, { withFileTypes: true });
  const files = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    const k = kindOf(e.name);
    if (!k) continue;
    const path = join(config.folder, e.name);
    const s = await stat(path);
    // 檔案系統時間可能比系統時鐘快幾毫秒；設為 0 時不等待
    if (config.settleSeconds > 0 && now().getTime() - s.mtimeMs < config.settleSeconds * 1000)
      continue;
    files.push({ name: e.name, path, kind: k, mtime: s.mtimeMs });
  }
  files.sort(
    (a, b) =>
      KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) ||
      a.mtime - b.mtime ||
      a.name.localeCompare(b.name),
  );
  if (!files.length) return outcomes;
  await mkdir(join(config.folder, PROCESSED_DIR), { recursive: true });
  await mkdir(join(config.folder, FAILED_DIR), { recursive: true });

  for (const f of files) {
    const target = `${stamp(now())}_${f.name}`;
    try {
      const csv = decodeCsv(await readFile(f.path));
      const { result, problems } = await uploadOne(config, f.kind.kind, csv, fetchImpl);
      const dest = join(config.folder, PROCESSED_DIR, target);
      await rename(f.path, dest);
      await writeFile(
        `${dest}.result.json`,
        JSON.stringify(
          { file: f.name, kind: f.kind.kind, uploadedAt: now().toISOString(), result, problems },
          null,
          2,
        ),
      );
      const parts = Object.entries(result)
        .filter(([, n]) => typeof n === 'number')
        .map(
          ([k, n]) =>
            `${{ created: '新增', updated: '更新', skipped: '略過', failed: '失敗' }[k] ?? k} ${n}`,
        );
      log(`✔ ${f.name}（${f.kind.label}）：${parts.join('、')}`);
      outcomes.push({ file: f.name, status: 'imported', result, problems });
    } catch (err) {
      if (err instanceof RetryLater || err instanceof FatalError) {
        log(`${err instanceof FatalError ? '✖' : '…'} ${f.name}：${err.message}`);
        outcomes.push({
          file: f.name,
          status: err instanceof FatalError ? 'fatal' : 'retry',
          error: err.message,
        });
        if (err instanceof FatalError) throw err;
        break;
      }
      // 檔案本身的問題（欄位、格式、筆數）：移到「匯入失敗」並寫下原因
      const dest = join(config.folder, FAILED_DIR, target);
      await rename(f.path, dest);
      await writeFile(`${dest}.error.txt`, `${now().toISOString()}\n${err.message}\n`);
      log(`✖ ${f.name}：${err.message}（已移到「${FAILED_DIR}」）`);
      outcomes.push({ file: f.name, status: 'failed', error: err.message });
    }
  }
  return outcomes;
}

function parseArgs(argv) {
  const args = { once: false, check: false, config: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--once') args.once = true;
    else if (argv[i] === '--check') args.check = true;
    else if (argv[i] === '--config') args.config = argv[++i];
  }
  return args;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const here = dirname(fileURLToPath(import.meta.url));
  const configPath = resolve(args.config ?? join(here, 'his-sync.config.json'));
  let config;
  try {
    config = parseConfig(await readFile(configPath, 'utf8'), dirname(configPath));
  } catch (err) {
    console.error(`設定檔 ${configPath} 有問題：${err.message}`);
    return 2;
  }
  const log = (msg) => {
    const line = `${new Date().toISOString()} ${msg}`;
    console.log(line);
    return appendFile(join(config.folder, LOG_FILE), `${line}\n`).catch(() => {});
  };

  try {
    if (!(await stat(config.folder)).isDirectory()) throw new Error('不是資料夾');
  } catch {
    console.error(`找不到資料夾 ${config.folder}，請確認設定檔的 folder`);
    return 2;
  }
  try {
    const info = await checkConnection(config);
    await log(
      `養本簿 HIS 同步 v${VERSION}：${info.clinic}（金鑰「${info.name}」），監看 ${config.folder}`,
    );
  } catch (err) {
    await log(`✖ 連線檢查失敗：${err.message}`);
    return 1;
  }
  if (args.check) return 0;

  for (;;) {
    try {
      await syncOnce(config, { log });
    } catch (err) {
      // 金鑰問題需要人處理，停止；其他（例如檔案被 HIS 鎖住）記錄後下一輪再試
      if (err instanceof FatalError) {
        await log(`✖ 停止同步：${err.message}`);
        return 1;
      }
      await log(`… 這一輪沒有完成：${err.message}`);
    }
    if (args.once) return 0;
    await new Promise((r) => setTimeout(r, config.intervalMinutes * 60_000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => process.exit(code));
}
