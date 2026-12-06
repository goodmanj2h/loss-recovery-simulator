/**
 * 손실복구 시뮬레이터 v3.0 — Zero-Knowledge E2EE 클라우드 동기화 및 기기 간 암호화 이동 모듈
 *
 * [보안 아키텍처]
 * 1. 서버(Supabase)에는 보유 종목·수량·평단가·시나리오 등의 평문 데이터가 절대 전송되지 않습니다.
 * 2. 모든 데이터는 기기 내부에서 사용자 금고 비밀번호로부터 PBKDF2(SHA-256, 210,000회)로 파생한 키와
 *    AES-256-GCM 암호화로 암호화된 뒤 암호문(ciphertext)과 난수(iv, salt)만 클라우드에 저장됩니다.
 * 3. 금고 비밀번호는 브라우저 저장소(localStorage 등)에 저장하지 않고 실행 중 메모리에만 보관합니다.
 * 4. 서버 설정 전에도 '기기 간 즉시 이동(코드·파일)' 기능으로 동일한 AES-256-GCM 암호화 이동이 가능합니다.
 */
(function () {
    'use strict';

    /**
     * 기본 내장 Supabase 클라우드 동기화 설정 (서울 ap-northeast-2 리전)
     * - Publishable 공개 키만 사용하며, 모든 민감 데이터는 기기 내에서 PBKDF2 + AES-256-GCM으로 암호화된 후 전송됩니다.
     */
    const DEFAULT_SUPABASE_CONFIG = {
        url: 'https://mzrhakyebffvxvqwuwhf.supabase.co',
        anonKey: 'sb_publishable_7ZIeXF5YIEhyulBd3gOvOg_Oid8KC2o'
    };

    const LS_CFG_KEY = 'lrs_supabase_cfg_v1';
    const LS_SESSION_KEY = 'lrs_supabase_session_v1';
    const LS_LAST_SYNC_KEY = 'lrs_last_sync_meta_v1';
    const TRANSFER_PREFIX = 'LRS1.';
    const KDF_ITERATIONS = 210000;
    const AUTH_REDIRECT_URL = 'https://goodmanj2h.github.io/loss-recovery-simulator/';

    // 금고 암호화 비밀번호는 보안을 위해 디스크에 저장하지 않고 실행 중 메모리에만 유지합니다.
    let unlockedPassphrase = '';
    let autoSyncTimer = null;
    let isSyncBusy = false;
    let currentModalTab = 'cloud';
    let currentAuthMode = 'password';

    /** 브라우저/Node 공용 Web Crypto API 반환 */
    function getCryptoObj() {
        if (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle) {
            return globalThis.crypto;
        }
        return null;
    }

    /** Uint8Array <-> Base64 인코딩/디코딩 (대용량 배열에서도 스택 오버플로우 방지) */
    function bytesToBase64(bytes) {
        let bin = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        if (typeof btoa === 'function') {
            return btoa(bin);
        }
        return Buffer.from(bytes).toString('base64');
    }

    function base64ToBytes(b64) {
        const clean = String(b64 || '').trim();
        if (typeof atob === 'function') {
            const bin = atob(clean);
            const out = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) {
                out[i] = bin.charCodeAt(i);
            }
            return out;
        }
        return new Uint8Array(Buffer.from(clean, 'base64'));
    }

    function encodeUtf8Base64(str) {
        const bytes = new TextEncoder().encode(String(str));
        return bytesToBase64(bytes);
    }

    function decodeUtf8Base64(b64) {
        const bytes = base64ToBytes(b64);
        return new TextDecoder().decode(bytes);
    }

    /** URL이 정식 Supabase HTTPS 도메인인지 엄격히 검증합니다 (임의 외부 서버 전송 차단). */
    function isValidSupabaseUrl(rawUrl) {
        try {
            const u = new URL(String(rawUrl || '').trim());
            return u.protocol === 'https:' && /^[a-z0-9-]+\.supabase\.co$/i.test(u.hostname);
        } catch (_e) {
            return false;
        }
    }

    /** 활성 Supabase 연결 설정 읽기 (사용자 입력값 우선, 없으면 기본값 사용) */
    function getSupabaseConfig() {
        try {
            if (typeof localStorage !== 'undefined') {
                const raw = localStorage.getItem(LS_CFG_KEY);
                if (raw) {
                    const parsed = JSON.parse(raw);
                    if (parsed && isValidSupabaseUrl(parsed.url) && String(parsed.anonKey || '').trim().length >= 20) {
                        return {
                            url: String(parsed.url).trim().replace(/\/+$/, ''),
                            anonKey: String(parsed.anonKey).trim()
                        };
                    }
                }
            }
        } catch (_e) {
            // 저장소 접근 불가 시 기본값으로 폴백
        }
        if (isValidSupabaseUrl(DEFAULT_SUPABASE_CONFIG.url) && String(DEFAULT_SUPABASE_CONFIG.anonKey || '').trim().length >= 20) {
            return {
                url: DEFAULT_SUPABASE_CONFIG.url.trim().replace(/\/+$/, ''),
                anonKey: DEFAULT_SUPABASE_CONFIG.anonKey.trim()
            };
        }
        return null;
    }

    function saveSupabaseConfig(url, anonKey) {
        const cleanUrl = String(url || '').trim().replace(/\/+$/, '');
        const cleanKey = String(anonKey || '').trim();
        if (!isValidSupabaseUrl(cleanUrl)) {
            throw new Error('올바른 Supabase URL을 입력하세요 (예: https://프로젝트ID.supabase.co).');
        }
        if (cleanKey.length < 20) {
            throw new Error('올바른 Supabase Anon Public Key를 입력하세요.');
        }
        localStorage.setItem(LS_CFG_KEY, JSON.stringify({ url: cleanUrl, anonKey: cleanKey }));
    }

    function clearSupabaseConfig() {
        try {
            localStorage.removeItem(LS_CFG_KEY);
        } catch (_e) { /* ignore */ }
    }

    /** Supabase Auth 세션 저장 및 조회 */
    function getStoredSession() {
        try {
            if (typeof localStorage === 'undefined') return null;
            const raw = localStorage.getItem(LS_SESSION_KEY);
            if (!raw) return null;
            const sess = JSON.parse(raw);
            if (!sess || !sess.access_token || !sess.user || !sess.user.id) return null;
            return sess;
        } catch (_e) {
            return null;
        }
    }

    function saveStoredSession(sessionObj) {
        try {
            if (!sessionObj) {
                localStorage.removeItem(LS_SESSION_KEY);
                return;
            }
            const expiresIn = Number(sessionObj.expires_in) || 3600;
            const expiresAt = sessionObj.expires_at
                ? Number(sessionObj.expires_at)
                : Math.floor(Date.now() / 1000) + expiresIn;
            const normalized = {
                access_token: sessionObj.access_token,
                refresh_token: sessionObj.refresh_token || '',
                expires_at: expiresAt,
                user: {
                    id: sessionObj.user.id,
                    email: sessionObj.user.email || ''
                }
            };
            localStorage.setItem(LS_SESSION_KEY, JSON.stringify(normalized));
        } catch (_e) { /* ignore */ }
    }

    function getLastSyncMeta() {
        try {
            const raw = localStorage.getItem(LS_LAST_SYNC_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch (_e) {
            return null;
        }
    }

    function setLastSyncMeta(meta) {
        try {
            localStorage.setItem(LS_LAST_SYNC_KEY, JSON.stringify(meta));
        } catch (_e) { /* ignore */ }
    }

    /**
     * 사용자 금고 비밀번호와 16바이트 솔트로부터 PBKDF2-SHA256으로 AES-256-GCM 키를 파생합니다.
     */
    async function deriveVaultKey(passphrase, saltBytes, iterations = KDF_ITERATIONS) {
        const cryptoObj = getCryptoObj();
        if (!cryptoObj) {
            throw new Error('현재 환경에서 Web Crypto 암호화 엔진을 사용할 수 없습니다.');
        }
        const pass = String(passphrase || '');
        if (pass.length < 4) {
            throw new Error('금고 암호화 비밀번호(또는 PIN)는 최소 4자 이상이어야 합니다.');
        }
        const baseKey = await cryptoObj.subtle.importKey(
            'raw',
            new TextEncoder().encode(pass),
            'PBKDF2',
            false,
            ['deriveKey']
        );
        return cryptoObj.subtle.deriveKey(
            {
                name: 'PBKDF2',
                salt: saltBytes,
                iterations,
                hash: 'SHA-256'
            },
            baseKey,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt']
        );
    }

    /**
     * 평문 금고 JSON 객체를 기기 내에서 AES-256-GCM으로 암호화한 번들 객체를 생성합니다.
     */
    async function encryptVaultPayload(plainObj, passphrase, iterations = KDF_ITERATIONS) {
        const cryptoObj = getCryptoObj();
        if (!cryptoObj) {
            throw new Error('현재 환경에서 Web Crypto 암호화를 지원하지 않습니다.');
        }
        const salt = cryptoObj.getRandomValues(new Uint8Array(16));
        const iv = cryptoObj.getRandomValues(new Uint8Array(12));
        const key = await deriveVaultKey(passphrase, salt, iterations);
        const encoded = new TextEncoder().encode(JSON.stringify(plainObj));
        const cipherBuf = await cryptoObj.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);

        return {
            v: 1,
            alg: 'AES-256-GCM',
            kdf: 'PBKDF2-SHA256',
            iter: iterations,
            salt: bytesToBase64(salt),
            iv: bytesToBase64(iv),
            ciphertext: bytesToBase64(new Uint8Array(cipherBuf))
        };
    }

    /**
     * 암호화 번들을 사용자 비밀번호로 검증·복호화해 원본 금고 객체를 반환합니다.
     */
    async function decryptVaultPayload(bundle, passphrase) {
        const cryptoObj = getCryptoObj();
        if (!cryptoObj) {
            throw new Error('현재 환경에서 Web Crypto 복호화를 지원하지 않습니다.');
        }
        if (!bundle || !bundle.ciphertext || !bundle.iv || !bundle.salt) {
            throw new Error('암호화 금고 데이터 형식이 올바르지 않습니다.');
        }
        const iter = Math.max(100000, Number(bundle.iter || bundle.kdf_iterations) || KDF_ITERATIONS);
        const saltBytes = base64ToBytes(bundle.salt);
        const ivBytes = base64ToBytes(bundle.iv);
        const cipherBytes = base64ToBytes(bundle.ciphertext);
        const key = await deriveVaultKey(passphrase, saltBytes, iter);

        try {
            const plainBuf = await cryptoObj.subtle.decrypt(
                { name: 'AES-GCM', iv: ivBytes },
                key,
                cipherBytes
            );
            const jsonText = new TextDecoder().decode(plainBuf);
            return JSON.parse(jsonText);
        } catch (_err) {
            throw new Error('암호화 비밀번호(또는 PIN)가 일치하지 않거나 데이터가 손상되었습니다.');
        }
    }

    /** 날짜 문자열(한국어 로컬 날짜 또는 ISO)을 비교 가능한 타임스탬프로 변환합니다. */
    function parseTimestampForMerge(rawVal) {
        if (!rawVal) return 0;
        if (typeof rawVal === 'number' && Number.isFinite(rawVal)) return rawVal;
        const str = String(rawVal).trim();
        const direct = Date.parse(str);
        if (!Number.isNaN(direct)) return direct;
        // 예: "2026. 12. 6." 또는 "2026. 12. 6. 오후 8:10:00" 패턴 보정
        const m = str.match(/(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})/);
        if (m) {
            return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
        }
        return 0;
    }

    /**
     * 두 기기의 금고 데이터(stocks, scenarios, 설정)를 데이터 유실 없이 스마트 양방향 병합합니다.
     */
    function mergeVaultPayloads(localData, remoteData) {
        const loc = localData && typeof localData === 'object' ? localData : {};
        const rem = remoteData && typeof remoteData === 'object' ? remoteData : {};

        // 1) 보유 종목 병합: id 기준, 동일 id는 updatedAt 최신 우선 (동률 시 로컬 우선)
        const stockMap = new Map();
        const localStocks = Array.isArray(loc.stocks) ? loc.stocks : [];
        const remoteStocks = Array.isArray(rem.stocks) ? rem.stocks : [];

        remoteStocks.forEach((item) => {
            if (item && item.id) stockMap.set(String(item.id), item);
        });
        localStocks.forEach((item) => {
            if (!item || !item.id) return;
            const key = String(item.id);
            const prev = stockMap.get(key);
            if (!prev) {
                stockMap.set(key, item);
                return;
            }
            const locTs = parseTimestampForMerge(item.updatedAt);
            const remTs = parseTimestampForMerge(prev.updatedAt);
            // 로컬이 더 최신이거나 동률(0 포함)이면 로컬 항목 유지
            stockMap.set(key, locTs >= remTs ? item : prev);
        });

        // 2) 저장된 시나리오 병합: id 기준 합집합 (최대 30건)
        const scenarioMap = new Map();
        const localScenarios = Array.isArray(loc.scenarios) ? loc.scenarios : [];
        const remoteScenarios = Array.isArray(rem.scenarios) ? rem.scenarios : [];
        localScenarios.forEach((s) => {
            if (s && s.id) scenarioMap.set(String(s.id), s);
        });
        remoteScenarios.forEach((s) => {
            if (s && s.id && !scenarioMap.has(String(s.id))) {
                scenarioMap.set(String(s.id), s);
            }
        });
        const mergedScenarios = Array.from(scenarioMap.values()).slice(0, 30);

        return {
            version: 2,
            stocks: Array.from(stockMap.values()),
            scenarios: mergedScenarios,
            privacyMode: typeof loc.privacyMode === 'boolean' ? loc.privacyMode : Boolean(rem.privacyMode),
            fxRate: Number(loc.fxRate) > 0 ? Number(loc.fxRate) : (Number(rem.fxRate) > 0 ? Number(rem.fxRate) : 1400),
            fxDate: loc.fxDate || rem.fxDate || '',
            fxSource: loc.fxSource || rem.fxSource || 'default',
            fxProvider: loc.fxProvider || rem.fxProvider || '',
            stockSortMode: loc.stockSortMode || rem.stockSortMode || 'custom',
            lastSession: loc.lastSession || rem.lastSession || null
        };
    }

    /** Supabase REST 공통 요청 헬퍼 */
    async function supabaseFetch(path, options = {}) {
        const cfg = getSupabaseConfig();
        if (!cfg) {
            throw new Error('먼저 Supabase 프로젝트 URL과 Anon Key를 연결 설정에 입력하세요.');
        }
        const headers = Object.assign(
            {
                'apikey': cfg.anonKey,
                'Content-Type': 'application/json'
            },
            options.headers || {}
        );
        const resp = await fetch(`${cfg.url}${path}`, {
            method: options.method || 'GET',
            headers,
            body: options.body ? JSON.stringify(options.body) : undefined
        });

        const text = await resp.text();
        let data = null;
        try {
            data = text ? JSON.parse(text) : null;
        } catch (_e) {
            data = { message: text };
        }
        if (!resp.ok) {
            const msg = (data && (data.error_description || data.msg || data.message || data.error)) || `요청 오류 (${resp.status})`;
            throw new Error(msg);
        }
        return data;
    }

    /** 액세스 토큰 만료 임박 시 refresh_token으로 자동 갱신합니다. */
    async function ensureValidSession() {
        const sess = getStoredSession();
        if (!sess) {
            throw new Error('먼저 이메일 로그인을 진행하세요.');
        }
        const nowSec = Math.floor(Date.now() / 1000);
        if (sess.expires_at && sess.expires_at - 60 > nowSec) {
            return sess;
        }
        if (!sess.refresh_token) {
            saveStoredSession(null);
            throw new Error('로그인 세션이 만료되었습니다. 다시 로그인해 주세요.');
        }
        try {
            const refreshed = await supabaseFetch('/auth/v1/token?grant_type=refresh_token', {
                method: 'POST',
                body: { refresh_token: sess.refresh_token }
            });
            saveStoredSession(refreshed);
            return getStoredSession();
        } catch (_e) {
            saveStoredSession(null);
            updateSyncUI();
            throw new Error('로그인 세션이 만료되었습니다. 다시 로그인해 주세요.');
        }
    }

    /** 이메일 로그인 링크(매직링크) 발송 (redirect_to 명시로 localhost:3000 리다이렉트 원천 차단) */
    async function sendEmailOtp(email) {
        const cleanEmail = String(email || '').trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
            throw new Error('올바른 이메일 주소를 입력하세요.');
        }
        const redirectQs = `?redirect_to=${encodeURIComponent(AUTH_REDIRECT_URL)}`;
        try {
            await supabaseFetch(`/auth/v1/otp${redirectQs}`, {
                method: 'POST',
                body: { email: cleanEmail, create_user: true }
            });
        } catch (err) {
            const msg = String(err && err.message ? err.message : '').toLowerCase();
            if (msg.includes('signups not allowed') || msg.includes('signup') || msg.includes('disabled')) {
                try {
                    await supabaseFetch(`/auth/v1/otp${redirectQs}`, {
                        method: 'POST',
                        body: { email: cleanEmail, create_user: false }
                    });
                    return;
                } catch (_fallbackErr) {
                    throw new Error('등록되지 않은 이메일이거나 서버에서 신규 가입이 비활성화되어 있습니다. 기존 계정 이메일로 로그인하시거나 Supabase Authentication 설정에서 신규 가입 허용(Allow new users to sign up)을 켜 주세요.');
                }
            }
            throw err;
        }
    }

    /** 이메일 6자리 OTP 검증 후 로그인 세션 확보 */
    async function verifyEmailOtp(email, token) {
        const cleanEmail = String(email || '').trim();
        const cleanToken = String(token || '').replace(/\s+/g, '');
        if (!cleanEmail || cleanToken.length < 6) {
            throw new Error('이메일과 6자리 인증 코드를 정확히 입력하세요.');
        }
        let res;
        try {
            res = await supabaseFetch('/auth/v1/verify', {
                method: 'POST',
                body: { email: cleanEmail, token: cleanToken, type: 'email' }
            });
        } catch (_firstErr) {
            res = await supabaseFetch('/auth/v1/verify', {
                method: 'POST',
                body: { email: cleanEmail, token: cleanToken, type: 'signup' }
            });
        }
        saveStoredSession(res);
        return getStoredSession();
    }

    async function signInWithPassword(email, password) {
        const cleanEmail = String(email || '').trim();
        const pass = String(password || '');
        if (!cleanEmail || pass.length < 6) {
            throw new Error('이메일과 6자 이상의 로그인 비밀번호를 입력하세요.');
        }
        const res = await supabaseFetch('/auth/v1/token?grant_type=password', {
            method: 'POST',
            body: { email: cleanEmail, password: pass }
        });
        saveStoredSession(res);
        return getStoredSession();
    }

    async function signUpWithPassword(email, password) {
        const cleanEmail = String(email || '').trim();
        const pass = String(password || '');
        if (!cleanEmail || pass.length < 6) {
            throw new Error('이메일과 6자 이상의 로그인 비밀번호를 입력하세요.');
        }
        const redirectQs = `?redirect_to=${encodeURIComponent(AUTH_REDIRECT_URL)}`;
        const res = await supabaseFetch(`/auth/v1/signup${redirectQs}`, {
            method: 'POST',
            body: { email: cleanEmail, password: pass }
        });
        if (res && res.access_token) {
            saveStoredSession(res);
        }
        return res;
    }

    /**
     * 이메일 매직링크 / 가입 확인 링크 클릭 후 URL 해시(#access_token=...)로 돌아왔을 때
     * 자동으로 세션을 저장하고 주소창에서 민감 토큰을 즉시 제거합니다.
     */
    async function consumeAuthHashFromUrl() {
        if (typeof window === 'undefined' || !window.location || !window.location.hash) return false;
        const rawHash = window.location.hash.replace(/^#/, '');
        if (!rawHash || (!rawHash.includes('access_token=') && !rawHash.includes('error_description='))) {
            return false;
        }
        const params = new URLSearchParams(rawHash);
        const clearHash = () => {
            try {
                if (window.history && typeof window.history.replaceState === 'function') {
                    window.history.replaceState(null, '', window.location.pathname + window.location.search);
                }
            } catch (_e) { /* ignore */ }
        };

        const errDesc = params.get('error_description') || params.get('error');
        if (errDesc) {
            clearHash();
            winRef.openSyncModal('cloud');
            setModalNotice(`이메일 링크 인증 오류: ${errDesc} (다시 링크를 받거나 이메일·비밀번호로 로그인해 주세요.)`, 'error');
            return false;
        }

        const accessToken = params.get('access_token');
        if (!accessToken) return false;

        const refreshToken = params.get('refresh_token') || '';
        const expiresIn = Number(params.get('expires_in')) || 3600;
        clearHash();

        try {
            const userObj = await supabaseFetch('/auth/v1/user', {
                method: 'GET',
                headers: {
                    'Authorization': `Bearer ${accessToken}`
                }
            });
            saveStoredSession({
                access_token: accessToken,
                refresh_token: refreshToken,
                expires_in: expiresIn,
                user: {
                    id: userObj.id,
                    email: userObj.email || ''
                }
            });
            updateSyncUI();
            winRef.openSyncModal('cloud');
            setModalNotice('이메일 본인인증 로그인이 완료되었습니다! 아래 금고 암호화 비밀번호를 입력해 동기화를 시작하세요.', 'success');
            return true;
        } catch (err) {
            winRef.openSyncModal('cloud');
            setModalNotice(`이메일 링크 로그인 처리 중 오류: ${err.message}`, 'error');
            return false;
        }
    }

    /** 클라우드 DB에서 본인 암호화 금고 조회 */
    async function pullCloudVault(sess) {
        const rows = await supabaseFetch(
            `/rest/v1/user_encrypted_vaults?user_id=eq.${encodeURIComponent(sess.user.id)}&select=user_id,vault_version,ciphertext,iv,salt,kdf_iterations,updated_at`,
            {
                method: 'GET',
                headers: {
                    'Authorization': `Bearer ${sess.access_token}`
                }
            }
        );
        if (!Array.isArray(rows) || rows.length === 0) return null;
        return rows[0];
    }

    /** 로컬 금고 데이터를 기기 내에서 암호화해 클라우드 DB에 업서트 저장 */
    async function pushCloudVault(sess, plainObj, passphrase) {
        const bundle = await encryptVaultPayload(plainObj, passphrase, KDF_ITERATIONS);
        const body = {
            user_id: sess.user.id,
            vault_version: 1,
            ciphertext: bundle.ciphertext,
            iv: bundle.iv,
            salt: bundle.salt,
            kdf_iterations: bundle.iter
        };
        const rows = await supabaseFetch('/rest/v1/user_encrypted_vaults?on_conflict=user_id', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${sess.access_token}`,
                'Prefer': 'resolution=merge-duplicates,return=representation'
            },
            body
        });
        return Array.isArray(rows) && rows[0] ? rows[0] : body;
    }

    /**
     * 로그인된 계정으로 양방향 E2EE 동기화를 수행합니다.
     * - 원격 금고가 있으면 복호화 후 로컬과 스마트 병합 -> 로컬 적용 -> 재암호화 업로드
     * - 원격 금고가 아직 없으면 현재 로컬 금고를 암호화해 최초 업로드
     */
    async function syncNow(passphrase, { uploadOnly = false, preserveActiveInputs = false } = {}) {
        if (isSyncBusy) return null;
        isSyncBusy = true;
        updateSyncUI();

        try {
            const pass = String(passphrase || unlockedPassphrase || '');
            if (pass.length < 4) {
                throw new Error('금고 암호화 비밀번호(4자 이상)를 입력하세요.');
            }
            const sess = await ensureValidSession();
            const localVault = typeof window.__exportVaultForSync === 'function'
                ? window.__exportVaultForSync()
                : { stocks: [], scenarios: [] };

            let finalVault = localVault;
            let pulledCount = 0;

            if (!uploadOnly) {
                const remoteRow = await pullCloudVault(sess);
                if (remoteRow && remoteRow.ciphertext) {
                    const remotePlain = await decryptVaultPayload(remoteRow, pass);
                    finalVault = mergeVaultPayloads(localVault, remotePlain);
                    pulledCount = Array.isArray(remotePlain.stocks) ? remotePlain.stocks.length : 0;
                    if (typeof window.__applySyncedVault === 'function') {
                        await window.__applySyncedVault(finalVault, { preserveActiveInputs });
                    }
                }
            }

            const savedRow = await pushCloudVault(sess, finalVault, pass);
            unlockedPassphrase = pass;
            setLastSyncMeta({
                email: sess.user.email,
                at: savedRow.updated_at || new Date().toISOString(),
                stockCount: Array.isArray(finalVault.stocks) ? finalVault.stocks.length : 0
            });

            return {
                stockCount: Array.isArray(finalVault.stocks) ? finalVault.stocks.length : 0,
                scenarioCount: Array.isArray(finalVault.scenarios) ? finalVault.scenarios.length : 0,
                pulledCount
            };
        } finally {
            isSyncBusy = false;
            updateSyncUI();
        }
    }

    /** 로컬 금고 변경 시 잠금 해제된 로그인 세션이 있으면 입력 종료 후 자동 암호화 백업 (입력 중 포커스 보호) */
    function onLocalVaultChanged() {
        const cfg = getSupabaseConfig();
        const sess = getStoredSession();
        if (!cfg || !sess || !unlockedPassphrase) return;

        const scheduleDelaySync = (delayMs) => {
            if (autoSyncTimer) clearTimeout(autoSyncTimer);
            autoSyncTimer = setTimeout(() => {
                if (typeof document !== 'undefined' && document.activeElement) {
                    const tag = document.activeElement.tagName;
                    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
                        scheduleDelaySync(2000);
                        return;
                    }
                }
                syncNow(unlockedPassphrase, { uploadOnly: false, preserveActiveInputs: true }).catch((err) => {
                    console.warn('자동 클라우드 동기화 건너뜀:', err && err.message ? err.message : err);
                });
            }, delayMs);
        };
        scheduleDelaySync(1500);
    }

    /** 즉시 기기 간 암호화 이동: 암호화 코드(LRS1.xxxx) 생성 */
    async function exportEncryptedTransferCode(pin) {
        const localVault = typeof window.__exportVaultForSync === 'function'
            ? window.__exportVaultForSync()
            : { stocks: [], scenarios: [] };
        const bundle = await encryptVaultPayload(localVault, pin, KDF_ITERATIONS);
        return `${TRANSFER_PREFIX}${encodeUtf8Base64(JSON.stringify(bundle))}`;
    }

    /** 즉시 기기 간 암호화 이동: 코드 또는 .lrs 파일 텍스트 복호화 후 로컬과 병합 */
    async function importEncryptedTransferData(rawText, pin) {
        let text = String(rawText || '').trim();
        if (!text) {
            throw new Error('암호화 동기화 코드 또는 백업 파일을 입력하세요.');
        }
        let bundle;
        if (text.startsWith(TRANSFER_PREFIX)) {
            const jsonStr = decodeUtf8Base64(text.slice(TRANSFER_PREFIX.length));
            bundle = JSON.parse(jsonStr);
        } else {
            bundle = JSON.parse(text);
        }
        const incoming = await decryptVaultPayload(bundle, pin);
        const localVault = typeof window.__exportVaultForSync === 'function'
            ? window.__exportVaultForSync()
            : { stocks: [], scenarios: [] };
        const merged = mergeVaultPayloads(localVault, incoming);

        if (typeof window.__applySyncedVault === 'function') {
            await window.__applySyncedVault(merged);
        }
        return {
            addedOrMergedStocks: merged.stocks.length,
            addedOrMergedScenarios: merged.scenarios.length
        };
    }

    // =========================================================================
    // 모달 & UI 상태 제어 (DOM이 존재하는 브라우저/앱 환경 전용)
    // =========================================================================

    function setModalNotice(message, type = 'info') {
        const el = document.getElementById('syncModalNotice');
        if (!el) return;
        if (!message) {
            el.className = 'hidden';
            el.textContent = '';
            return;
        }
        const palette = {
            info: 'rounded-xl px-3.5 py-2.5 text-xs font-semibold bg-sky-50 border border-sky-200 text-sky-900',
            success: 'rounded-xl px-3.5 py-2.5 text-xs font-semibold bg-emerald-50 border border-emerald-200 text-emerald-900',
            error: 'rounded-xl px-3.5 py-2.5 text-xs font-semibold bg-rose-50 border border-rose-200 text-rose-800'
        };
        el.className = palette[type] || palette.info;
        el.textContent = message;
    }

    function formatSyncDateText(iso) {
        if (!iso) return '-';
        try {
            return new Date(iso).toLocaleString('ko-KR');
        } catch (_e) {
            return String(iso);
        }
    }

    function updateSyncUI() {
        if (typeof document === 'undefined') return;
        const cfg = getSupabaseConfig();
        const sess = getStoredSession();
        const meta = getLastSyncMeta();

        // 상단 헤더 동기화 버튼 배지·라벨 갱신
        const dotEl = document.getElementById('syncStatusDot');
        const btnLabelEl = document.getElementById('labelSyncBtn');
        if (dotEl && btnLabelEl) {
            if (isSyncBusy) {
                dotEl.className = 'w-2 h-2 rounded-full bg-amber-500 animate-pulse shrink-0';
                btnLabelEl.textContent = '동기화중';
            } else if (sess && unlockedPassphrase) {
                dotEl.className = 'w-2 h-2 rounded-full bg-emerald-500 shrink-0';
                btnLabelEl.textContent = '동기화됨';
            } else if (sess) {
                dotEl.className = 'w-2 h-2 rounded-full bg-amber-500 shrink-0';
                btnLabelEl.textContent = '잠금해제';
            } else {
                dotEl.className = 'w-2 h-2 rounded-full bg-slate-400 shrink-0';
                btnLabelEl.textContent = '동기화';
            }
        }

        // 설정 상태 뱃지
        const cfgBadge = document.getElementById('syncSupabaseStatusBadge');
        if (cfgBadge) {
            if (cfg) {
                cfgBadge.textContent = '서버 연결됨';
                cfgBadge.className = 'px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200 text-[10px] font-extrabold whitespace-nowrap';
            } else {
                cfgBadge.textContent = '서버 미설정';
                cfgBadge.className = 'px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-200 text-[10px] font-extrabold whitespace-nowrap';
            }
        }

        // 비로그인 vs 로그인 패널 전환
        const loggedOutBox = document.getElementById('syncCloudLoggedOutBox');
        const loggedInBox = document.getElementById('syncCloudLoggedInBox');
        const emailLabel = document.getElementById('syncLoggedInEmail');
        const lastSyncLabel = document.getElementById('syncLastSyncedText');
        const passStateBadge = document.getElementById('syncVaultPassStateBadge');

        if (loggedOutBox && loggedInBox) {
            if (sess) {
                loggedOutBox.classList.add('hidden');
                loggedInBox.classList.remove('hidden');
                if (emailLabel) emailLabel.textContent = sess.user.email || '로그인 계정';
                if (lastSyncLabel) {
                    lastSyncLabel.textContent = meta && meta.at
                        ? `최근 동기화: ${formatSyncDateText(meta.at)} (종목 ${meta.stockCount || 0}개)`
                        : '아직 이 기기에서 동기화를 실행하지 않았습니다.';
                }
                if (passStateBadge) {
                    if (unlockedPassphrase) {
                        passStateBadge.textContent = '자동 동기화 활성';
                        passStateBadge.className = 'px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200 text-[10px] font-extrabold whitespace-nowrap';
                    } else {
                        passStateBadge.textContent = '비밀번호 입력 필요';
                        passStateBadge.className = 'px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-200 text-[10px] font-extrabold whitespace-nowrap';
                    }
                }
            } else {
                loggedOutBox.classList.remove('hidden');
                loggedInBox.classList.add('hidden');
            }
        }
    }

    const winRef = typeof window !== 'undefined' ? window : {};

    winRef.switchSyncModalTab = function (tab) {
        currentModalTab = tab === 'transfer' ? 'transfer' : 'cloud';
        const btnCloud = document.getElementById('syncTabBtn-cloud');
        const btnTransfer = document.getElementById('syncTabBtn-transfer');
        const panelCloud = document.getElementById('syncPanel-cloud');
        const panelTransfer = document.getElementById('syncPanel-transfer');
        if (!btnCloud || !btnTransfer || !panelCloud || !panelTransfer) return;

        setModalNotice('', 'info');
        if (currentModalTab === 'cloud') {
            btnCloud.className = 'flex-1 py-2 px-3 rounded-lg text-xs font-extrabold bg-white text-indigo-700 shadow-xs transition-all whitespace-nowrap';
            btnTransfer.className = 'flex-1 py-2 px-3 rounded-lg text-xs font-bold text-slate-600 hover:text-slate-900 transition-all whitespace-nowrap';
            panelCloud.classList.remove('hidden');
            panelTransfer.classList.add('hidden');
        } else {
            btnTransfer.className = 'flex-1 py-2 px-3 rounded-lg text-xs font-extrabold bg-white text-emerald-700 shadow-xs transition-all whitespace-nowrap';
            btnCloud.className = 'flex-1 py-2 px-3 rounded-lg text-xs font-bold text-slate-600 hover:text-slate-900 transition-all whitespace-nowrap';
            panelTransfer.classList.remove('hidden');
            panelCloud.classList.add('hidden');
        }
    };

    winRef.switchCloudAuthMode = function (mode) {
        currentAuthMode = mode === 'password' ? 'password' : 'otp';
        const otpBtn = document.getElementById('authModeOtpBtn');
        const pwBtn = document.getElementById('authModePwBtn');
        const otpBox = document.getElementById('authOtpBox');
        const pwBox = document.getElementById('authPasswordBox');
        if (!otpBtn || !pwBtn || !otpBox || !pwBox) return;

        if (currentAuthMode === 'otp') {
            otpBtn.className = 'px-2.5 py-1 rounded-md text-[11px] font-extrabold bg-white text-slate-900 shadow-xs whitespace-nowrap';
            pwBtn.className = 'px-2.5 py-1 rounded-md text-[11px] font-semibold text-slate-600 whitespace-nowrap';
            otpBox.classList.remove('hidden');
            pwBox.classList.add('hidden');
        } else {
            pwBtn.className = 'px-2.5 py-1 rounded-md text-[11px] font-extrabold bg-white text-slate-900 shadow-xs whitespace-nowrap';
            otpBtn.className = 'px-2.5 py-1 rounded-md text-[11px] font-semibold text-slate-600 whitespace-nowrap';
            pwBox.classList.remove('hidden');
            otpBox.classList.add('hidden');
        }
    };

    winRef.openSyncModal = function (tab = 'cloud') {
        const modal = document.getElementById('syncModal');
        if (!modal) return;
        const cfg = getSupabaseConfig();
        const urlEl = document.getElementById('supabaseUrlInput');
        const keyEl = document.getElementById('supabaseAnonKeyInput');
        if (cfg && urlEl && !urlEl.value) urlEl.value = cfg.url;
        if (cfg && keyEl && !keyEl.value) keyEl.value = cfg.anonKey;

        setModalNotice('', 'info');
        winRef.switchSyncModalTab(tab);
        updateSyncUI();
        modal.classList.remove('hidden');
        if (typeof window !== 'undefined' && typeof window.__notifyModalOpened === 'function') {
            window.__notifyModalOpened('sync');
        }
    };

    winRef.closeSyncModal = function () {
        const modal = document.getElementById('syncModal');
        if (modal) modal.classList.add('hidden');
        if (typeof window !== 'undefined' && typeof window.__notifyModalClosed === 'function') {
            window.__notifyModalClosed();
        }
    };

    winRef.toggleSupabaseConfigBox = function () {
        const box = document.getElementById('supabaseConfigBox');
        if (box) box.classList.toggle('hidden');
    };

    winRef.saveSupabaseConfigFromUI = function () {
        try {
            const urlVal = document.getElementById('supabaseUrlInput')?.value || '';
            const keyVal = document.getElementById('supabaseAnonKeyInput')?.value || '';
            saveSupabaseConfig(urlVal, keyVal);
            updateSyncUI();
            setModalNotice('Supabase 클라우드 연결 설정이 저장되었습니다. 이제 이메일로 로그인하세요.', 'success');
            const box = document.getElementById('supabaseConfigBox');
            if (box) box.classList.add('hidden');
        } catch (err) {
            setModalNotice(err.message, 'error');
        }
    };

    winRef.clearSupabaseConfigFromUI = function () {
        clearSupabaseConfig();
        const urlEl = document.getElementById('supabaseUrlInput');
        const keyEl = document.getElementById('supabaseAnonKeyInput');
        if (urlEl) urlEl.value = '';
        if (keyEl) keyEl.value = '';
        updateSyncUI();
        setModalNotice('사용자 지정 설정을 지우고 기본 클라우드 서버 설정으로 복원했습니다.', 'info');
    };

    winRef.handleSendEmailOtp = async function () {
        const email = document.getElementById('syncAuthEmail')?.value || '';
        setModalNotice('이메일로 로그인 링크를 발송 중입니다...', 'info');
        try {
            await sendEmailOtp(email);
            setModalNotice('이메일로 로그인 링크가 발송되었습니다! 메일함의 "Sign in" 버튼을 누르면 바로 로그인됩니다.', 'success');
        } catch (err) {
            setModalNotice(err.message, 'error');
        }
    };

    winRef.handleVerifyEmailOtp = async function () {
        const email = document.getElementById('syncAuthEmail')?.value || '';
        const token = document.getElementById('syncAuthOtpCode')?.value || '';
        setModalNotice('인증 코드 확인 중입니다...', 'info');
        try {
            const sess = await verifyEmailOtp(email, token);
            updateSyncUI();
            setModalNotice(`${sess.user.email} 계정 인증이 완료되었습니다! 이제 금고 암호화 비밀번호를 입력해 동기화하세요.`, 'success');
        } catch (err) {
            setModalNotice(err.message, 'error');
        }
    };

    winRef.handlePasswordLogin = async function () {
        const email = document.getElementById('syncAuthEmail')?.value || '';
        const pw = document.getElementById('syncAuthPassword')?.value || '';
        setModalNotice('로그인 확인 중입니다...', 'info');
        try {
            const sess = await signInWithPassword(email, pw);
            updateSyncUI();
            setModalNotice(`${sess.user.email} 계정으로 로그인되었습니다.`, 'success');
        } catch (err) {
            setModalNotice(err.message, 'error');
        }
    };

    winRef.handlePasswordSignUp = async function () {
        const email = document.getElementById('syncAuthEmail')?.value || '';
        const pw = document.getElementById('syncAuthPassword')?.value || '';
        setModalNotice('회원가입 요청 중입니다...', 'info');
        try {
            const res = await signUpWithPassword(email, pw);
            updateSyncUI();
            if (res && res.access_token) {
                setModalNotice('가입 및 로그인이 완료되었습니다. 금고 암호화 비밀번호를 입력해 동기화하세요.', 'success');
            } else {
                setModalNotice('가입 인증 메일이 발송되었습니다! 메일의 "Confirm email address" 버튼을 1번 누른 뒤 로그인해 주세요.', 'success');
            }
        } catch (err) {
            setModalNotice(err.message, 'error');
        }
    };

    winRef.handleCloudSyncNow = async function () {
        const passInput = document.getElementById('syncVaultPassphraseInput');
        const pass = (passInput?.value || '') || unlockedPassphrase;
        setModalNotice('기기 내 AES-256-GCM 암복호화 및 양방향 동기화 중입니다...', 'info');
        try {
            const result = await syncNow(pass, { uploadOnly: false });
            if (passInput) passInput.value = '';
            const msg = result.stockCount === 0
                ? '동기화가 연결되었습니다(현재 종목 0개). 종목이 저장된 PC(맥북)에서도 같은 계정·같은 금고 비밀번호로 [지금 양방향 동기화]를 눌러 올린 뒤, 이 기기에서 다시 누르시면 PC 종목이 그대로 나타납니다!'
                : `양방향 동기화 완료! 보유 종목 ${result.stockCount}개 · 시나리오 ${result.scenarioCount}건이 클라우드와 안전하게 일치되었습니다.`;
            setModalNotice(msg, 'success');
        } catch (err) {
            setModalNotice(err.message, 'error');
        }
    };

    winRef.handleCloudUploadOverwrite = async function () {
        const passInput = document.getElementById('syncVaultPassphraseInput');
        const pass = (passInput?.value || '') || unlockedPassphrase;
        if (!window.confirm('현재 기기의 보유 종목·시나리오 데이터로 클라우드를 덮어쓸까요? (비밀번호를 새로 변경할 때도 사용합니다)')) {
            return;
        }
        setModalNotice('현재 기기 금고를 새 암호문으로 업로드 중입니다...', 'info');
        try {
            const result = await syncNow(pass, { uploadOnly: true });
            if (passInput) passInput.value = '';
            setModalNotice(
                `클라우드 덮어쓰기 완료! 보유 종목 ${result.stockCount}개 · 시나리오 ${result.scenarioCount}건이 저장되었습니다.`,
                'success'
            );
        } catch (err) {
            setModalNotice(err.message, 'error');
        }
    };

    winRef.handleCloudLogout = function () {
        unlockedPassphrase = '';
        saveStoredSession(null);
        updateSyncUI();
        setModalNotice('안전하게 로그아웃했습니다. 기기에 저장된 로컬 데이터는 유지됩니다.', 'info');
    };

    winRef.handleCopyTransferCode = async function () {
        const pin = document.getElementById('transferExportPin')?.value || '';
        const outEl = document.getElementById('transferExportOutput');
        try {
            const code = await exportEncryptedTransferCode(pin);
            if (outEl) {
                outEl.value = code;
                outEl.classList.remove('hidden');
            }
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(code);
                setModalNotice('AES-256-GCM 암호화 이동 코드가 클립보드에 복사되었습니다! 아이폰에 붙여넣고 같은 PIN으로 복호화하세요.', 'success');
            } else {
                setModalNotice('암호화 이동 코드가 생성되었습니다. 아래 상자의 코드를 복사해 다른 기기에 붙여넣으세요.', 'success');
            }
        } catch (err) {
            setModalNotice(err.message, 'error');
        }
    };

    winRef.handleDownloadTransferFile = async function () {
        const pin = document.getElementById('transferExportPin')?.value || '';
        try {
            const code = await exportEncryptedTransferCode(pin);
            const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
            a.href = url;
            a.download = `손실복구_암호화금고_${dateTag}.lrs`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
            setModalNotice('암호화 백업 파일(.lrs)이 저장되었습니다. AirDrop·카톡 나에게 보내기로 아이폰에 옮겨 열 수 있습니다.', 'success');
        } catch (err) {
            setModalNotice(err.message, 'error');
        }
    };

    winRef.handleImportTransferCode = async function () {
        const raw = document.getElementById('transferImportInput')?.value || '';
        const pin = document.getElementById('transferImportPin')?.value || '';
        try {
            const res = await importEncryptedTransferData(raw, pin);
            const inputEl = document.getElementById('transferImportInput');
            const pinEl = document.getElementById('transferImportPin');
            if (inputEl) inputEl.value = '';
            if (pinEl) pinEl.value = '';
            setModalNotice(`복호화 및 병합 완료! 현재 총 보유 종목 ${res.addedOrMergedStocks}개 · 시나리오 ${res.addedOrMergedScenarios}건`, 'success');
        } catch (err) {
            setModalNotice(err.message, 'error');
        }
    };

    winRef.handleImportTransferFile = async function (fileInputEl) {
        const file = fileInputEl && fileInputEl.files && fileInputEl.files[0];
        if (!file) return;
        const pin = document.getElementById('transferImportPin')?.value || '';
        try {
            const text = await file.text();
            const res = await importEncryptedTransferData(text, pin);
            const pinEl = document.getElementById('transferImportPin');
            if (pinEl) pinEl.value = '';
            setModalNotice(`백업 파일 복호화 및 병합 완료! 총 보유 종목 ${res.addedOrMergedStocks}개 · 시나리오 ${res.addedOrMergedScenarios}건`, 'success');
        } catch (err) {
            setModalNotice(err.message, 'error');
        } finally {
            fileInputEl.value = '';
        }
    };

    // 전역 API 노출
    const CloudSyncAPI = {
        AUTH_REDIRECT_URL,
        getSupabaseConfig,
        encryptVaultPayload,
        decryptVaultPayload,
        mergeVaultPayloads,
        syncNow,
        onLocalVaultChanged,
        exportEncryptedTransferCode,
        importEncryptedTransferData,
        consumeAuthHashFromUrl,
        updateSyncUI
    };

    if (typeof window !== 'undefined') {
        window.CloudSync = CloudSyncAPI;
        document.addEventListener('DOMContentLoaded', () => {
            updateSyncUI();
            consumeAuthHashFromUrl();
        });
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = CloudSyncAPI;
    }
})();
