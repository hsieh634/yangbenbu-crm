import { Injectable } from '@nestjs/common';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** 幾秒後重置 */
  resetSeconds: number;
}

/**
 * 固定時間窗的速率限制（存在記憶體）。
 * 只有一個 API 執行個體時足夠；擴充成多個執行個體時，改用 Redis 或在反向代理／WAF 限制。
 */
@Injectable()
export class RateLimitService {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  private lastPrune = 0;

  hit(key: string, limit: number, windowMs: number, now = Date.now()): RateLimitResult {
    this.prune(now);
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      this.buckets.set(key, bucket);
    }
    bucket.count++;
    return {
      allowed: bucket.count <= limit,
      limit,
      remaining: Math.max(0, limit - bucket.count),
      resetSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
    };
  }

  /** 目前時間窗內的次數與剩餘秒數（不增加次數） */
  peek(key: string, now = Date.now()): { count: number; resetSeconds: number } {
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) return { count: 0, resetSeconds: 0 };
    return { count: bucket.count, resetSeconds: Math.ceil((bucket.resetAt - now) / 1000) };
  }

  private prune(now: number) {
    if (now - this.lastPrune < 60_000) return;
    this.lastPrune = now;
    for (const [key, b] of this.buckets) if (b.resetAt <= now) this.buckets.delete(key);
  }
}
