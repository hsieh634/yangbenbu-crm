import { PrismaClient } from '@prisma/client';
import { assertFieldKeys } from './field-crypto';
import { rotateFieldKeys } from './rotate-field-keys';

/**
 * 用法：
 *   pnpm db:rotate-keys            實際重新加密
 *   pnpm db:rotate-keys --dry-run  只統計需要重新加密的筆數
 * 容器內：node packages/db/dist/rotate-field-keys-cli.js [--dry-run]
 */
async function main() {
  assertFieldKeys();
  const dryRun = process.argv.includes('--dry-run');
  const prisma = new PrismaClient();
  try {
    const r = await rotateFieldKeys(prisma, { dryRun, log: (m) => console.log(m) });
    console.log(`\n目前金鑰編號：${r.keyId}${dryRun ? '（試跑，未寫入）' : ''}`);
    for (const [col, s] of Object.entries(r.columns)) {
      if (s.checked === 0) continue;
      console.log(
        `  ${col}：檢查 ${s.checked} 筆，${dryRun ? '需' : '已'}重新加密 ${s.reencrypted} 筆` +
          (s.skipped ? `，${s.skipped} 筆執行期間被修改，請再執行一次` : ''),
      );
    }
    console.log(`  身分證字號雜湊${dryRun ? '需' : '已'}更新：${r.rehashedNationalIds} 筆`);
    if (r.failures.length > 0) {
      console.error(
        `\n有 ${r.failures.length} 筆無法解密，請確認舊金鑰是否都放在 FIELD_ENCRYPTION_KEYS_PREVIOUS：`,
      );
      for (const f of r.failures.slice(0, 20)) {
        console.error(`  ${f.table}.${f.column} id=${f.id}：${f.error}`);
      }
      process.exitCode = 1;
    } else if (!dryRun) {
      console.log('\n完成。確認服務正常後，即可從 FIELD_ENCRYPTION_KEYS_PREVIOUS 移除舊金鑰。');
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
