'use client';

import { ArrowLeft, Link2, LogOut, RefreshCw } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { Input, Label } from '@/components/ui/input';

/**
 * 內建的示範 SMART App：一個「第三方」純前端 App（公開用戶端 + PKCE），
 * 只透過標準的 SMART on FHIR 端點讀取資料，不使用養本簿的登入 cookie。
 * 讓試用者看到病患授權後，外部 App 實際拿到的是什麼。
 */

const STORE = 'yb-smart-demo';

interface Session {
  clientId: string;
  fhirBase: string;
  tokenEndpoint: string;
  state?: string;
  verifier?: string;
  accessToken?: string;
  refreshToken?: string;
  patient?: string;
  scope?: string;
  expiresAt?: number;
}

interface SmartConfig {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
}

interface FhirResource {
  resourceType: string;
  id: string;
  [k: string]: unknown;
}

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));

function load(): Session | null {
  try {
    const raw = sessionStorage.getItem(STORE);
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
}
function save(s: Session | null) {
  try {
    if (s) sessionStorage.setItem(STORE, JSON.stringify(s));
    else sessionStorage.removeItem(STORE);
  } catch {
    // 無痕模式等情況：流程照樣能走完，只是重新整理後要重新連接
  }
}

const redirectUri = () => `${window.location.origin}/smart-demo`;

async function tokenRequest(endpoint: string, form: Record<string, string>) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form),
  });
  const body = (await res.json()) as Record<string, string | number>;
  if (!res.ok) throw new Error(`${body.error}：${body.error_description ?? ''}`);
  return body;
}

async function fhirGet(s: Session, path: string) {
  const res = await fetch(`${s.fhirBase}/${path}`, {
    headers: { authorization: `Bearer ${s.accessToken}`, accept: 'application/fhir+json' },
  });
  if (res.status === 401) throw new Error('Access token 已失效（可能已被病患取消授權）');
  if (!res.ok) return null;
  return (await res.json()) as FhirResource & { entry?: { resource: FhirResource }[] };
}

function patientName(p: FhirResource | null) {
  const name = (p?.name as { text?: string; family?: string; given?: string[] }[] | undefined)?.[0];
  return name?.text ?? `${name?.family ?? ''}${name?.given?.join('') ?? ''}`;
}

function obsLine(o: FhirResource) {
  const code = (o.code as { text?: string; coding?: { display?: string }[] } | undefined) ?? {};
  const label = code.text ?? code.coding?.[0]?.display ?? '健康數據';
  const q = o.valueQuantity as { value?: number; unit?: string } | undefined;
  const comps = (o.component as { valueQuantity?: { value?: number } }[] | undefined) ?? [];
  const value = q
    ? `${q.value} ${q.unit ?? ''}`
    : comps
        .map((c) => c.valueQuantity?.value)
        .filter((v) => v !== undefined)
        .join('/');
  const when = String(o.effectiveDateTime ?? '').slice(0, 10);
  return { label, value, when };
}

function DemoApp() {
  const params = useSearchParams();
  const [session, setSession] = useState<Session | null>(null);
  const [clientId, setClientId] = useState(params.get('client_id') ?? '');
  const [error, setError] = useState<string | null>(params.get('error_description'));
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState<{
    patient: FhirResource | null;
    observations: FhirResource[];
    encounters: number | null;
  } | null>(null);
  const handled = useRef(false);

  // 授權後導回：以授權碼 + PKCE 換取 token
  useEffect(() => {
    if (handled.current) return;
    handled.current = true;
    const s = load();
    const code = params.get('code');
    if (code && s?.verifier) {
      if (params.get('state') !== s.state) {
        setError('state 不符，可能是偽造的導回，已中止');
        return;
      }
      setBusy(true);
      tokenRequest(s.tokenEndpoint, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri(),
        code_verifier: s.verifier,
        client_id: s.clientId,
      })
        .then((t) => {
          const next: Session = {
            clientId: s.clientId,
            fhirBase: s.fhirBase,
            tokenEndpoint: s.tokenEndpoint,
            accessToken: String(t.access_token),
            refreshToken: t.refresh_token ? String(t.refresh_token) : undefined,
            patient: String(t.patient),
            scope: String(t.scope),
            expiresAt: Date.now() + Number(t.expires_in) * 1000,
          };
          save(next);
          setSession(next);
          window.history.replaceState(
            null,
            '',
            `/smart-demo?client_id=${encodeURIComponent(s.clientId)}`,
          );
        })
        .catch((e: Error) => setError(e.message))
        .finally(() => setBusy(false));
    } else if (s?.accessToken) {
      setSession(s);
      setClientId(s.clientId);
    }
  }, [params]);

  useEffect(() => {
    if (!session?.accessToken) return;
    let cancelled = false;
    void (async () => {
      try {
        const [patient, obs, enc] = await Promise.all([
          fhirGet(session, `Patient/${session.patient}`),
          fhirGet(session, `Observation?patient=${session.patient}&_count=10`),
          fhirGet(session, `Encounter?patient=${session.patient}&_count=1`),
        ]);
        if (cancelled) return;
        setData({
          patient,
          observations: obs?.entry?.map((e) => e.resource) ?? [],
          encounters: enc ? Number(enc.total ?? 0) : null,
        });
      } catch (e) {
        if (cancelled) return;
        // token 失效（病患取消授權、App 被停用）：回到連接畫面
        setError((e as Error).message);
        save(null);
        setSession(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [session]);

  const connect = async () => {
    setError(null);
    setBusy(true);
    try {
      const fhirBase = `${window.location.origin}/api/v1/fhir`;
      const config = (await (
        await fetch(`${fhirBase}/.well-known/smart-configuration`)
      ).json()) as SmartConfig;
      const verifier = random(48);
      const challenge = b64url(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)),
      );
      const state = random(16);
      save({ clientId, fhirBase, tokenEndpoint: config.token_endpoint, state, verifier });
      const q = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri(),
        scope: 'launch/patient patient/*.rs offline_access',
        state,
        aud: config.issuer,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      // 授權端點在 API（伺服器端轉址），不是 Next.js 頁面
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.assign(`${config.authorization_endpoint}?${q.toString()}`);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const refresh = async () => {
    if (!session?.refreshToken) return;
    setError(null);
    try {
      const t = await tokenRequest(session.tokenEndpoint, {
        grant_type: 'refresh_token',
        refresh_token: session.refreshToken,
        client_id: session.clientId,
      });
      const next = {
        ...session,
        accessToken: String(t.access_token),
        refreshToken: t.refresh_token ? String(t.refresh_token) : undefined,
        expiresAt: Date.now() + Number(t.expires_in) * 1000,
      };
      save(next);
      setSession(next);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const disconnect = () => {
    save(null);
    setSession(null);
    setData(null);
  };

  return (
    <div className="space-y-5">
      <header>
        <p className="text-xs font-medium tracking-wider text-ochre-700">第三方 App 示範</p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight">健康小幫手</h1>
        <p className="mt-2 text-sm text-ink-muted">
          這個頁面模擬一個「外部廠商」的 App：它沒有養本簿的帳號，只能透過 SMART on FHIR
          請病患授權，再用拿到的 token 讀取 FHIR API。
        </p>
      </header>

      {error && <Alert>{error}</Alert>}
      {busy && <Skeleton className="h-24" />}

      {!session?.accessToken && !busy && (
        <div className="space-y-3 rounded-2xl border border-line bg-surface p-4">
          <div>
            <Label htmlFor="clientId">client_id（在「資料介接」註冊 App 後取得）</Label>
            <Input
              id="clientId"
              className="font-mono"
              value={clientId}
              placeholder="smart_..."
              onChange={(e) => setClientId(e.target.value.trim())}
            />
          </div>
          <Button className="w-full" disabled={!clientId} onClick={() => void connect()}>
            <Link2 /> 連接養本簿
          </Button>
          <p className="text-xs text-ink-muted">
            會前往診所的 LINE 病患端，以示範病患登入後確認授權。
          </p>
        </div>
      )}

      {session?.accessToken && (
        <div className="space-y-3">
          <div className="rounded-2xl border border-line bg-surface p-4">
            <p className="text-xs text-ink-muted">已連接的病患</p>
            {data ? (
              <p className="mt-1 text-lg font-semibold">{patientName(data.patient) || '—'}</p>
            ) : (
              <Skeleton className="mt-1 h-7 w-32" />
            )}
            <p className="mt-1 text-xs break-all text-ink-muted">授權範圍：{session.scope}</p>
          </div>

          <div className="rounded-2xl border border-line bg-surface p-4">
            <p className="font-semibold">最近的健康數據</p>
            {!data ? (
              <Skeleton className="mt-2 h-16" />
            ) : data.observations.length === 0 ? (
              <p className="mt-2 text-sm text-ink-muted">沒有資料，或病患沒有授權健康數據。</p>
            ) : (
              <ul className="mt-2 divide-y divide-line text-sm">
                {data.observations.map((o) => {
                  const l = obsLine(o);
                  return (
                    <li key={o.id} className="flex justify-between gap-2 py-1.5">
                      <span>{l.label}</span>
                      <span className="tabular-nums text-ink-muted">
                        {l.value}・{l.when}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {data && (
            <p className="text-sm text-ink-muted">
              就診紀錄：
              {data.encounters === null ? '沒有授權（伺服器回應 403）' : `${data.encounters} 筆`}
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            {session.refreshToken && (
              <Button variant="secondary" onClick={() => void refresh()}>
                <RefreshCw /> 更新 token
              </Button>
            )}
            <Button variant="ghost" onClick={disconnect}>
              <LogOut /> 中斷連接
            </Button>
          </div>
          <p className="text-xs text-ink-muted">
            到 LINE 病患端「我的 → 已授權的 App」取消授權後，重新整理這頁就讀不到資料了。
          </p>
        </div>
      )}

      <a
        href="/settings/integration"
        className="inline-flex items-center gap-1 text-sm text-jade-700 hover:underline"
      >
        <ArrowLeft className="size-4" /> 回到養本簿後台
      </a>
    </div>
  );
}

export default function SmartDemoPage() {
  return (
    <main className="mx-auto min-h-dvh max-w-md bg-paper px-5 py-8">
      <Suspense fallback={<Skeleton className="h-64" />}>
        <DemoApp />
      </Suspense>
    </main>
  );
}
