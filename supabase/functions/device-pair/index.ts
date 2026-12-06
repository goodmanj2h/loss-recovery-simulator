/**
 * 손실복구 시뮬레이터 v4.5 — 1회용 보안 QR · 6자리 코드 기기 간 E2EE 페어링 Edge Function
 *
 * [보안 아키텍처]
 * 1. 서버는 사용자의 금고 비밀번호나 로그인 비밀번호를 절대 알 수 없습니다.
 * 2. 기기 1(로그인됨)이 `prepare`로 새 기기 전용 1회용 토큰(hashed_token)만 발급받은 뒤,
 *    클라이언트 내부에서 6자리 랜덤 코드 기반 PBKDF2-SHA256 + AES-256-GCM으로 암호화해 `store` 합니다.
 * 3. 기기 2(새 기기)가 `claim` 시 원자적 DELETE(Prefer: return=representation)로 1회 반환 후 즉시 파기합니다.
 */

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonResp(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function getSupabaseEnv() {
  const url = (Deno.env.get('SUPABASE_URL') || '').replace(/\/+$/, '');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  if (!url || !serviceRoleKey) {
    throw new Error('Supabase 서버 환경변수가 설정되지 않았습니다.');
  }
  return { url, serviceRoleKey };
}

async function verifyCallerFromJwt(authHeader: string | null) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new Error('로그인이 필요합니다.');
  }
  const { url, serviceRoleKey } = getSupabaseEnv();
  const resp = await fetch(`${url}/auth/v1/user`, {
    method: 'GET',
    headers: {
      'apikey': serviceRoleKey,
      'Authorization': authHeader,
    },
  });
  if (!resp.ok) {
    throw new Error('로그인 세션이 유효하지 않습니다. 다시 로그인해 주세요.');
  }
  const user = await resp.json();
  if (!user || !user.id || !user.email) {
    throw new Error('사용자 이메일 정보를 확인할 수 없습니다.');
  }
  return { id: String(user.id), email: String(user.email) };
}

function isValidCodeHash(val: unknown): val is string {
  return typeof val === 'string' && /^[a-f0-9]{64}$/i.test(val);
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== 'POST') {
    return jsonResp({ ok: false, error: '허용되지 않은 요청 방식입니다.' }, 405);
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch (_e) {
    return jsonResp({ ok: false, error: '올바른 JSON 요청이 아닙니다.' }, 400);
  }

  const action = String(body.action || '');
  const { url, serviceRoleKey } = getSupabaseEnv();

  try {
    if (action === 'prepare') {
      const user = await verifyCallerFromJwt(req.headers.get('Authorization'));
      const linkResp = await fetch(`${url}/auth/v1/admin/generate_link`, {
        method: 'POST',
        headers: {
          'apikey': serviceRoleKey,
          'Authorization': `Bearer ${serviceRoleKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'magiclink',
          email: user.email,
        }),
      });
      const linkData = await linkResp.json();
      if (!linkResp.ok) {
        return jsonResp({ ok: false, error: '연결 토큰 발급에 실패했습니다.' }, 502);
      }
      const hashedToken = linkData?.hashed_token || linkData?.properties?.hashed_token || '';
      if (!hashedToken) {
        return jsonResp({ ok: false, error: '연결 토큰 형식을 확인할 수 없습니다.' }, 502);
      }
      return jsonResp({
        ok: true,
        email: user.email,
        hashed_token: String(hashedToken),
      });
    }

    if (action === 'store') {
      const user = await verifyCallerFromJwt(req.headers.get('Authorization'));
      const codeHash = body.code_hash;
      const ciphertext = typeof body.ciphertext === 'string' ? body.ciphertext : '';
      const iv = typeof body.iv === 'string' ? body.iv : '';
      const salt = typeof body.salt === 'string' ? body.salt : '';
      const iter = Number(body.kdf_iterations);

      if (!isValidCodeHash(codeHash) || !ciphertext || !iv || !salt || !Number.isFinite(iter) || iter < 100000) {
        return jsonResp({ ok: false, error: '암호화 페어링 데이터가 올바르지 않습니다.' }, 400);
      }

      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 180 * 1000).toISOString();
      const normalizedHash = codeHash.toLowerCase();

      // 만료된 기존 레코드 + 본인 계정의 미사용 이전 코드 정리
      await fetch(`${url}/rest/v1/device_pairings?expires_at=lt.${encodeURIComponent(nowIso)}`, {
        method: 'DELETE',
        headers: {
          'apikey': serviceRoleKey,
          'Authorization': `Bearer ${serviceRoleKey}`,
        },
      });
      await fetch(`${url}/rest/v1/device_pairings?user_id=eq.${encodeURIComponent(user.id)}`, {
        method: 'DELETE',
        headers: {
          'apikey': serviceRoleKey,
          'Authorization': `Bearer ${serviceRoleKey}`,
        },
      });

      const insertResp = await fetch(`${url}/rest/v1/device_pairings`, {
        method: 'POST',
        headers: {
          'apikey': serviceRoleKey,
          'Authorization': `Bearer ${serviceRoleKey}`,
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal',
        },
        body: JSON.stringify({
          code_hash: normalizedHash,
          user_id: user.id,
          ciphertext,
          iv,
          salt,
          kdf_iterations: Math.round(iter),
          expires_at: expiresAt,
        }),
      });
      if (!insertResp.ok) {
        return jsonResp({ ok: false, error: '페어링 암호문 저장에 실패했습니다.' }, 502);
      }
      return jsonResp({ ok: true, expires_at: expiresAt });
    }

    if (action === 'claim') {
      const codeHash = body.code_hash;
      if (!isValidCodeHash(codeHash)) {
        return jsonResp({ ok: false, error: '유효한 6자리 연결 코드가 아닙니다.' }, 400);
      }
      const normalizedHash = codeHash.toLowerCase();

      // 원자적 DELETE + return=representation으로 1회 열람 즉시 파기(Burn-after-read) 보장
      const claimResp = await fetch(
        `${url}/rest/v1/device_pairings?code_hash=eq.${encodeURIComponent(normalizedHash)}&select=ciphertext,iv,salt,kdf_iterations,expires_at`,
        {
          method: 'DELETE',
          headers: {
            'apikey': serviceRoleKey,
            'Authorization': `Bearer ${serviceRoleKey}`,
            'Prefer': 'return=representation',
          },
        }
      );
      if (!claimResp.ok) {
        return jsonResp({ ok: false, error: '연결 코드 확인 중 오류가 발생했습니다.' }, 502);
      }
      const rows = await claimResp.json();
      const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
      if (!row || !row.expires_at || new Date(String(row.expires_at)).getTime() < Date.now()) {
        return jsonResp({ ok: false, error: '유효하지 않거나 만료된 연결 코드입니다.' }, 404);
      }
      return jsonResp({
        ok: true,
        ciphertext: row.ciphertext,
        iv: row.iv,
        salt: row.salt,
        kdf_iterations: row.kdf_iterations,
      });
    }

    return jsonResp({ ok: false, error: '알 수 없는 요청입니다.' }, 400);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '요청 처리 중 오류가 발생했습니다.';
    return jsonResp({ ok: false, error: msg }, 401);
  }
});
