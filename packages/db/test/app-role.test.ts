import { describe, expect, it } from 'vitest';
import { normalizeDatabaseUrl } from '../src/app-role';

describe('normalizeDatabaseUrl', () => {
  it('連線池網址改為直連，移除 channel_binding 並放寬連線逾時', () => {
    const url = new URL(
      normalizeDatabaseUrl(
        'postgresql://owner:p%40ss@ep-cool-name-123-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require',
      ),
    );
    expect(url.hostname).toBe('ep-cool-name-123.ap-southeast-1.aws.neon.tech');
    expect(url.password).toBe('p%40ss');
    expect(url.pathname).toBe('/neondb');
    expect(url.searchParams.get('sslmode')).toBe('require');
    expect(url.searchParams.has('channel_binding')).toBe(false);
    expect(url.searchParams.get('connect_timeout')).toBe('15');
  });

  it('接受連同 psql 指令與空白一起貼上的內容', () => {
    expect(normalizeDatabaseUrl(" psql 'postgresql://u:p@db.example.com/app' \n")).toBe(
      'postgresql://u:p@db.example.com/app?connect_timeout=15',
    );
  });

  it('不是連線字串時拒絕，且錯誤訊息不含輸入內容', () => {
    expect(() => normalizeDatabaseUrl('secret-value')).toThrow(/postgresql:\/\//);
    expect(() => normalizeDatabaseUrl('secret-value')).not.toThrow(/secret-value/);
  });
});
