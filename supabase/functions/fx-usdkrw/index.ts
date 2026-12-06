/**
 * 손실복구 시뮬레이터 v4.4 — Npay 증권(하나은행) 실시간 USD/KRW 환율 프록시 Edge Function
 * - 1순위: Npay 증권(하나은행 고시 매매기준율)
 * - 2순위: open.er-api.com (글로벌 기준)
 * - 3순위: api.frankfurter.app (ECB 기준)
 * - 사용자 개인정보나 입력 데이터는 일절 수신·저장하지 않는 공개 읽기 전용 엔드포인트입니다.
 */

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
};

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function getKstTodayDate(): string {
  const now = new Date();
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 10);
}

async function fetchWithTimeout(url: string, headers: Record<string, string>, timeoutMs = 5000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      headers,
      signal: controller.signal,
      cache: 'no-store',
    });
  } finally {
    clearTimeout(timer);
  }
}

async function tryNpayHana() {
  const url = 'https://m.stock.naver.com/front-api/marketIndex/productDetail?category=exchange&reutersCode=FX_USDKRW';
  const resp = await fetchWithTimeout(url, {
    'User-Agent': 'Mozilla/5.0',
    'Accept': 'application/json',
  }, 5000);
  if (!resp.ok) return null;
  const data = await resp.json();
  const result = data?.result;
  if (!result) return null;
  const rawPrice = String(result.closePrice ?? '').replace(/,/g, '').trim();
  const rate = Number(rawPrice);
  if (!Number.isFinite(rate) || rate < 800 || rate > 3000) return null;
  const dateStr = typeof result.localTradedAt === 'string' && result.localTradedAt.length >= 10
    ? result.localTradedAt.slice(0, 10)
    : getKstTodayDate();
  return {
    ok: true,
    rate: round4(rate),
    date: dateStr,
    source: 'npay-hana',
    provider: 'Npay(하나은행)',
  };
}

async function tryErApi() {
  const resp = await fetchWithTimeout('https://open.er-api.com/v6/latest/USD', {
    'Accept': 'application/json',
  }, 5000);
  if (!resp.ok) return null;
  const data = await resp.json();
  const rate = Number(data?.rates?.KRW);
  if (!Number.isFinite(rate) || rate < 800 || rate > 3000) return null;
  return {
    ok: true,
    rate: round4(rate),
    date: getKstTodayDate(),
    source: 'er-api',
    provider: '글로벌 기준',
  };
}

async function tryFrankfurter() {
  const resp = await fetchWithTimeout('https://api.frankfurter.app/latest?from=USD&to=KRW', {
    'Accept': 'application/json',
  }, 5000);
  if (!resp.ok) return null;
  const data = await resp.json();
  const rate = Number(data?.rates?.KRW);
  if (!Number.isFinite(rate) || rate < 800 || rate > 3000) return null;
  return {
    ok: true,
    rate: round4(rate),
    date: typeof data?.date === 'string' && data.date ? data.date : getKstTodayDate(),
    source: 'frankfurter',
    provider: 'ECB 기준',
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  for (const fetcher of [tryNpayHana, tryErApi, tryFrankfurter]) {
    try {
      const payload = await fetcher();
      if (payload) {
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=30',
          },
        });
      }
    } catch (_err) {
      // 다음 폴백 엔드포인트 시도
    }
  }

  return new Response(JSON.stringify({ ok: false }), {
    status: 502,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
});
