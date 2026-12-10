import { Injectable, UnauthorizedException } from '@nestjs/common';

export interface LineIdentity {
  /** LINE user ID（U 開頭） */
  sub: string;
  name: string | null;
}

/**
 * 驗證 LIFF 取得的 ID token：交給 LINE 的驗證端點檢查簽章、效期、audience（channel ID）。
 * 獨立成可替換的 provider，整合測試以假的驗證器取代，不必呼叫 LINE。
 */
@Injectable()
export class LineVerifier {
  async verify(idToken: string, channelId: string): Promise<LineIdentity> {
    const res = await fetch('https://api.line.me/oauth2/v2.1/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ id_token: idToken, client_id: channelId }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      throw new UnauthorizedException({
        code: 'LINE_TOKEN_INVALID',
        message: 'LINE 登入已逾時，請重新開啟',
      });
    }
    const body = (await res.json()) as { sub?: string; name?: string; aud?: string };
    if (!body.sub || body.aud !== channelId) {
      throw new UnauthorizedException({
        code: 'LINE_TOKEN_INVALID',
        message: 'LINE 登入已逾時，請重新開啟',
      });
    }
    return { sub: body.sub, name: body.name ?? null };
  }
}
