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
    const LS_AUTH_STATE_KEY = 'lrs_auth_state_v1';
    const BIO_KEY_DB = 'lrs_bio_keystore_v1';
    const BIO_KEY_STORE = 'keys';
    const BIO_KEY_ID = 'bio_wrap_aes256';
    const TRANSFER_PREFIX = 'LRS1.';
    const KDF_ITERATIONS = 210000;
    const AUTH_REDIRECT_URL = 'https://goodmanj2h.github.io/loss-recovery-simulator/';

    // 금고 암호화 비밀번호는 보안을 위해 디스크에 평문 저장하지 않고 실행 중 메모리에만 유지합니다.
    let unlockedPassphrase = '';
    let autoSyncTimer = null;
    let isSyncBusy = false;
    let lastKnownRemoteUpdatedAt = '';
    let lastAutoPullCheckAt = 0;
    let lockGateDismissedForBoot = false;
    let lockGatePinBuffer = '';
    let lockGateMethod = 'auto';
    let lockGateRawPassOpen = false;
    let isPairingHashInProgress = false;
    let isLockGateBusy = false;
    let currentModalTab = 'cloud';
    let currentAuthMode = 'password';

    // 기기 로컬 암호화 금고와 동기화되는 인증/간편잠금 상태 (클라우드 업로드에는 절대 포함되지 않음)
    let persistedAuthState = {
        cloudSession: null,
        lastSyncMeta: null,
        pinUnlock: null,
        bioUnlock: null
    };
    let pinFailCount = 0;
    let pinLockedUntil = 0;
    let rawPassBoxOpen = false;
    let pairingCountdownTimer = null;
    let pairingExpiresAtMs = 0;
    let nativeBioState = {
        checked: false,
        available: false,
        biometryLabel: '',
        enrolled: false
    };
    let webBioAvailable = false;
    let bioSupportProbePromise = null;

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

    function cloneJsonSafe(obj) {
        try {
            return JSON.parse(JSON.stringify(obj));
        } catch (_e) {
            return null;
        }
    }

    function persistLocalAuthStateToVault() {
        const snapshot = {
            cloudSession: persistedAuthState.cloudSession || null,
            lastSyncMeta: persistedAuthState.lastSyncMeta || null,
            pinUnlock: persistedAuthState.pinUnlock || null,
            bioUnlock: persistedAuthState.bioUnlock || null
        };
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem(LS_AUTH_STATE_KEY, JSON.stringify(snapshot));
            }
        } catch (_e) { /* ignore */ }
        if (typeof window !== 'undefined' && typeof window.__saveLocalAuthState === 'function') {
            window.__saveLocalAuthState(cloneJsonSafe(snapshot));
        }
    }

    /** app.js가 기기 로컬 암호화 금고를 복호화한 직후 세션·PIN·생체인증 상태를 복원합니다. */
    function hydrateLocalAuthState(vaultAuthState) {
        let restored = (vaultAuthState && typeof vaultAuthState === 'object') ? cloneJsonSafe(vaultAuthState) : null;
        // 웹/Windows 기존 사용자 호환: localStorage 세션·인증상태가 있으면 마이그레이션
        if (!restored && typeof localStorage !== 'undefined') {
            try {
                const rawState = localStorage.getItem(LS_AUTH_STATE_KEY);
                if (rawState) {
                    restored = JSON.parse(rawState);
                } else {
                    const legacySessRaw = localStorage.getItem(LS_SESSION_KEY);
                    const legacyMetaRaw = localStorage.getItem(LS_LAST_SYNC_KEY);
                    if (legacySessRaw) {
                        restored = {
                            cloudSession: JSON.parse(legacySessRaw),
                            lastSyncMeta: legacyMetaRaw ? JSON.parse(legacyMetaRaw) : null,
                            pinUnlock: null,
                            bioUnlock: null
                        };
                    }
                }
            } catch (_e) { /* ignore */ }
        }
        if (restored && typeof restored === 'object') {
            persistedAuthState = {
                cloudSession: restored.cloudSession && restored.cloudSession.access_token ? restored.cloudSession : null,
                lastSyncMeta: restored.lastSyncMeta || null,
                pinUnlock: restored.pinUnlock || null,
                bioUnlock: restored.bioUnlock || null
            };
            if (persistedAuthState.lastSyncMeta && persistedAuthState.lastSyncMeta.remoteUpdatedAt) {
                lastKnownRemoteUpdatedAt = String(persistedAuthState.lastSyncMeta.remoteUpdatedAt);
            }
        }
        probeBiometricSupport().then(() => updateSyncUI());
        updateSyncUI();
    }

    /** Supabase Auth 세션 저장 및 조회 (로컬 암호화 금고 + localStorage 공용) */
    function getStoredSession() {
        if (persistedAuthState.cloudSession && persistedAuthState.cloudSession.access_token &&
            persistedAuthState.cloudSession.user && persistedAuthState.cloudSession.user.id) {
            return persistedAuthState.cloudSession;
        }
        try {
            if (typeof localStorage === 'undefined') return null;
            const raw = localStorage.getItem(LS_SESSION_KEY);
            if (!raw) return null;
            const sess = JSON.parse(raw);
            if (!sess || !sess.access_token || !sess.user || !sess.user.id) return null;
            persistedAuthState.cloudSession = sess;
            return sess;
        } catch (_e) {
            return null;
        }
    }

    function saveStoredSession(sessionObj) {
        try {
            if (!sessionObj) {
                persistedAuthState.cloudSession = null;
                if (typeof localStorage !== 'undefined') {
                    localStorage.removeItem(LS_SESSION_KEY);
                }
                persistLocalAuthStateToVault();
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
            persistedAuthState.cloudSession = normalized;
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem(LS_SESSION_KEY, JSON.stringify(normalized));
            }
            persistLocalAuthStateToVault();
        } catch (_e) { /* ignore */ }
    }

    function getLastSyncMeta() {
        if (persistedAuthState.lastSyncMeta) return persistedAuthState.lastSyncMeta;
        try {
            if (typeof localStorage === 'undefined') return null;
            const raw = localStorage.getItem(LS_LAST_SYNC_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch (_e) {
            return null;
        }
    }

    function setLastSyncMeta(meta) {
        persistedAuthState.lastSyncMeta = meta || null;
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem(LS_LAST_SYNC_KEY, JSON.stringify(meta));
            }
        } catch (_e) { /* ignore */ }
        persistLocalAuthStateToVault();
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

    /** 종목·시나리오 항목에서 밀리초 단위 최종 수정 시각을 추출합니다 (정밀 LWW 기준). */
    function getItemUpdatedMs(item) {
        if (!item || typeof item !== 'object') return 0;
        const ts = Number(item.updatedTs);
        if (Number.isFinite(ts) && ts > 0) return ts;
        const alt = Number(item.updatedAtMs);
        if (Number.isFinite(alt) && alt > 0) return alt;
        return parseTimestampForMerge(item.updatedAt || item.createdAt || item.savedAt);
    }

    /** 삭제 이력(Tombstone) 객체를 병합하고 90일 초과 항목은 정리합니다. */
    function mergeTombstoneMaps(localMap, remoteMap) {
        const merged = {};
        const cutoffMs = Date.now() - 90 * 24 * 60 * 60 * 1000;
        [remoteMap, localMap].forEach((src) => {
            if (!src || typeof src !== 'object' || Array.isArray(src)) return;
            Object.keys(src).forEach((k) => {
                const ts = Number(src[k]);
                if (!k || !Number.isFinite(ts) || ts <= cutoffMs) return;
                const key = String(k);
                merged[key] = Math.max(merged[key] || 0, ts);
            });
        });
        return merged;
    }

    /** 내용 비교용 정규화 다이제스트 생성 (savedAt 등 일시적 시각 필드 제외로 불필요한 재업로드 방지) */
    function stableVaultDigest(vaultObj) {
        const v = vaultObj && typeof vaultObj === 'object' ? vaultObj : {};
        const normSession = v.lastSession && typeof v.lastSession === 'object'
            ? Object.assign({}, v.lastSession, { savedAt: '' })
            : null;
        return JSON.stringify({
            stocks: Array.isArray(v.stocks) ? v.stocks : [],
            scenarios: Array.isArray(v.scenarios) ? v.scenarios : [],
            deletedStockIds: v.deletedStockIds || {},
            deletedScenarioIds: v.deletedScenarioIds || {},
            privacyMode: Boolean(v.privacyMode),
            fxRate: Number(v.fxRate) || 1400,
            fxDate: v.fxDate || '',
            fxSource: v.fxSource || 'default',
            fxProvider: v.fxProvider || '',
            stockSortMode: v.stockSortMode || 'custom',
            lastSession: normSession
        });
    }

    /**
     * 두 기기의 금고 데이터(stocks, scenarios, 삭제 이력, 설정)를
     * "수정·편집을 나중에 한 기기 100% 우선(Last-Write-Wins)" 규칙으로 스마트 양방향 병합합니다.
     */
    function mergeVaultPayloads(localData, remoteData) {
        const loc = localData && typeof localData === 'object' ? localData : {};
        const rem = remoteData && typeof remoteData === 'object' ? remoteData : {};
        const locVaultTs = Number(loc.vaultUpdatedAtMs) || 0;
        const remVaultTs = Number(rem.vaultUpdatedAtMs) || 0;
        const remoteNewerGlobal = remVaultTs > locVaultTs;

        // 1) 삭제 Tombstone 병합
        const mergedDeletedStocks = mergeTombstoneMaps(loc.deletedStockIds, rem.deletedStockIds);
        const mergedDeletedScenarios = mergeTombstoneMaps(loc.deletedScenarioIds, rem.deletedScenarioIds);

        // 2) 보유 종목 병합: id 기준 최신 updatedTs 우선 + 삭제 시각이 더 최신이면 제외
        const localStocks = Array.isArray(loc.stocks) ? loc.stocks : [];
        const remoteStocks = Array.isArray(rem.stocks) ? rem.stocks : [];
        const localStockMap = new Map();
        const remoteStockMap = new Map();
        localStocks.forEach((s) => { if (s && s.id) localStockMap.set(String(s.id), s); });
        remoteStocks.forEach((s) => { if (s && s.id) remoteStockMap.set(String(s.id), s); });

        // 순서 기준: 전역 수정 시각이 더 최신인 기기의 배열 순서를 우선 채택
        const primaryStocks = remoteNewerGlobal ? remoteStocks : localStocks;
        const secondaryStocks = remoteNewerGlobal ? localStocks : remoteStocks;
        const orderedStockIds = [];
        const seenStockIds = new Set();
        [primaryStocks, secondaryStocks].forEach((arr) => {
            arr.forEach((item) => {
                if (!item || !item.id) return;
                const k = String(item.id);
                if (!seenStockIds.has(k)) {
                    seenStockIds.add(k);
                    orderedStockIds.push(k);
                }
            });
        });

        const mergedStocks = [];
        orderedStockIds.forEach((idKey) => {
            const locItem = localStockMap.get(idKey);
            const remItem = remoteStockMap.get(idKey);
            let winner = null;
            if (locItem && remItem) {
                const locTs = getItemUpdatedMs(locItem);
                const remTs = getItemUpdatedMs(remItem);
                winner = remTs > locTs ? remItem : locItem;
            } else {
                winner = locItem || remItem;
            }
            if (!winner) return;

            const itemTs = getItemUpdatedMs(winner);
            const delTs = mergedDeletedStocks[idKey] || 0;
            if (delTs > itemTs) {
                // 삭제가 마지막 수정보다 이후라면 삭제 유지
                return;
            }
            if (delTs > 0 && itemTs >= delTs) {
                // 삭제 후 다시 편집/추가되었다면 부활 유지 및 tombstone 제거
                delete mergedDeletedStocks[idKey];
            }
            mergedStocks.push(winner);
        });

        // 3) 저장된 시나리오 병합: 동일하게 최신 수정 시각 + 삭제 Tombstone 적용 (최대 30건)
        const localScenarios = Array.isArray(loc.scenarios) ? loc.scenarios : [];
        const remoteScenarios = Array.isArray(rem.scenarios) ? rem.scenarios : [];
        const localScenMap = new Map();
        const remoteScenMap = new Map();
        localScenarios.forEach((s) => { if (s && s.id) localScenMap.set(String(s.id), s); });
        remoteScenarios.forEach((s) => { if (s && s.id) remoteScenMap.set(String(s.id), s); });

        const primaryScens = remoteNewerGlobal ? remoteScenarios : localScenarios;
        const secondaryScens = remoteNewerGlobal ? localScenarios : remoteScenarios;
        const orderedScenIds = [];
        const seenScenIds = new Set();
        [primaryScens, secondaryScens].forEach((arr) => {
            arr.forEach((s) => {
                if (!s || !s.id) return;
                const k = String(s.id);
                if (!seenScenIds.has(k)) {
                    seenScenIds.add(k);
                    orderedScenIds.push(k);
                }
            });
        });

        const mergedScenarios = [];
        orderedScenIds.forEach((idKey) => {
            const locItem = localScenMap.get(idKey);
            const remItem = remoteScenMap.get(idKey);
            let winner = null;
            if (locItem && remItem) {
                const locTs = getItemUpdatedMs(locItem);
                const remTs = getItemUpdatedMs(remItem);
                winner = remTs > locTs ? remItem : locItem;
            } else {
                winner = locItem || remItem;
            }
            if (!winner) return;

            const itemTs = getItemUpdatedMs(winner);
            const delTs = mergedDeletedScenarios[idKey] || 0;
            if (delTs > itemTs) return;
            if (delTs > 0 && itemTs >= delTs) {
                delete mergedDeletedScenarios[idKey];
            }
            mergedScenarios.push(winner);
        });

        const pickGlobal = (locVal, remVal, fallbackVal) => {
            if (remoteNewerGlobal && remVal !== undefined && remVal !== null && remVal !== '') return remVal;
            if (locVal !== undefined && locVal !== null && locVal !== '') return locVal;
            if (remVal !== undefined && remVal !== null && remVal !== '') return remVal;
            return fallbackVal;
        };

        const pickedPrivacy = remoteNewerGlobal
            ? (typeof rem.privacyMode === 'boolean' ? rem.privacyMode : Boolean(loc.privacyMode))
            : (typeof loc.privacyMode === 'boolean' ? loc.privacyMode : Boolean(rem.privacyMode));

        const pickedFx = remoteNewerGlobal
            ? (Number(rem.fxRate) > 0 ? Number(rem.fxRate) : (Number(loc.fxRate) > 0 ? Number(loc.fxRate) : 1400))
            : (Number(loc.fxRate) > 0 ? Number(loc.fxRate) : (Number(rem.fxRate) > 0 ? Number(rem.fxRate) : 1400));

        const locSessTs = getItemUpdatedMs(loc.lastSession);
        const remSessTs = getItemUpdatedMs(rem.lastSession);
        const pickedSession = (remoteNewerGlobal || remSessTs > locSessTs)
            ? (rem.lastSession || loc.lastSession || null)
            : (loc.lastSession || rem.lastSession || null);

        return {
            version: 2,
            stocks: mergedStocks,
            scenarios: mergedScenarios.slice(0, 30),
            deletedStockIds: mergedDeletedStocks,
            deletedScenarioIds: mergedDeletedScenarios,
            vaultUpdatedAtMs: Math.max(locVaultTs, remVaultTs),
            privacyMode: pickedPrivacy,
            fxRate: pickedFx,
            fxDate: pickGlobal(loc.fxDate, rem.fxDate, ''),
            fxSource: pickGlobal(loc.fxSource, rem.fxSource, 'default'),
            fxProvider: pickGlobal(loc.fxProvider, rem.fxProvider, ''),
            stockSortMode: pickGlobal(loc.stockSortMode, rem.stockSortMode, 'custom'),
            lastSession: pickedSession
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
            lockGateDismissedForBoot = true;
            updateSyncUI();
            winRef.openSyncModal('cloud');
            setModalNotice('이메일 본인인증 로그인이 완료되었습니다! 아래에서 6자리 PIN으로 시작하시면 다음부터 Face ID / PIN으로 자동 로그인됩니다.', 'success');
            return true;
        } catch (err) {
            winRef.openSyncModal('cloud');
            setModalNotice(`이메일 링크 로그인 처리 중 오류: ${err.message}`, 'error');
            return false;
        }
    }

    /** 클라우드 DB에서 본인 암호화 금고의 수정 시각(updated_at)만 경량 조회합니다. */
    async function pullCloudVaultMeta(sess) {
        const rows = await supabaseFetch(
            `/rest/v1/user_encrypted_vaults?user_id=eq.${encodeURIComponent(sess.user.id)}&select=updated_at`,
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
     * - 원격 금고가 있으면 복호화 후 "나중에 수정한 기기 우선(LWW)" 규칙으로 병합 -> 로컬 적용
     * - skipPushIfUnchanged가 켜져 있고 원격과 내용이 완전히 동일하면 불필요한 업로드를 건너뜁니다.
     */
    async function syncNow(passphrase, { uploadOnly = false, preserveActiveInputs = false, skipPushIfUnchanged = false } = {}) {
        if (isSyncBusy) return null;
        isSyncBusy = true;
        updateSyncUI();

        try {
            const pass = String(passphrase || unlockedPassphrase || '');
            if (pass.length < 4) {
                throw new Error('금고 암호화 비밀번호(또는 6자리 PIN)를 입력하세요.');
            }
            const sess = await ensureValidSession();
            const localVault = typeof window.__exportVaultForSync === 'function'
                ? window.__exportVaultForSync()
                : { stocks: [], scenarios: [] };

            let finalVault = localVault;
            let pulledCount = 0;
            let remotePlain = null;
            let remoteUpdatedAt = '';

            if (!uploadOnly) {
                const remoteRow = await pullCloudVault(sess);
                if (remoteRow && remoteRow.ciphertext) {
                    remoteUpdatedAt = String(remoteRow.updated_at || '');
                    remotePlain = await decryptVaultPayload(remoteRow, pass);
                    finalVault = mergeVaultPayloads(localVault, remotePlain);
                    pulledCount = Array.isArray(remotePlain.stocks) ? remotePlain.stocks.length : 0;
                    if (typeof window.__applySyncedVault === 'function') {
                        await window.__applySyncedVault(finalVault, { preserveActiveInputs });
                    }
                }
            }

            const needPush = uploadOnly || !remotePlain || !skipPushIfUnchanged ||
                (stableVaultDigest(finalVault) !== stableVaultDigest(remotePlain));

            let savedUpdatedAt = remoteUpdatedAt || new Date().toISOString();
            if (needPush) {
                const savedRow = await pushCloudVault(sess, finalVault, pass);
                if (savedRow && savedRow.updated_at) {
                    savedUpdatedAt = String(savedRow.updated_at);
                } else {
                    savedUpdatedAt = new Date().toISOString();
                }
            }

            unlockedPassphrase = pass;
            lastKnownRemoteUpdatedAt = savedUpdatedAt;
            setLastSyncMeta({
                email: sess.user.email,
                at: savedUpdatedAt,
                remoteUpdatedAt: savedUpdatedAt,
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

    /** 입력 포커스 중이 아닐 때 다른 기기의 변경사항이 있으면 자동으로 내려받아 반영합니다. */
    async function checkAndAutoPullIfChanged(reason = 'auto') {
        if (typeof document === 'undefined' || typeof navigator === 'undefined') return;
        if (navigator.onLine === false) return;
        const cfg = getSupabaseConfig();
        const sess = getStoredSession();
        if (!cfg || !sess || !unlockedPassphrase || isSyncBusy) return;

        const ae = document.activeElement;
        if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT')) {
            return;
        }

        const now = Date.now();
        if (reason === 'poll' && now - lastAutoPullCheckAt < 25000) return;
        if (reason !== 'unlock' && now - lastAutoPullCheckAt < 8000) return;
        lastAutoPullCheckAt = now;

        try {
            const validSess = await ensureValidSession();
            const meta = await pullCloudVaultMeta(validSess);
            const remoteAt = meta && meta.updated_at ? String(meta.updated_at) : '';
            if (remoteAt && remoteAt !== lastKnownRemoteUpdatedAt) {
                await syncNow(unlockedPassphrase, {
                    uploadOnly: false,
                    preserveActiveInputs: true,
                    skipPushIfUnchanged: true
                });
            }
        } catch (_err) {
            // 백그라운드 자동 확인 중 일시적 네트워크 오류는 조용히 무시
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
                syncNow(unlockedPassphrase, {
                    uploadOnly: false,
                    preserveActiveInputs: true,
                    skipPushIfUnchanged: true
                }).catch((err) => {
                    console.warn('자동 클라우드 동기화 건너뜀:', err && err.message ? err.message : err);
                });
            }, delayMs);
        };
        scheduleDelaySync(1200);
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
    // 간편 6자리 PIN · 생체인증(Touch ID / Face ID) · 1회용 보안 QR 페어링 엔진
    // =========================================================================

    function isPinConfigured() {
        const p = persistedAuthState.pinUnlock;
        return Boolean(p && p.ciphertext && p.iv && p.salt);
    }

    function hasMacNativeBioBridge() {
        return typeof window !== 'undefined' && Boolean(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.scenarioStore);
    }

    function isBioConfigured() {
        if (hasMacNativeBioBridge()) {
            return Boolean(nativeBioState.enrolled);
        }
        const b = persistedAuthState.bioUnlock;
        return Boolean(b && b.enabled && b.credId && b.iv && b.ciphertext);
    }

    function getBioLabel() {
        if (hasMacNativeBioBridge()) {
            return nativeBioState.biometryLabel || 'Touch ID';
        }
        if (typeof navigator !== 'undefined' && /iPhone|iPad|iPod/i.test(navigator.userAgent || '')) {
            return 'Face ID / Touch ID';
        }
        return '생체인증';
    }

    const pendingBioRequests = new Map();
    let bioReqSeq = 1;

    if (typeof window !== 'undefined') {
        window.__onNativeBioResult = function (payload) {
            if (!payload || !payload.reqId) return;
            const entry = pendingBioRequests.get(payload.reqId);
            if (!entry) return;
            pendingBioRequests.delete(payload.reqId);
            clearTimeout(entry.timer);
            entry.resolve(payload);
        };
    }

    function callNativeBioBridge(action, extra = {}) {
        return new Promise((resolve, reject) => {
            if (!hasMacNativeBioBridge()) {
                reject(new Error('네이티브 생체인증 브리지가 없습니다.'));
                return;
            }
            const reqId = `bio_${Date.now()}_${bioReqSeq++}`;
            const timer = setTimeout(() => {
                pendingBioRequests.delete(reqId);
                reject(new Error('생체인증 응답 시간이 초과되었습니다.'));
            }, 60000);
            pendingBioRequests.set(reqId, { resolve, reject, timer });
            try {
                window.webkit.messageHandlers.scenarioStore.postMessage(Object.assign({ action, reqId }, extra));
            } catch (err) {
                pendingBioRequests.delete(reqId);
                clearTimeout(timer);
                reject(err);
            }
        });
    }

    function getOrCreateWebBioKey() {
        return new Promise((resolve, reject) => {
            if (typeof indexedDB === 'undefined' || !getCryptoObj()) {
                reject(new Error('생체인증 보안 키 저장소(IndexedDB)를 사용할 수 없습니다.'));
                return;
            }
            const req = indexedDB.open(BIO_KEY_DB, 1);
            req.onupgradeneeded = () => {
                if (!req.result.objectStoreNames.contains(BIO_KEY_STORE)) {
                    req.result.createObjectStore(BIO_KEY_STORE);
                }
            };
            req.onerror = () => reject(req.error);
            req.onsuccess = async () => {
                const db = req.result;
                try {
                    const txRead = db.transaction(BIO_KEY_STORE, 'readonly');
                    const getReq = txRead.objectStore(BIO_KEY_STORE).get(BIO_KEY_ID);
                    getReq.onsuccess = async () => {
                        if (getReq.result) {
                            resolve(getReq.result);
                            return;
                        }
                        try {
                            const newKey = await getCryptoObj().subtle.generateKey(
                                { name: 'AES-GCM', length: 256 },
                                false, // 보안: JS에서 원본 키 바이트 추출 차단
                                ['encrypt', 'decrypt']
                            );
                            const txWrite = db.transaction(BIO_KEY_STORE, 'readwrite');
                            txWrite.objectStore(BIO_KEY_STORE).put(newKey, BIO_KEY_ID);
                            txWrite.oncomplete = () => resolve(newKey);
                            txWrite.onerror = () => reject(txWrite.error);
                        } catch (e) {
                            reject(e);
                        }
                    };
                    getReq.onerror = () => reject(getReq.error);
                } catch (e) {
                    reject(e);
                }
            };
        });
    }

    async function probeBiometricSupport() {
        if (bioSupportProbePromise) return bioSupportProbePromise;
        bioSupportProbePromise = (async () => {
            if (hasMacNativeBioBridge()) {
                try {
                    const res = await callNativeBioBridge('bioStatus');
                    nativeBioState = {
                        checked: true,
                        available: Boolean(res && res.available),
                        biometryLabel: (res && res.biometryLabel) || 'Touch ID',
                        enrolled: Boolean(res && res.enrolled)
                    };
                } catch (_e) {
                    nativeBioState = { checked: true, available: false, biometryLabel: 'Touch ID', enrolled: false };
                }
                return;
            }
            try {
                if (typeof window !== 'undefined' &&
                    window.isSecureContext &&
                    window.PublicKeyCredential &&
                    typeof window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function') {
                    webBioAvailable = await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
                } else {
                    webBioAvailable = false;
                }
            } catch (_e) {
                webBioAvailable = false;
            }
        })();
        try {
            await bioSupportProbePromise;
        } finally {
            bioSupportProbePromise = null;
        }
    }

    function isBiometricSupportedOnDevice() {
        if (hasMacNativeBioBridge()) return nativeBioState.available;
        return webBioAvailable;
    }

    /** 6자리 숫자 간편 PIN을 설정하고 금고 비밀번호를 PBKDF2 + AES-256-GCM으로 안전하게 래핑 보관합니다. */
    async function setupQuickPin(rawPin) {
        const pin = String(rawPin || '').replace(/\s+/g, '');
        if (!/^\d{6}$/.test(pin)) {
            throw new Error('간편 PIN은 정확히 6자리 숫자로 입력하세요.');
        }
        if (!unlockedPassphrase || unlockedPassphrase.length < 4) {
            throw new Error('먼저 금고 잠금을 해제한 뒤 간편 PIN을 설정하세요.');
        }
        const wrapped = await encryptVaultPayload({ pass: unlockedPassphrase }, `LRS-PIN-V1:${pin}`, KDF_ITERATIONS);
        persistedAuthState.pinUnlock = {
            v: 1,
            ciphertext: wrapped.ciphertext,
            iv: wrapped.iv,
            salt: wrapped.salt,
            iter: wrapped.iter
        };
        persistLocalAuthStateToVault();
        updateSyncUI();
        return true;
    }

    /** 6자리 간편 PIN으로 금고를 복호화하고 즉시 클라우드 동기화를 수행합니다 (5회 오류 시 30초 보호). */
    async function unlockWithQuickPin(rawPin) {
        const now = Date.now();
        if (pinLockedUntil > now) {
            const remainSec = Math.ceil((pinLockedUntil - now) / 1000);
            throw new Error(`PIN 입력 오류가 5회 누적되어 ${remainSec}초 후 다시 시도할 수 있습니다.`);
        }
        const pin = String(rawPin || '').replace(/\s+/g, '');
        if (!/^\d{6}$/.test(pin)) {
            throw new Error('6자리 숫자 PIN을 입력하세요.');
        }
        if (!isPinConfigured()) {
            throw new Error('이 기기에 설정된 6자리 PIN이 없습니다.');
        }
        try {
            const plain = await decryptVaultPayload(persistedAuthState.pinUnlock, `LRS-PIN-V1:${pin}`);
            if (!plain || !plain.pass) {
                throw new Error('PIN 복호화 데이터가 올바르지 않습니다.');
            }
            pinFailCount = 0;
            pinLockedUntil = 0;
            unlockedPassphrase = String(plain.pass);
            return await syncNow(unlockedPassphrase, { uploadOnly: false });
        } catch (err) {
            const msg = String(err && err.message ? err.message : '');
            if (msg.includes('일치하지') || msg.includes('올바르지')) {
                pinFailCount += 1;
                if (pinFailCount >= 5) {
                    pinFailCount = 0;
                    pinLockedUntil = Date.now() + 30000;
                    throw new Error('PIN이 5회 연속 틀려 보안을 위해 30초간 잠겼습니다.');
                }
                throw new Error(`6자리 PIN이 일치하지 않습니다. (${pinFailCount}/5회 오류)`);
            }
            throw err;
        }
    }

    function clearQuickPin() {
        persistedAuthState.pinUnlock = null;
        persistLocalAuthStateToVault();
        updateSyncUI();
    }

    /** Touch ID / Face ID 생체인증을 등록합니다. */
    async function enableBiometricUnlock() {
        if (!unlockedPassphrase || unlockedPassphrase.length < 4) {
            throw new Error('먼저 금고 잠금을 해제한 뒤 생체인증을 등록하세요.');
        }
        await probeBiometricSupport();
        if (!isBiometricSupportedOnDevice()) {
            throw new Error('현재 브라우저·기기에서는 생체인증(Touch ID / Face ID)을 지원하지 않습니다.');
        }

        if (hasMacNativeBioBridge()) {
            const res = await callNativeBioBridge('bioSave', {
                secretBase64: encodeUtf8Base64(unlockedPassphrase)
            });
            if (!res || !res.ok) {
                throw new Error((res && res.error) || 'Mac 생체인증 등록에 실패했습니다.');
            }
            nativeBioState.enrolled = true;
            if (res.biometryLabel) nativeBioState.biometryLabel = res.biometryLabel;
            persistedAuthState.bioUnlock = { enabled: true, mode: 'native-mac' };
            persistLocalAuthStateToVault();
            updateSyncUI();
            return nativeBioState.biometryLabel;
        }

        // 웹 / iPhone Safari PWA: WebAuthn 플랫폼 인증 + IndexedDB 비추출 키
        const cryptoObj = getCryptoObj();
        const sess = getStoredSession();
        const userLabel = (sess && sess.user && sess.user.email) || 'user@loss-recovery.local';
        const challenge = cryptoObj.getRandomValues(new Uint8Array(32));
        const userIdBytes = new TextEncoder().encode((sess && sess.user && sess.user.id) || 'lrs-user').slice(0, 64);

        const cred = await navigator.credentials.create({
            publicKey: {
                challenge,
                rp: { name: '손실복구 시뮬레이터' },
                user: {
                    id: userIdBytes,
                    name: userLabel,
                    displayName: userLabel
                },
                pubKeyCredParams: [
                    { alg: -7, type: 'public-key' },
                    { alg: -257, type: 'public-key' }
                ],
                authenticatorSelection: {
                    authenticatorAttachment: 'platform',
                    userVerification: 'required'
                },
                timeout: 60000,
                attestation: 'none'
            }
        });
        if (!cred || !cred.rawId) {
            throw new Error('생체인증 등록이 취소되었습니다.');
        }

        const key = await getOrCreateWebBioKey();
        const iv = cryptoObj.getRandomValues(new Uint8Array(12));
        const cipherBuf = await cryptoObj.subtle.encrypt(
            { name: 'AES-GCM', iv },
            key,
            new TextEncoder().encode(unlockedPassphrase)
        );
        persistedAuthState.bioUnlock = {
            enabled: true,
            mode: 'webauthn',
            credId: bytesToBase64(new Uint8Array(cred.rawId)),
            iv: bytesToBase64(iv),
            ciphertext: bytesToBase64(new Uint8Array(cipherBuf))
        };
        persistLocalAuthStateToVault();
        updateSyncUI();
        return getBioLabel();
    }

    /** 등록된 생체인증으로 금고를 즉시 잠금 해제하고 양방향 동기화합니다. */
    async function unlockWithBiometrics() {
        await probeBiometricSupport();
        if (hasMacNativeBioBridge()) {
            const res = await callNativeBioBridge('bioUnlock');
            if (!res || !res.ok || !res.secretBase64) {
                throw new Error((res && res.error) || '생체인증 해제에 실패했습니다.');
            }
            const secret = decodeUtf8Base64(res.secretBase64);
            if (!secret || secret.length < 4) {
                throw new Error('생체인증으로 복호화된 금고 비밀번호가 유효하지 않습니다.');
            }
            unlockedPassphrase = secret;
            return await syncNow(unlockedPassphrase, { uploadOnly: false });
        }

        const b = persistedAuthState.bioUnlock;
        if (!b || !b.enabled || !b.credId || !b.iv || !b.ciphertext) {
            throw new Error('이 기기에 등록된 생체인증 정보가 없습니다.');
        }
        const cryptoObj = getCryptoObj();
        const challenge = cryptoObj.getRandomValues(new Uint8Array(32));
        const assertion = await navigator.credentials.get({
            publicKey: {
                challenge,
                allowCredentials: [{
                    id: base64ToBytes(b.credId),
                    type: 'public-key',
                    transports: ['internal']
                }],
                userVerification: 'required',
                timeout: 60000
            }
        });
        if (!assertion) {
            throw new Error('생체인증 확인에 실패했습니다.');
        }
        const key = await getOrCreateWebBioKey();
        const plainBuf = await cryptoObj.subtle.decrypt(
            { name: 'AES-GCM', iv: base64ToBytes(b.iv) },
            key,
            base64ToBytes(b.ciphertext)
        );
        const secret = new TextDecoder().decode(plainBuf);
        if (!secret || secret.length < 4) {
            throw new Error('생체인증 복호화 데이터가 유효하지 않습니다.');
        }
        unlockedPassphrase = secret;
        return await syncNow(unlockedPassphrase, { uploadOnly: false });
    }

    async function disableBiometricUnlock() {
        if (hasMacNativeBioBridge()) {
            try {
                await callNativeBioBridge('bioClear');
            } catch (_e) { /* ignore */ }
            nativeBioState.enrolled = false;
        }
        persistedAuthState.bioUnlock = null;
        persistLocalAuthStateToVault();
        updateSyncUI();
    }

    async function sha256Hex(text) {
        const cryptoObj = getCryptoObj();
        if (!cryptoObj) throw new Error('Web Crypto API를 사용할 수 없습니다.');
        const buf = await cryptoObj.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
        return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    function generateSecureSixDigitCode() {
        const cryptoObj = getCryptoObj();
        const arr = new Uint32Array(1);
        const limit = 4294000000;
        let num = 0;
        do {
            cryptoObj.getRandomValues(arr);
            num = arr[0];
        } while (num >= limit);
        return String(num % 1000000).padStart(6, '0');
    }

    async function callDevicePairEndpoint(bodyPayload, authJwt = '') {
        const cfg = getSupabaseConfig();
        if (!cfg) {
            throw new Error('클라우드 서버 연결 설정을 확인할 수 없습니다.');
        }
        const headers = {
            'apikey': cfg.anonKey,
            'Content-Type': 'application/json'
        };
        if (authJwt) {
            headers['Authorization'] = `Bearer ${authJwt}`;
        }
        const resp = await fetch(`${cfg.url}/functions/v1/device-pair`, {
            method: 'POST',
            headers,
            body: JSON.stringify(bodyPayload)
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data || data.ok === false) {
            throw new Error((data && data.error) || `기기 연결 요청 오류 (${resp.status})`);
        }
        return data;
    }

    /** 1회용 보안 QR 코드 및 6자리 페어링 코드 생성 (기존 기기 세션 유지, 3분 만료) */
    async function createDevicePairing() {
        if (!unlockedPassphrase || unlockedPassphrase.length < 4) {
            throw new Error('먼저 현재 기기에서 금고 잠금을 해제한 뒤 연결 코드를 생성하세요.');
        }
        const sess = await ensureValidSession();
        const prep = await callDevicePairEndpoint({ action: 'prepare' }, sess.access_token);
        const code6 = generateSecureSixDigitCode();
        const pairSecret = {
            email: prep.email || sess.user.email,
            hashed_token: prep.hashed_token,
            passphrase: unlockedPassphrase,
            // PC에 설정된 6자리 PIN 래핑 봉투(PBKDF2+AES-GCM 암호문)도 함께 전달해 스마트폰 재설정 불필요화
            pinUnlock: persistedAuthState.pinUnlock || null
        };
        const encrypted = await encryptVaultPayload(pairSecret, `LRS-PAIR-KEY:${code6}`, KDF_ITERATIONS);
        const codeHash = await sha256Hex(`LRS-PAIR-ID:${code6}`);

        const stored = await callDevicePairEndpoint({
            action: 'store',
            code_hash: codeHash,
            ciphertext: encrypted.ciphertext,
            iv: encrypted.iv,
            salt: encrypted.salt,
            kdf_iterations: encrypted.iter
        }, sess.access_token);

        const pairUrl = `${AUTH_REDIRECT_URL}#pair=${code6}`;
        return {
            code6,
            pairUrl,
            expiresAt: stored.expires_at
        };
    }

    /** 6자리 코드(또는 QR 링크 해시)로 새 기기를 3초 만에 안전 연결하고 즉시 동기화합니다. */
    async function claimDevicePairing(rawCode6) {
        const code6 = String(rawCode6 || '').replace(/[^0-9]/g, '');
        if (code6.length !== 6) {
            throw new Error('6자리 숫자 연결 코드를 입력하세요.');
        }
        const codeHash = await sha256Hex(`LRS-PAIR-ID:${code6}`);
        const claimed = await callDevicePairEndpoint({ action: 'claim', code_hash: codeHash });
        const secret = await decryptVaultPayload(claimed, `LRS-PAIR-KEY:${code6}`);
        if (!secret || !secret.hashed_token || !secret.passphrase) {
            throw new Error('전달받은 연결 데이터가 올바르지 않습니다.');
        }

        // 새 기기 전용 독립 로그인 세션 발급 (기존 PC 세션 유지)
        const verifyRes = await supabaseFetch('/auth/v1/verify', {
            method: 'POST',
            body: {
                token_hash: secret.hashed_token,
                type: 'magiclink'
            }
        });
        saveStoredSession(verifyRes);
        let pinTransferred = false;
        if (secret.pinUnlock && typeof secret.pinUnlock === 'object' && secret.pinUnlock.ciphertext) {
            persistedAuthState.pinUnlock = secret.pinUnlock;
            persistLocalAuthStateToVault();
            pinTransferred = true;
        }
        unlockedPassphrase = String(secret.passphrase);
        lockGateDismissedForBoot = true;
        const syncResult = await syncNow(unlockedPassphrase, { uploadOnly: false });
        return {
            email: (verifyRes && verifyRes.user && verifyRes.user.email) || secret.email || '',
            stockCount: syncResult ? syncResult.stockCount : 0,
            scenarioCount: syncResult ? syncResult.scenarioCount : 0,
            pinTransferred
        };
    }

    /** QR 코드 스캔으로 `#pair=123456` URL 해시로 진입 시 자동 연결을 수행하고 주소창 흔적을 즉시 제거합니다. */
    async function consumePairingHashFromUrl() {
        if (typeof window === 'undefined' || !window.location || !window.location.hash) return false;
        const m = window.location.hash.match(/^#pair=(\d{6})$/);
        if (!m) return false;
        const code6 = m[1];
        isPairingHashInProgress = true;
        try {
            if (window.history && typeof window.history.replaceState === 'function') {
                window.history.replaceState(null, '', window.location.pathname + window.location.search);
            }
        } catch (_e) { /* ignore */ }

        winRef.openSyncModal('cloud');
        setModalNotice('PC QR 코드 확인 중... 스마트폰 자동 로그인 및 E2EE 동기화를 진행합니다.', 'info');
        // 앱 초기 금고 로드 완료 직후 병합되도록 짧게 대기
        await new Promise(resolve => setTimeout(resolve, 250));
        try {
            const res = await claimDevicePairing(code6);
            const pinNote = res.pinTransferred
                ? 'PC와 같은 6자리 PIN이 자동 등록되었습니다. 아래에서 Face ID/지문도 함께 켜 두실 수 있습니다.'
                : '아래에서 Face ID/지문이나 6자리 PIN을 등록해 두면 다음부터 바로 열립니다.';
            setModalNotice(
                `${res.email || '내 계정'} PC 연동 완료! 보유 종목 ${res.stockCount}개 · 시나리오 ${res.scenarioCount}건이 동기화되었습니다. ${pinNote}`,
                'success'
            );
            return true;
        } catch (err) {
            setModalNotice(`QR 연결 오류: ${err.message} (코드가 만료되었거나 이미 사용되었을 수 있습니다.)`, 'error');
            return false;
        } finally {
            isPairingHashInProgress = false;
            updateSyncUI();
        }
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

    /** 현재 실행 환경이 PC(Mac/Windows 데스크톱)인지 스마트폰인지 판별합니다 (QR 코드 PC 전용 노출용). */
    function isDesktopDevice() {
        if (hasMacNativeBioBridge()) return true;
        if (typeof window !== 'undefined' && window.desktopScenarioStore) return true;
        if (typeof navigator !== 'undefined') {
            const ua = String(navigator.userAgent || '');
            if (/Android|iPhone|iPad|iPod|Mobile|IEMobile|Opera Mini/i.test(ua)) {
                return false;
            }
        }
        if (typeof window !== 'undefined' && window.innerWidth && window.innerWidth < 768) {
            return false;
        }
        return true;
    }

    function setLockGateNotice(message, type = 'info') {
        const el = document.getElementById('lockGateNotice');
        if (!el) return;
        if (!message) {
            el.className = 'hidden';
            el.textContent = '';
            return;
        }
        const palette = {
            info: 'rounded-xl px-3 py-2 text-[11px] font-semibold bg-sky-500/15 border border-sky-400/30 text-sky-200 text-center',
            success: 'rounded-xl px-3 py-2 text-[11px] font-semibold bg-emerald-500/15 border border-emerald-400/30 text-emerald-200 text-center',
            error: 'rounded-xl px-3 py-2 text-[11px] font-semibold bg-rose-500/15 border border-rose-400/30 text-rose-200 text-center'
        };
        el.className = palette[type] || palette.info;
        el.textContent = message;
    }

    function shouldShowAppLockGate() {
        const sess = getStoredSession();
        if (!sess || unlockedPassphrase || lockGateDismissedForBoot || isPairingHashInProgress) {
            return false;
        }
        if (typeof window !== 'undefined' && window.location && window.location.hash) {
            const h = window.location.hash;
            if (h.includes('#pair=') || h.includes('access_token=')) {
                return false;
            }
        }
        return true;
    }

    function updateLockGatePinDots() {
        const wrap = document.getElementById('lockGatePinDots');
        if (!wrap) return;
        const dots = wrap.querySelectorAll('[data-pin-dot]');
        dots.forEach((dot, idx) => {
            if (idx < lockGatePinBuffer.length) {
                dot.className = 'w-3.5 h-3.5 rounded-full bg-emerald-400 border-2 border-emerald-400 scale-110 transition-all';
            } else {
                dot.className = 'w-3.5 h-3.5 rounded-full bg-slate-800 border-2 border-slate-600 transition-all';
            }
        });
    }

    function renderAppLockGate() {
        if (typeof document === 'undefined') return;
        const overlay = document.getElementById('appLockGateOverlay');
        if (!overlay) return;

        const show = shouldShowAppLockGate();
        overlay.classList.toggle('hidden', !show);
        if (!show) return;

        const sess = getStoredSession();
        const emailEl = document.getElementById('lockGateEmailText');
        if (emailEl && sess && sess.user) {
            emailEl.textContent = sess.user.email || '로그인 계정';
        }

        const hasBio = isBioConfigured() && isBiometricSupportedOnDevice();
        const hasPin = isPinConfigured();
        const bioLabel = getBioLabel();

        const switchEl = document.getElementById('lockGateMethodSwitch');
        const tabBio = document.getElementById('lockGateTabBio');
        const tabPin = document.getElementById('lockGateTabPin');
        const bioPanel = document.getElementById('lockGateBioPanel');
        const bioLabelEl = document.getElementById('lockGateBioLabel');
        const pinPanel = document.getElementById('lockGatePinPanel');
        const pinTitleEl = document.getElementById('lockGatePinTitle');
        const rawPassBox = document.getElementById('lockGateRawPassBox');
        const toggleRawBtn = document.getElementById('lockGateToggleRawBtn');

        let activeMethod = lockGateMethod;
        if (activeMethod === 'auto') {
            activeMethod = hasBio ? 'bio' : 'pin';
        }
        if (activeMethod === 'bio' && !hasBio) {
            activeMethod = 'pin';
        }

        if (switchEl) {
            switchEl.classList.toggle('hidden', !hasBio);
        }
        if (tabBio && tabPin) {
            tabBio.textContent = bioLabel;
            if (activeMethod === 'bio') {
                tabBio.className = 'py-2 px-2 rounded-lg text-xs font-extrabold bg-emerald-500 text-slate-950 shadow-xs transition-all whitespace-nowrap';
                tabPin.className = 'py-2 px-2 rounded-lg text-xs font-bold text-slate-300 hover:text-white transition-all whitespace-nowrap';
            } else {
                tabPin.className = 'py-2 px-2 rounded-lg text-xs font-extrabold bg-sky-500 text-slate-950 shadow-xs transition-all whitespace-nowrap';
                tabBio.className = 'py-2 px-2 rounded-lg text-xs font-bold text-slate-300 hover:text-white transition-all whitespace-nowrap';
            }
        }

        if (bioPanel) bioPanel.classList.toggle('hidden', activeMethod !== 'bio');
        if (pinPanel) pinPanel.classList.toggle('hidden', activeMethod !== 'pin');
        if (bioLabelEl) bioLabelEl.textContent = `${bioLabel}로 로그인`;
        if (pinTitleEl) {
            pinTitleEl.textContent = hasPin
                ? '6자리 PIN 코드를 입력하세요'
                : '최초 간편 로그인용 6자리 PIN을 설정하세요';
        }
        if (rawPassBox) rawPassBox.classList.toggle('hidden', !lockGateRawPassOpen);
        if (toggleRawBtn) {
            toggleRawBtn.textContent = lockGateRawPassOpen ? '기존 비밀번호 접기' : '기존 비밀번호로 열기';
        }
        updateLockGatePinDots();
    }

    function updateSyncUI() {
        if (typeof document === 'undefined') return;
        const cfg = getSupabaseConfig();
        const sess = getStoredSession();
        const meta = getLastSyncMeta();
        const isDesktop = isDesktopDevice();

        // PC 전용 상단 [폰 QR] 빠른 버튼 제어
        const headerPcQrBtn = document.getElementById('btnHeaderPcQr');
        if (headerPcQrBtn) {
            headerPcQrBtn.classList.toggle('hidden', !(isDesktop && sess && unlockedPassphrase));
        }
        // 모달 내부 QR 섹션도 PC에서만 표시
        const modalPcQrSection = document.getElementById('syncPcQrSection');
        if (modalPcQrSection) {
            modalPcQrSection.classList.toggle('hidden', !isDesktop);
        }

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
                        passStateBadge.textContent = '잠금 해제 필요';
                        passStateBadge.className = 'px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-200 text-[10px] font-extrabold whitespace-nowrap';
                    }
                }

                // 잠금 상태 vs 해제 완료 상태 UI 전환
                const quickUnlockBox = document.getElementById('syncQuickUnlockBox');
                const firstPinWrap = document.getElementById('syncFirstPinSetupWrap');
                const unlockedActionsBox = document.getElementById('syncUnlockedActionsBox');
                const unlockedBtnRow = document.getElementById('syncUnlockedBtnRow');
                const lockNowBtn = document.getElementById('btnSyncLockNow');
                const btnBioUnlock = document.getElementById('btnBioUnlockNow');
                const bioUnlockLabelEl = document.getElementById('bioUnlockBtnLabel');
                const pinUnlockWrap = document.getElementById('syncPinUnlockWrap');
                const rawPassToggleRow = document.getElementById('syncRawPassToggleRow');
                const rawPassToggleBtn = document.getElementById('syncRawPassToggleBtn');
                const rawPassWrap = document.getElementById('syncRawPassWrap');
                const bioStatusTextEl = document.getElementById('syncBioSetupStatus');
                const btnToggleBio = document.getElementById('btnToggleBiometric');
                const bioRowEl = document.getElementById('syncBioSetupRow');
                const pinStatusTextEl = document.getElementById('syncPinSetupStatus');
                const btnClearPin = document.getElementById('btnClearQuickPin');

                const hasBio = isBioConfigured() && isBiometricSupportedOnDevice();
                const hasPin = isPinConfigured();
                const bioLabel = getBioLabel();
                const isUnlocked = Boolean(unlockedPassphrase);

                if (quickUnlockBox) quickUnlockBox.classList.toggle('hidden', isUnlocked);
                if (unlockedActionsBox) unlockedActionsBox.classList.toggle('hidden', !isUnlocked);
                if (lockNowBtn) lockNowBtn.classList.toggle('hidden', !isUnlocked);

                if (!isUnlocked) {
                    const hasAnyQuick = hasBio || hasPin;
                    if (btnBioUnlock) {
                        btnBioUnlock.classList.toggle('hidden', !hasBio);
                        if (bioUnlockLabelEl) bioUnlockLabelEl.textContent = `${bioLabel}로 1초 로그인 & 동기화`;
                    }
                    if (pinUnlockWrap) pinUnlockWrap.classList.toggle('hidden', !hasPin);
                    if (firstPinWrap) firstPinWrap.classList.toggle('hidden', hasAnyQuick);
                    if (rawPassToggleRow) rawPassToggleRow.classList.remove('hidden');
                    if (rawPassToggleBtn) {
                        rawPassToggleBtn.textContent = hasAnyQuick
                            ? (rawPassBoxOpen ? '기존 금고 비밀번호 입력 접기 ▲' : '원본 금고 비밀번호로 직접 열기 ▾')
                            : (rawPassBoxOpen ? '기존 금고 비밀번호 입력 접기 ▲' : '기존에 쓰던 긴 금고 비밀번호가 있으신가요? 직접 입력 ▾');
                    }
                    if (rawPassWrap) rawPassWrap.classList.toggle('hidden', !rawPassBoxOpen);
                    if (unlockedBtnRow) unlockedBtnRow.classList.toggle('hidden', !rawPassBoxOpen);
                } else {
                    if (firstPinWrap) firstPinWrap.classList.add('hidden');
                    if (rawPassWrap) rawPassWrap.classList.add('hidden');
                    if (rawPassToggleRow) rawPassToggleRow.classList.add('hidden');
                    if (unlockedBtnRow) unlockedBtnRow.classList.remove('hidden');
                }

                if (bioRowEl) bioRowEl.classList.toggle('hidden', !isBiometricSupportedOnDevice());
                if (bioStatusTextEl && btnToggleBio) {
                    const bioEnrolled = isBioConfigured();
                    bioStatusTextEl.textContent = bioEnrolled ? `${bioLabel} 활성됨` : '미설정';
                    bioStatusTextEl.className = bioEnrolled
                        ? 'px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 text-[10px] font-bold whitespace-nowrap'
                        : 'px-2 py-0.5 rounded-full bg-slate-700 text-slate-300 text-[10px] font-bold whitespace-nowrap';
                    btnToggleBio.textContent = bioEnrolled ? `${bioLabel} 해제` : `${bioLabel} 등록`;
                    btnToggleBio.className = bioEnrolled
                        ? 'px-2.5 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/40 text-[11px] font-bold text-rose-200 whitespace-nowrap'
                        : 'px-2.5 py-1 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-[11px] font-extrabold text-slate-950 whitespace-nowrap';
                }
                if (pinStatusTextEl) {
                    pinStatusTextEl.textContent = hasPin ? '6자리 PIN 설정됨' : '미설정';
                    pinStatusTextEl.className = hasPin
                        ? 'px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 text-[10px] font-bold whitespace-nowrap'
                        : 'px-2 py-0.5 rounded-full bg-slate-700 text-slate-300 text-[10px] font-bold whitespace-nowrap';
                }
                if (btnClearPin) btnClearPin.classList.toggle('hidden', !hasPin);
            } else {
                loggedOutBox.classList.remove('hidden');
                loggedInBox.classList.add('hidden');
            }
        }
        renderAppLockGate();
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

        // 모달 열 때마다 고급 설정(Supabase Key)은 기본 접힘 상태로 정리
        const cfgBox = document.getElementById('supabaseConfigBox');
        if (cfgBox) cfgBox.classList.add('hidden');

        setModalNotice('', 'info');
        winRef.switchSyncModalTab(tab);
        probeBiometricSupport().then(() => updateSyncUI());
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

    winRef.handleLockVaultNow = function () {
        unlockedPassphrase = '';
        rawPassBoxOpen = false;
        lockGateDismissedForBoot = false;
        lockGatePinBuffer = '';
        lockGateRawPassOpen = false;
        lockGateMethod = 'auto';
        if (pairingCountdownTimer) {
            clearInterval(pairingCountdownTimer);
            pairingCountdownTimer = null;
        }
        const pairBox = document.getElementById('syncPairOutputBox');
        if (pairBox) pairBox.classList.add('hidden');
        winRef.closeSyncModal();
        setLockGateNotice('금고를 잠갔습니다. Face ID 또는 6자리 PIN으로 다시 로그인하세요.', 'info');
        updateSyncUI();
    };

    winRef.handleQuickFirstSetup = async function () {
        const pinEl = document.getElementById('syncFirstPinInput');
        const pin = String(pinEl?.value || '').replace(/\s+/g, '');
        if (!/^\d{6}$/.test(pin)) {
            setModalNotice('간편 잠금용 6자리 숫자 PIN을 입력해 주세요.', 'error');
            return;
        }
        setModalNotice('6자리 PIN으로 암호화 설정 및 클라우드 동기화 중입니다...', 'info');
        try {
            const res = await syncNow(pin, { uploadOnly: false, skipPushIfUnchanged: true });
            await setupQuickPin(pin);
            if (pinEl) pinEl.value = '';
            setModalNotice(
                `간편 PIN 설정 및 자동 동기화 완료! (보유 종목 ${res.stockCount}개 · 시나리오 ${res.scenarioCount}건) 이제 생체인증도 함께 등록하시면 1초 만에 열 수 있습니다.`,
                'success'
            );
        } catch (err) {
            const msg = String(err && err.message ? err.message : '');
            if (msg.includes('일치하지') || msg.includes('올바르지')) {
                rawPassBoxOpen = true;
                updateSyncUI();
                setModalNotice(
                    '이 계정은 이전에 설정한 별도의 긴 금고 비밀번호로 암호화되어 있습니다. 아래 입력창에 기존 금고 비밀번호를 1회 입력해 연 뒤 6자리 PIN·생체인증을 등록해 주세요.',
                    'error'
                );
                return;
            }
            setModalNotice(msg || '설정 중 오류가 발생했습니다.', 'error');
        }
    };

    winRef.handleCloudLogout = function () {
        if (!window.confirm('이 기기에서 계정 연결을 해제(로그아웃)할까요? 보안을 위해 잠그려면 [잠금] 버튼을 누르세요.')) {
            return;
        }
        unlockedPassphrase = '';
        rawPassBoxOpen = false;
        lockGateDismissedForBoot = false;
        lockGatePinBuffer = '';
        lockGateRawPassOpen = false;
        lockGateMethod = 'auto';
        lastKnownRemoteUpdatedAt = '';
        if (pairingCountdownTimer) {
            clearInterval(pairingCountdownTimer);
            pairingCountdownTimer = null;
        }
        const pairBox = document.getElementById('syncPairOutputBox');
        if (pairBox) pairBox.classList.add('hidden');
        saveStoredSession(null);
        updateSyncUI();
        setModalNotice('계정 연결이 해제되었습니다. 기기에 저장된 로컬 데이터는 유지됩니다.', 'info');
    };

    winRef.toggleSyncRawPassBox = function () {
        rawPassBoxOpen = !rawPassBoxOpen;
        updateSyncUI();
    };

    winRef.handlePinUnlockNow = async function () {
        const pinEl = document.getElementById('syncPinUnlockInput');
        const pin = pinEl?.value || '';
        setModalNotice('6자리 PIN 검증 및 E2EE 동기화 중입니다...', 'info');
        try {
            const res = await unlockWithQuickPin(pin);
            if (pinEl) pinEl.value = '';
            setModalNotice(`간편 PIN 잠금 해제 & 동기화 완료! 보유 종목 ${res.stockCount}개 · 시나리오 ${res.scenarioCount}건`, 'success');
        } catch (err) {
            if (pinEl) pinEl.value = '';
            setModalNotice(err.message, 'error');
        }
    };

    winRef.handleBioUnlockNow = async function () {
        setModalNotice(`${getBioLabel()} 본인 확인 중입니다...`, 'info');
        try {
            const res = await unlockWithBiometrics();
            setModalNotice(`${getBioLabel()} 잠금 해제 & 동기화 완료! 보유 종목 ${res.stockCount}개 · 시나리오 ${res.scenarioCount}건`, 'success');
        } catch (err) {
            setModalNotice(err.message, 'error');
        }
    };

    winRef.handleSaveQuickPin = async function () {
        const pinEl = document.getElementById('syncPinSetupInput');
        const pin = pinEl?.value || '';
        try {
            await setupQuickPin(pin);
            if (pinEl) pinEl.value = '';
            setModalNotice('6자리 간편 PIN이 안전하게 저장되었습니다! 다음부터 6자리 숫자만으로 잠금 해제됩니다.', 'success');
        } catch (err) {
            setModalNotice(err.message, 'error');
        }
    };

    winRef.handleClearQuickPin = function () {
        clearQuickPin();
        setModalNotice('6자리 간편 PIN 설정을 해제했습니다.', 'info');
    };

    winRef.handleToggleBiometric = async function () {
        if (isBioConfigured()) {
            await disableBiometricUnlock();
            setModalNotice(`${getBioLabel()} 간편 잠금 해제를 해제했습니다.`, 'info');
            return;
        }
        setModalNotice(`${getBioLabel()} 등록을 위해 본인 확인 중입니다...`, 'info');
        try {
            const label = await enableBiometricUnlock();
            setModalNotice(`${label} 간편 잠금 해제가 등록되었습니다! 다음부터 클릭 한 번으로 즉시 동기화됩니다.`, 'success');
        } catch (err) {
            setModalNotice(err.message, 'error');
        }
    };

    winRef.handleCreateDevicePairing = async function () {
        const outBox = document.getElementById('syncPairOutputBox');
        const qrWrap = document.getElementById('syncPairQrSvgWrap');
        const codeEl = document.getElementById('syncPairCodeDisplay');
        const countEl = document.getElementById('syncPairCountdownText');
        setModalNotice('1회용 E2EE 보안 QR · 6자리 연결 코드를 생성 중입니다...', 'info');
        try {
            const res = await createDevicePairing();
            if (codeEl) codeEl.textContent = `${res.code6.slice(0, 3)} ${res.code6.slice(3)}`;
            if (qrWrap) {
                if (typeof winRef.qrcode === 'function') {
                    const qr = winRef.qrcode(0, 'M');
                    qr.addData(res.pairUrl);
                    qr.make();
                    qrWrap.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
                    const svgEl = qrWrap.querySelector('svg');
                    if (svgEl) {
                        svgEl.classList.add('w-36', 'h-36', 'mx-auto', 'rounded-lg', 'bg-white');
                    }
                } else {
                    qrWrap.innerHTML = '<div class="text-[11px] text-slate-500">오른쪽 6자리 숫자를 새 기기에 입력하세요.</div>';
                }
            }
            if (outBox) outBox.classList.remove('hidden');

            if (pairingCountdownTimer) clearInterval(pairingCountdownTimer);
            pairingExpiresAtMs = res.expiresAt ? new Date(res.expiresAt).getTime() : (Date.now() + 180000);
            const updateCountdown = () => {
                if (!countEl) return;
                const diffSec = Math.max(0, Math.ceil((pairingExpiresAtMs - Date.now()) / 1000));
                if (diffSec <= 0) {
                    countEl.textContent = '코드가 만료되었습니다. [새 코드 발급]을 눌러 주세요.';
                    clearInterval(pairingCountdownTimer);
                    pairingCountdownTimer = null;
                    return;
                }
                const mm = Math.floor(diffSec / 60);
                const ss = String(diffSec % 60).padStart(2, '0');
                countEl.textContent = `1회 사용 후 즉시 파기 · 남은 시간 ${mm}:${ss}`;
            };
            updateCountdown();
            pairingCountdownTimer = setInterval(updateCountdown, 1000);
            setModalNotice('1회용 연결 QR 코드가 생성되었습니다! 스마트폰 카메라로 QR을 스캔하거나 6자리 숫자를 입력하세요.', 'success');
        } catch (err) {
            setModalNotice(err.message, 'error');
        }
    };

    winRef.handleClaimDevicePairing = async function () {
        const inputEl = document.getElementById('syncPairClaimCodeInput');
        const code = inputEl?.value || '';
        setModalNotice('6자리 연결 코드 복호화 및 계정 동기화 중입니다...', 'info');
        try {
            const res = await claimDevicePairing(code);
            if (inputEl) inputEl.value = '';
            const pinNote = res.pinTransferred
                ? 'PC와 같은 6자리 PIN이 자동 등록되었습니다.'
                : '아래에서 생체인증이나 6자리 PIN을 등록하면 더욱 편리합니다.';
            setModalNotice(
                `${res.email || '내 계정'} 즉시 연결 완료! 보유 종목 ${res.stockCount}개 · 시나리오 ${res.scenarioCount}건이 동기화되었습니다. ${pinNote}`,
                'success'
            );
        } catch (err) {
            setModalNotice(err.message, 'error');
        }
    };

    // =========================================================================
    // 앱 실행 잠금 게이트(Face ID / 6자리 PIN) & PC 전용 원클릭 QR 핸들러
    // =========================================================================

    winRef.switchLockGateMethod = function (mode) {
        lockGateMethod = mode === 'bio' ? 'bio' : 'pin';
        lockGatePinBuffer = '';
        setLockGateNotice('', 'info');
        renderAppLockGate();
    };

    async function submitLockGatePin() {
        if (isLockGateBusy || lockGatePinBuffer.length !== 6) return;
        const pin = lockGatePinBuffer;
        isLockGateBusy = true;
        setLockGateNotice(
            isPinConfigured() ? 'PIN 확인 및 최신 데이터 자동 동기화 중...' : '6자리 PIN 설정 및 자동 동기화 중...',
            'info'
        );
        try {
            if (isPinConfigured()) {
                await unlockWithQuickPin(pin);
            } else {
                await syncNow(pin, { uploadOnly: false, skipPushIfUnchanged: true });
                await setupQuickPin(pin);
            }
            lockGatePinBuffer = '';
            lockGateDismissedForBoot = true;
            setLockGateNotice('', 'info');
            updateSyncUI();
        } catch (err) {
            lockGatePinBuffer = '';
            updateLockGatePinDots();
            const msg = String(err && err.message ? err.message : '');
            if (!isPinConfigured() && (msg.includes('일치하지') || msg.includes('올바르지'))) {
                lockGateRawPassOpen = true;
                renderAppLockGate();
                setLockGateNotice('기존 긴 금고 비밀번호로 암호화된 계정입니다. 아래에 기존 비밀번호를 1회 입력해 주세요.', 'error');
            } else {
                setLockGateNotice(msg || 'PIN 확인에 실패했습니다.', 'error');
            }
        } finally {
            isLockGateBusy = false;
        }
    }

    winRef.pressLockGateDigit = function (digit) {
        if (isLockGateBusy) return;
        const clean = String(digit || '').replace(/[^0-9]/g, '');
        if (!clean || lockGatePinBuffer.length >= 6) return;
        lockGatePinBuffer += clean;
        updateLockGatePinDots();
        if (lockGatePinBuffer.length === 6) {
            submitLockGatePin();
        }
    };

    winRef.backspaceLockGatePin = function () {
        if (isLockGateBusy || lockGatePinBuffer.length === 0) return;
        lockGatePinBuffer = lockGatePinBuffer.slice(0, -1);
        updateLockGatePinDots();
    };

    winRef.clearLockGatePin = function () {
        if (isLockGateBusy) return;
        lockGatePinBuffer = '';
        updateLockGatePinDots();
    };

    winRef.handleLockGateBioUnlock = async function () {
        if (isLockGateBusy) return;
        isLockGateBusy = true;
        const bioBtn = document.getElementById('lockGateBioBtn');
        if (bioBtn) bioBtn.disabled = true;
        setLockGateNotice(`${getBioLabel()} 본인 확인 중입니다...`, 'info');
        try {
            await unlockWithBiometrics();
            lockGateDismissedForBoot = true;
            setLockGateNotice('', 'info');
            updateSyncUI();
        } catch (err) {
            setLockGateNotice(err && err.message ? err.message : '생체인증 확인에 실패했습니다.', 'error');
        } finally {
            isLockGateBusy = false;
            if (bioBtn) bioBtn.disabled = false;
        }
    };

    winRef.toggleLockGateRawPass = function () {
        lockGateRawPassOpen = !lockGateRawPassOpen;
        renderAppLockGate();
    };

    winRef.handleLockGateRawPassUnlock = async function () {
        if (isLockGateBusy) return;
        const inp = document.getElementById('lockGateRawPassInput');
        const pass = String(inp?.value || '');
        if (pass.length < 4) {
            setLockGateNotice('4자 이상의 기존 금고 비밀번호를 입력하세요.', 'error');
            return;
        }
        isLockGateBusy = true;
        setLockGateNotice('기존 금고 비밀번호 확인 및 동기화 중...', 'info');
        try {
            await syncNow(pass, { uploadOnly: false, skipPushIfUnchanged: true });
            if (inp) inp.value = '';
            lockGateRawPassOpen = false;
            lockGateDismissedForBoot = true;
            setLockGateNotice('', 'info');
            updateSyncUI();
        } catch (err) {
            setLockGateNotice(err && err.message ? err.message : '비밀번호가 일치하지 않습니다.', 'error');
        } finally {
            isLockGateBusy = false;
        }
    };

    winRef.dismissLockGateOffline = function () {
        lockGateDismissedForBoot = true;
        lockGatePinBuffer = '';
        setLockGateNotice('', 'info');
        renderAppLockGate();
    };

    /** PC 전용 상단 [폰 QR] 버튼: 동기화 창을 열고 1회용 QR 코드를 즉시 생성합니다. */
    winRef.openPcQrModal = async function () {
        if (!isDesktopDevice()) {
            winRef.openSyncModal('cloud');
            return;
        }
        winRef.openSyncModal('cloud');
        if (unlockedPassphrase) {
            await winRef.handleCreateDevicePairing();
            const qrSec = document.getElementById('syncPcQrSection');
            if (qrSec && typeof qrSec.scrollIntoView === 'function') {
                qrSec.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
        }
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
        hydrateLocalAuthState,
        setupQuickPin,
        unlockWithQuickPin,
        clearQuickPin,
        enableBiometricUnlock,
        unlockWithBiometrics,
        disableBiometricUnlock,
        createDevicePairing,
        claimDevicePairing,
        exportEncryptedTransferCode,
        importEncryptedTransferData,
        consumeAuthHashFromUrl,
        consumePairingHashFromUrl,
        updateSyncUI
    };

    if (typeof window !== 'undefined') {
        window.CloudSync = CloudSyncAPI;
        document.addEventListener('DOMContentLoaded', () => {
            if (window.location && window.location.hash && /^#pair=\d{6}$/.test(window.location.hash)) {
                isPairingHashInProgress = true;
            }
            probeBiometricSupport().then(() => updateSyncUI());
            updateSyncUI();
            consumeAuthHashFromUrl();
            consumePairingHashFromUrl();

            // 잠금 게이트가 열려 있을 때 PC 키보드 숫자로 6자리 PIN 바로 입력 지원
            document.addEventListener('keydown', (e) => {
                if (!shouldShowAppLockGate() || lockGateRawPassOpen) return;
                const bioPanel = document.getElementById('lockGateBioPanel');
                const bioVisible = bioPanel && !bioPanel.classList.contains('hidden');
                if (bioVisible) return;
                if (/^[0-9]$/.test(e.key)) {
                    e.preventDefault();
                    winRef.pressLockGateDigit(e.key);
                } else if (e.key === 'Backspace') {
                    e.preventDefault();
                    winRef.backspaceLockGatePin();
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    winRef.clearLockGatePin();
                }
            });

            // 6자리 PIN 잠금 해제 입력창: 6자리 숫자 완성 시 자동으로 잠금 해제 실행
            const pinUnlockEl = document.getElementById('syncPinUnlockInput');
            if (pinUnlockEl) {
                pinUnlockEl.addEventListener('input', () => {
                    const digits = pinUnlockEl.value.replace(/[^0-9]/g, '').slice(0, 6);
                    if (pinUnlockEl.value !== digits) pinUnlockEl.value = digits;
                    if (digits.length === 6) {
                        winRef.handlePinUnlockNow();
                    }
                });
            }
            const pinSetupEl = document.getElementById('syncPinSetupInput');
            if (pinSetupEl) {
                pinSetupEl.addEventListener('input', () => {
                    const digits = pinSetupEl.value.replace(/[^0-9]/g, '').slice(0, 6);
                    if (pinSetupEl.value !== digits) pinSetupEl.value = digits;
                });
            }
            const pairClaimEl = document.getElementById('syncPairClaimCodeInput');
            if (pairClaimEl) {
                pairClaimEl.addEventListener('input', () => {
                    const digits = pairClaimEl.value.replace(/[^0-9]/g, '').slice(0, 6);
                    if (pairClaimEl.value !== digits) pairClaimEl.value = digits;
                });
            }
            const firstPinEl = document.getElementById('syncFirstPinInput');
            if (firstPinEl) {
                firstPinEl.addEventListener('input', () => {
                    const digits = firstPinEl.value.replace(/[^0-9]/g, '').slice(0, 6);
                    if (firstPinEl.value !== digits) firstPinEl.value = digits;
                });
            }

            // 다른 기기에서 수정한 내용을 자동으로 내려받기 위한 포커스·복귀·주기적 경량 체크
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'visible') {
                    checkAndAutoPullIfChanged('visible');
                }
            });
            window.addEventListener('focus', () => checkAndAutoPullIfChanged('focus'));
            window.addEventListener('online', () => checkAndAutoPullIfChanged('online'));
            setInterval(() => {
                if (typeof document === 'undefined' || document.visibilityState === 'visible') {
                    checkAndAutoPullIfChanged('poll');
                }
            }, 30000);
        });
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = CloudSyncAPI;
    }
})();
