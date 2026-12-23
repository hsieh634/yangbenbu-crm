import { NextResponse, type NextRequest } from 'next/server';

/**
 * 沒有 Session cookie 就導向登入頁（快速路徑）。
 * Session 是否有效由後端判斷；過期時前端收到 401 會再導回登入頁。
 * 病患端（/liff）使用另一組 Session；示範 SMART App（/smart-demo）是模擬外部 App，不需要登入。
 */
export function proxy(request: NextRequest) {
  if (!request.cookies.has('yb_session')) {
    const url = new URL('/login', request.url);
    const from = request.nextUrl.pathname;
    if (from !== '/') url.searchParams.set('from', from);
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!api|login|guide|liff|smart-demo|_next|favicon.ico|.*\\..*).*)'],
};
