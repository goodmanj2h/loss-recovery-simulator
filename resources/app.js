/**
 * 손실복구 시뮬레이터 v2.0 핵심 스크립트
 * - 양방향 원금/손실률/손실금액/평가금액 계산 엔진
 * - 거래비용(수수료·세금) 반영 실질 복구 수익률 계산
 * - 5개 실전 전략 실험실 (평단가, 물타기, 복구 로드맵, 손절 vs 존버, 암호화 시나리오 보드)
 * - Apple CryptoKit AES-256-GCM 네이티브 저장소 브리지 (Base64 UTF-8 안전 통신)
 */

(function () {
    'use strict';

    // =========================================================================
    // 1. 전역 상태(State) 관리
    // =========================================================================
    const state = {
        currency: 'KRW',          // 'KRW' 또는 'USD'
        capitalMode: 'shares',    // 'shares' (기본: 평단가 × 수량) 또는 'direct' (원금 직접)
        holdings: [               // STEP 1 다중 종목 보유 내역 목록 (기본 1종목 빈 행)
            { id: 1, name: '', unitPrice: 0, shares: 0, curPrice: 0 }
        ],
        nextHoldingId: 2,         // 동적 종목 행 고유 ID 시퀀스
        unitPrice: 0,             // 단일 유효 종목 매수 평단가 (실험실·목표수익 연동용)
        shareCount: 0,            // 단일 유효 종목 보유 주식 수 (실험실·목표수익 연동용)
        capital: 0,               // 초기 투자 원금 (초기 빈 상태)
        lossPct: 0,               // 손실률 (%) 0 ~ 99.9
        feeEnabled: false,        // 매도 수수료·세금 반영 여부
        feePct: 0.20,             // 매도 비용률 (%)
        mainTab: 'simulator',     // 'simulator' | 'profit' | 'lab' | 'guide'
        labSubTab: 'avg',         // 'avg' | 'dca' | 'roadmap' | 'compare' | 'scenarios'
        dcaMode: 'amount',        // 'amount' | 'shares'
        roadmapPeriod: 'year',    // 'year' | 'month'
        scenarios: [],            // 저장된 시나리오 목록
        stocks: [],               // 저장된 내 보유 종목 포트폴리오 금고
        privacyMode: false,       // 금액 숨김(프라이버시) 모드 여부
        selectedStockIds: [],     // 다중 선택 합산 체크된 종목 ID 목록
        editingStockId: null,     // 현재 수정 중인 보유 종목 ID (null이면 신규 등록)
        activeLoadedStockId: null,// 물타기·실험실로 불러온 대상 종목 ID
        stockFormCurrency: 'KRW', // 종목 등록 폼 통화 ('KRW' | 'USD')
        stockFilterCurr: 'ALL',   // 종목 목록 통화 필터 ('ALL' | 'KRW' | 'USD')
        quickStockFilter: 'ALL',  // 빠른 선택 바 시장 필터 ('ALL' | 'KRW' | 'USD')
        stockSortMode: 'custom',  // 보유 종목 정렬 방식 ('custom' | 'costDesc' | 'costAsc' | 'nameAsc' | 'currency' | 'recent')
        stockSearchQuery: '',     // 종목 검색어
        stockTradeTab: 'add',     // 수정 도우미 탭 ('add' | 'sell')
        stocksReturnContext: 'manage', // 모달 닫기·저장 후 연동 컨텍스트
        vaultLoaded: false,       // 금고 초기 로드 완료 여부 (조기 덮어쓰기 방지)
        lastSession: null,        // 직전 작업 스냅샷
        deletedStockIds: {},      // 삭제된 종목 이력 Tombstone ({ id: deletedAtMs })
        deletedScenarioIds: {},   // 삭제된 시나리오 이력 Tombstone ({ id: deletedAtMs })
        vaultUpdatedAtMs: 0,      // 전역 설정·정렬 순서 등 최종 수정 시각 (ms)
        fxRate: 1400,             // 전역 기준 USD/KRW 환율 (자동 조회 또는 사용자 설정)
        fxDate: '',               // 환율 기준 날짜 (YYYY-MM-DD)
        fxSource: 'default',      // 'live' | 'manual' | 'cached' | 'default'
        fxProvider: '',           // 'npay-hana' | 'er-api' | 'frankfurter' | 'manual' | ''
        fxSimOpen: false,         // 손실복구 환율 변동 시뮬레이터 펼침 여부
        simBuyFxRate: 0,          // 손실복구 매수 당시 환율 (0이면 기준 환율 동일 적용)
        simCurFxRate: 0,          // 손실복구 현재 비교 환율 (0이면 기준 환율 동일 적용)
        profitFxSimOpen: false,   // 목표주가 매도 환율 시뮬레이터 펼침 여부
        profitBuyFxRate: 0,       // 목표주가 매수 당시 환율
        profitSellFxRate: 0,      // 목표주가 매도 예상 환율
        labBuyFxRate: 0,          // 전략 실험실(평단가·물타기) 연동 매수 환율
        localAuthState: null      // 기기 로컬 암호화 금고 전용 클라우드 세션·간편잠금 상태 (클라우드 업로드 제외)
    };

    // Chart.js 인스턴스 보관 (업데이트 시 재사용 또는 재생성)
    const charts = {
        simBar: null,
        simCurve: null,
        profitBar: null,
        profitLine: null,
        dca: null,
        roadmap: null,
        compare: null
    };

    // =========================================================================
    // 2. 유틸리티 & 포맷팅 함수 (원화/달러, 한글 단위, XSS 방지)
    // =========================================================================

    /** 숫자를 안전하게 파싱합니다 (콤마 제거, 잘못된 입력은 fallback 반환). */
    function parseCleanNumber(raw, fallback = 0) {
        if (typeof raw === 'number') {
            return Number.isFinite(raw) ? raw : fallback;
        }
        const cleaned = String(raw ?? '').replace(/[^0-9.\-]/g, '');
        const parsed = parseFloat(cleaned);
        return Number.isFinite(parsed) ? parsed : fallback;
    }

    /** 0 ~ max 범위로 숫자를 안전하게 제한합니다. */
    function clamp(val, min, max) {
        return Math.min(max, Math.max(min, val));
    }

    /** HTML 특수문자를 이스케이프하여 화면 표시 시 안전성을 보장합니다. */
    function escapeHTML(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    /** UTF-8 문자열을 Base64로 인코딩합니다 (한글 안전). */
    function encodeBase64Utf8(text) {
        const bytes = new TextEncoder().encode(text);
        let binary = '';
        for (let i = 0; i < bytes.length; i++) {
            binary += String.fromCharCode(bytes[i]);
        }
        return btoa(binary);
    }

    /** Base64 문자열을 UTF-8 문자열로 디코딩합니다 (한글 안전). */
    function decodeBase64Utf8(base64) {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return new TextDecoder().decode(bytes);
    }

    /**
     * 원화 금액을 읽기 쉬운 한국어 단위(조/억/만 원)로 요약 변환합니다.
     * 예: 125000000 -> "1억 2,500만 원"
     */
    function formatKoreanReadable(amount) {
        const abs = Math.abs(amount);
        const sign = amount < 0 ? '-' : '';
        if (abs < 10000) {
            return `${sign}${Math.round(abs).toLocaleString('ko-KR')}원`;
        }
        const totalMan = Math.round(abs / 10000);
        const jo = Math.floor(totalMan / 100000000);
        const eok = Math.floor((totalMan % 100000000) / 10000);
        const man = totalMan % 10000;
        const parts = [];
        if (jo > 0) parts.push(`${jo.toLocaleString('ko-KR')}조`);
        if (eok > 0) parts.push(`${eok.toLocaleString('ko-KR')}억`);
        if (man > 0) parts.push(`${man.toLocaleString('ko-KR')}만`);
        return `${sign}${parts.join(' ')} 원`;
    }

    /**
     * 입력 숫자를 반올림·누락 없이 정밀한 한국어 단위(조/억/만/일)로 변환합니다.
     * 예: 76907 -> "7만 6,907", 125003400 -> "1억 2,500만 3,400", 10000.5 -> "1만 0.5"
     */
    function formatExactKoreanNumber(num, maxDecimals = 4) {
        if (!Number.isFinite(num) || num <= 0) return '';
        const factor = Math.pow(10, maxDecimals);
        const rounded = Math.round(num * factor) / factor;
        const fixedStr = maxDecimals > 0 ? rounded.toFixed(maxDecimals) : String(Math.round(rounded));
        const [intRaw, fracRaw = ''] = fixedStr.split('.');
        const fracClean = fracRaw.replace(/0+$/, '');
        const decSuffix = fracClean ? `.${fracClean}` : '';

        const intVal = Number(intRaw);
        if (intVal === 0 && decSuffix) {
            return `0${decSuffix}`;
        }

        const jo = Math.floor(intVal / 1000000000000);
        const eok = Math.floor((intVal % 1000000000000) / 100000000);
        const man = Math.floor((intVal % 100000000) / 10000);
        const rem = intVal % 10000;

        const parts = [];
        if (jo > 0) parts.push(`${jo.toLocaleString('ko-KR')}조`);
        if (eok > 0) parts.push(`${eok.toLocaleString('ko-KR')}억`);
        if (man > 0) parts.push(`${man.toLocaleString('ko-KR')}만`);
        if (rem > 0) {
            parts.push(`${rem.toLocaleString('ko-KR')}${decSuffix}`);
        } else if (decSuffix) {
            parts.push(`0${decSuffix}`);
        }
        return parts.join(' ');
    }

    /** 입력란 유형('money' | 'shares' | 'fx' | 'pct' | 'rate')에 맞춰 실시간 한글 읽기 문자열을 생성합니다. */
    function formatReadableInputValue(num, kind = 'money', currencyOverride = null) {
        if (!Number.isFinite(num) || num <= 0) return '';
        if (state.privacyMode && (kind === 'money' || kind === 'shares' || kind === 'fx')) {
            return '••••';
        }
        if (kind === 'money') {
            const curr = currencyOverride || state.currency;
            const exact = formatExactKoreanNumber(num, 2);
            if (!exact) return '';
            if (curr === 'USD') {
                return /(조|억|만)$/.test(exact) ? `${exact} 달러` : `${exact}달러`;
            }
            return /(조|억|만)$/.test(exact) ? `${exact} 원` : `${exact}원`;
        }
        if (kind === 'shares') {
            const exact = formatExactKoreanNumber(num, 4);
            if (!exact) return '';
            return /(조|억|만)$/.test(exact) ? `${exact} 주` : `${exact}주`;
        }
        if (kind === 'fx') {
            const exact = formatExactKoreanNumber(num, 4);
            if (!exact) return '';
            const krwUnit = /(조|억|만)$/.test(exact) ? `${exact} 원` : `${exact}원`;
            return `1달러 = ${krwUnit}`;
        }
        if (kind === 'pct') {
            const pctText = num.toLocaleString('ko-KR', { maximumFractionDigits: 2 });
            const multText = Number((1 + num / 100).toFixed(2)).toLocaleString('ko-KR', { maximumFractionDigits: 2 });
            return `+${pctText}% (본전 대비 ${multText}배)`;
        }
        if (kind === 'rate') {
            const unitLabel = state.roadmapPeriod === 'month' ? '월' : '연';
            return `${unitLabel} ${num.toLocaleString('ko-KR', { maximumFractionDigits: 2 })}%`;
        }
        return formatExactKoreanNumber(num, 4);
    }

    /** 현재 선택된 통화(KRW / USD)에 맞춰 금액 문자열을 포맷팅합니다. (금액 숨김 모드 반영) */
    function formatMoney(amount, currencyOverride) {
        const curr = currencyOverride || state.currency;
        if (state.privacyMode) {
            return curr === 'USD' ? '$••••' : '••••원';
        }
        if (curr === 'USD') {
            const sign = amount < 0 ? '-' : '';
            const abs = Math.abs(amount);
            return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        }
        return formatKoreanReadable(amount);
    }

    /** 주식 수량 문자열을 반환합니다 (금액 숨김 모드 시 '••••주'). */
    function formatSharesText(count, maxDecimals = 2) {
        if (state.privacyMode) return '••••주';
        return `${Number(count).toLocaleString('ko-KR', { maximumFractionDigits: maxDecimals })}주`;
    }

    /** 입력창 내부에 표시할 숫자 문자열(콤마 포함)을 만듭니다. */
    function formatInputAmount(amount) {
        if (state.currency === 'USD') {
            return Number(amount.toFixed(2)).toLocaleString('en-US', { maximumFractionDigits: 2 });
        }
        return Math.round(amount).toLocaleString('ko-KR');
    }

    /** 0 이하일 때는 빈 문자열("")을 반환하여 사용자가 기존 '0'을 지우지 않고 바로 입력할 수 있게 합니다. */
    function formatInputAmountOrEmpty(amount) {
        return amount > 0 ? formatInputAmount(amount) : '';
    }

    /** 주식 수량 등을 천 단위 쉼표 포함 문자열로 포맷합니다 (0 이하는 빈 문자열). */
    function formatCountOrEmpty(count, maxDecimals = 4) {
        if (!(count > 0)) return '';
        return Number(count).toLocaleString('ko-KR', { maximumFractionDigits: maxDecimals });
    }

    /**
     * 입력 중인 input 요소에 커서 위치를 유지하면서 실시간으로 천 단위 쉼표(,)를 삽입합니다.
     * - 정수부는 3자리마다 쉼표를 넣고, 소수점('.') 입력 중 상태("12.", "12.05")도 그대로 보존합니다.
     */
    function formatLiveCommaInput(inputEl) {
        if (!inputEl) return;
        const raw = String(inputEl.value ?? '');
        const selStart = inputEl.selectionStart ?? raw.length;

        // 커서 앞쪽 문자열에서 유효 문자(숫자 및 첫 소수점) 개수를 세어 둡니다.
        let significantBeforeCursor = 0;
        let seenDotBefore = false;
        for (let i = 0; i < selStart; i++) {
            const ch = raw[i];
            if (ch >= '0' && ch <= '9') {
                significantBeforeCursor++;
            } else if (ch === '.' && !seenDotBefore) {
                significantBeforeCursor++;
                seenDotBefore = true;
            }
        }

        // 전체 문자열에서 숫자와 첫 번째 소수점만 남깁니다.
        let cleaned = '';
        let hasDot = false;
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];
            if (ch >= '0' && ch <= '9') {
                cleaned += ch;
            } else if (ch === '.' && !hasDot) {
                cleaned += '.';
                hasDot = true;
            }
        }

        if (cleaned === '') {
            if (inputEl.value !== '') inputEl.value = '';
            return;
        }

        const parts = cleaned.split('.');
        let intPart = parts[0];
        // 불필요한 앞자리 0 정리 ("007" -> "7", 단 "0"이나 "0."은 유지)
        if (intPart.length > 1) {
            intPart = intPart.replace(/^0+/, '') || '0';
        }
        const formattedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
        let fracPart = parts[1] ?? '';
        const maxDec = Number(inputEl.dataset.maxDecimals);
        if (Number.isInteger(maxDec) && maxDec >= 0 && fracPart.length > maxDec) {
            fracPart = fracPart.slice(0, maxDec);
        }
        const formatted = hasDot ? `${formattedInt}.${fracPart}` : formattedInt;

        if (inputEl.value === formatted) return;
        inputEl.value = formatted;

        // 저장해 둔 유효 문자 개수에 맞춰 새 커서 위치를 정확히 복원합니다.
        let newPos = 0;
        let count = 0;
        while (newPos < formatted.length && count < significantBeforeCursor) {
            if (formatted[newPos] !== ',') {
                count++;
            }
            newPos++;
        }
        if (document.activeElement === inputEl && typeof inputEl.setSelectionRange === 'function') {
            try {
                inputEl.setSelectionRange(newPos, newPos);
            } catch (_e) { /* iOS/브라우저 커서 설정 미지원 타입 무시 */ }
        }
    }

    /** 주가/단가 포맷팅 (원화는 소수 없이, 달러는 소수 2자리; 금액 숨김 모드 반영). */
    function formatUnitPrice(price, currencyOverride) {
        const curr = currencyOverride || state.currency;
        if (state.privacyMode) {
            return curr === 'USD' ? '$••••' : '••••원';
        }
        if (curr === 'USD') {
            return `$${price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        }
        return `${Math.round(price).toLocaleString('ko-KR')}원`;
    }

    /** 환율 숫자를 소수점 넷째 자리까지 정밀 반올림합니다 (예: 1387.4525). */
    function roundFxRate(val) {
        const n = Number(val);
        return Number.isFinite(n) && n > 0 ? Math.round(n * 10000) / 10000 : 0;
    }

    /** 입력란에 표시할 환율 문자열을 반환합니다 (콤마 포함, 소수 최대 4자리). */
    function formatFxRateInput(val) {
        const r = roundFxRate(val);
        return r > 0 ? r.toLocaleString('ko-KR', { maximumFractionDigits: 4 }) : '';
    }

    /** 배지·요약 줄에 표시할 환율 라벨을 반환합니다 (예: 1,387.4525원; 금액 숨김 모드 반영). */
    function formatFxRateLabel(val) {
        if (state.privacyMode) return '••••원';
        const r = roundFxRate(val);
        return `${r.toLocaleString('ko-KR', { maximumFractionDigits: 4 })}원`;
    }

    /**
     * 원화 금액을 소액 구간(1,000만 원 미만)에서는 원 단위까지 정밀 표기하고,
     * 1,000만 원 이상은 읽기 쉬운 만/억 단위로 표기합니다 (금액 숨김 모드 반영).
     */
    function formatPreciseKrw(amount) {
        if (state.privacyMode) return '••••원';
        if (!Number.isFinite(amount)) return '0원';
        const sign = amount < 0 ? '-' : '';
        const abs = Math.round(Math.abs(amount));
        if (abs === 0) return '0원';
        if (abs < 10000000) {
            return `${sign}${formatExactKoreanNumber(abs, 0)}원`;
        }
        return `${sign}${formatKoreanReadable(abs)}`;
    }

    /**
     * 미국주식(USD) 초기 원금의 매입 환율 기준 원화 원금 vs 현재(또는 비교) 환율 기준 원화 원금 및 환차손익을 계산합니다.
     */
    function calcUsdCapitalFxBridge(usdCapital, buyFxRate, curFxRate) {
        const cap = Math.max(0, Number(usdCapital) || 0);
        const effectiveCurFx = roundFxRate(Number(curFxRate) > 0 ? Number(curFxRate) : getActiveFxRate());
        const hasBuyFx = Number(buyFxRate) > 0;
        const effectiveBuyFx = hasBuyFx ? roundFxRate(buyFxRate) : effectiveCurFx;
        const krwBuyCapital = Math.round(cap * effectiveBuyFx);
        const krwCurCapital = Math.round(cap * effectiveCurFx);
        const krwFxDiff = krwCurCapital - krwBuyCapital;
        const krwFxDiffPct = effectiveBuyFx > 0 ? ((effectiveCurFx - effectiveBuyFx) / effectiveBuyFx) * 100 : 0;
        return {
            usdCapital: cap,
            hasBuyFx,
            effectiveBuyFx,
            effectiveCurFx,
            krwBuyCapital,
            krwCurCapital,
            krwFxDiff,
            krwFxDiffPct
        };
    }

    /**
     * USD 초기 원금의 매입 환율 기준 vs 현재 환율 기준 원화 비교 HTML 조각을 생성합니다.
     * - 모든 금액·퍼센트·괄호 토큰은 `.fx-chunk`(white-space: nowrap)로 감싸 괄호나 숫자 중간이 끊어지지 않고 의미 경계에서만 줄바꿈됩니다.
     */
    function buildUsdCapitalFxHtml(usdCapital, buyFxRate, curFxRate, options = {}) {
        const {
            theme = 'light',
            curLabel = '현재환율',
            compact = false,
            layout = null,
            align = 'left',
            showPromptWhenNoBuyFx = false
        } = options;
        const resolvedLayout = layout || (compact ? 'inline' : 'stacked');
        const alignClass = align === 'right' ? ' fx-group-right' : '';
        const bridge = calcUsdCapitalFxBridge(usdCapital, buyFxRate, curFxRate);
        const safeCurLabel = escapeHTML(curLabel);
        const safeShortCurLabel = escapeHTML(String(curLabel).replace('환율', ''));

        const colors = theme === 'dark'
            ? {
                base: 'text-sky-200',
                strong: 'text-white',
                muted: 'text-slate-300',
                gain: 'text-emerald-300',
                loss: 'text-rose-300',
                flat: 'text-slate-300'
            }
            : {
                base: 'text-slate-600',
                strong: 'text-slate-900',
                muted: 'text-slate-500',
                gain: 'text-emerald-700',
                loss: 'text-rose-600',
                flat: 'text-slate-600'
            };

        const curKrwText = escapeHTML(formatPreciseKrw(bridge.krwCurCapital));
        const curFxText = escapeHTML(formatFxRateLabel(bridge.effectiveCurFx));

        if (!bridge.hasBuyFx) {
            if (resolvedLayout === 'card') {
                return `<div class="fx-group${alignClass} ${colors.base}"><span class="fx-chunk">${safeCurLabel}</span><span class="fx-chunk"><strong class="${colors.strong}">${curKrwText}</strong></span></div>`;
            }
            const promptHtml = showPromptWhenNoBuyFx
                ? `<span class="fx-chunk ${colors.muted}">· 매입 환율 입력 시 환차 표시</span>`
                : '';
            return `<div class="fx-group${alignClass} ${colors.base}"><span class="fx-chunk">${safeCurLabel} 원금 <strong class="${colors.strong}">${curKrwText}</strong></span><span class="fx-chunk ${colors.muted}">(1 USD = ${curFxText})</span>${promptHtml}</div>`;
        }

        const diffSign = bridge.krwFxDiff > 0 ? '+' : (bridge.krwFxDiff < 0 ? '-' : '');
        const pctSign = bridge.krwFxDiffPct > 0 ? '+' : '';
        const diffColor = bridge.krwFxDiff > 0 ? colors.gain : (bridge.krwFxDiff < 0 ? colors.loss : colors.flat);
        const diffLabel = bridge.krwFxDiff > 0 ? '환차익' : (bridge.krwFxDiff < 0 ? '환차손' : '환율 동일');
        const buyKrwText = escapeHTML(formatPreciseKrw(bridge.krwBuyCapital));
        const diffKrwText = escapeHTML(formatPreciseKrw(Math.abs(bridge.krwFxDiff)));
        const buyFxText = escapeHTML(formatFxRateLabel(bridge.effectiveBuyFx));
        const pctText = bridge.krwFxDiffPct.toFixed(1);

        if (resolvedLayout === 'card') {
            return `
                <div class="fx-stack ${colors.base}">
                    <div class="fx-group${alignClass}"><span class="fx-chunk">매입 <strong class="${colors.strong}">${buyKrwText}</strong></span></div>
                    <div class="fx-group${alignClass}"><span class="fx-chunk">→ ${safeShortCurLabel} <strong class="${colors.strong}">${curKrwText}</strong></span></div>
                    <div class="fx-group${alignClass}"><span class="fx-chunk"><strong class="${diffColor}">${diffLabel} ${diffSign}${diffKrwText}</strong></span><span class="fx-chunk ${diffColor}">(${pctSign}${pctText}%)</span></div>
                </div>
            `;
        }

        if (resolvedLayout === 'inline') {
            return `
                <div class="fx-group${alignClass} ${colors.base}">
                    <span class="fx-chunk">매입 <strong class="${colors.strong}">${buyKrwText}</strong></span>
                    <span class="fx-chunk">→ ${safeCurLabel} <strong class="${colors.strong}">${curKrwText}</strong></span>
                    <span class="fx-chunk"><strong class="${diffColor}">${diffLabel} ${diffSign}${diffKrwText}</strong><span class="${diffColor}">(${pctSign}${pctText}%)</span></span>
                </div>
            `;
        }

        return `
            <div class="fx-stack ${colors.base}">
                <div class="fx-group${alignClass}">
                    <span class="fx-chunk">매입 원금 <strong class="${colors.strong}">${buyKrwText}</strong><span class="${colors.muted}">(${buyFxText})</span></span>
                    <span class="fx-chunk">→ ${safeCurLabel} <strong class="${colors.strong}">${curKrwText}</strong><span class="${colors.muted}">(${curFxText})</span></span>
                </div>
                <div class="fx-group${alignClass}">
                    <span class="fx-chunk">환율 차이</span>
                    <span class="fx-chunk"><strong class="${diffColor}">${diffSign}${diffKrwText}</strong><strong class="${diffColor}">(${pctSign}${pctText}% · ${diffLabel})</strong></span>
                </div>
            </div>
        `;
    }

    /** 통화·종목명에 따라 매도 수수료·거래세 프리셋(국내주식 0.20%, 미국주식 0.25%, 국내ETF 0.015%)을 판별합니다. */
    function detectStockFeePreset(currency = 'KRW', name = '') {
        const curr = currency === 'USD' ? 'USD' : 'KRW';
        if (curr === 'USD') {
            return { feePct: 0.25, usTaxEnabled: true, kind: 'us_stock', label: '미국주식 0.25%' };
        }
        const cleanName = String(name || '').trim();
        const etfRe = /(^|\s)(ETF|KODEX|TIGER|ACE|RISE|SOL|HANARO|PLUS|KIWOOM|TIMEFOLIO|KOSEF|ARIRANG|KBSTAR|WOORI|FOCUS|TREX|1Q|WON)\b|ETF|레버리지|인버스/i;
        if (cleanName && etfRe.test(cleanName)) {
            return { feePct: 0.015, usTaxEnabled: false, kind: 'kr_etf', label: '국내ETF 0.015%' };
        }
        return { feePct: 0.20, usTaxEnabled: false, kind: 'kr_stock', label: '국내주식 0.20%' };
    }

    /** 선택된 종목/통화에 맞춰 수수료율만 자동 설정합니다 (ON/OFF 토글 상태는 그대로 유지). */
    function applyAutoFeePresetForContext(target = 'both', currency = 'KRW', name = '') {
        const preset = detectStockFeePreset(currency, name);
        if (target === 'simulator' || target === 'both') {
            state.feePct = preset.feePct;
            const simFeeEl = document.getElementById('inputFeePct');
            if (simFeeEl) simFeeEl.value = String(preset.feePct);
        }
        if (target === 'profit' || target === 'both') {
            const pFeeEl = document.getElementById('profitFeePct');
            if (pFeeEl) pFeeEl.value = String(preset.feePct);
            const usToggle = document.getElementById('toggleUsTax');
            const fxRow = document.getElementById('usTaxFxRow');
            if (usToggle) usToggle.checked = preset.usTaxEnabled;
            if (fxRow) fxRow.classList.toggle('hidden', !preset.usTaxEnabled);
        }
        return preset;
    }

    /** 손실복구·목표수익 탭의 수수료 프리셋 버튼 활성 하이라이트를 동기화합니다. */
    function syncFeePresetButtonHighlights() {
        document.querySelectorAll('.fee-preset-btn').forEach(btn => {
            const v = parseFloat(btn.dataset.fee || '0');
            const isMatch = Math.abs(v - Number(state.feePct)) < 0.001;
            btn.className = isMatch
                ? 'fee-preset-btn px-2 py-1 rounded bg-indigo-600 border border-indigo-600 text-[11px] font-bold text-white shadow-2xs transition-colors'
                : 'fee-preset-btn px-2 py-1 rounded bg-white border border-slate-200 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 transition-colors';
        });
        const pRaw = document.getElementById('profitFeePct')?.value || '';
        const pFee = pRaw === '' ? 0.20 : Math.max(0, parseCleanNumber(pRaw, 0.20));
        document.querySelectorAll('.profit-fee-preset').forEach(btn => {
            const v = parseFloat(btn.dataset.fee || '0');
            const isMatch = Math.abs(v - pFee) < 0.001;
            btn.className = isMatch
                ? 'profit-fee-preset px-2 py-1 rounded bg-emerald-600 border border-emerald-600 text-[11px] font-bold text-white shadow-2xs transition-colors'
                : 'profit-fee-preset px-2 py-1 rounded bg-white border border-slate-200 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 transition-colors';
        });
    }

    /** 개월 수를 "X년 Y개월" 형태의 읽기 쉬운 기간으로 변환합니다. */
    function formatMonthsToKorean(months) {
        if (!Number.isFinite(months) || months <= 0) return '도달 완료';
        if (months >= 600) return '50년 이상';
        const yrs = Math.floor(months / 12);
        const mos = months % 12;
        if (yrs > 0 && mos > 0) return `${yrs}년 ${mos}개월`;
        if (yrs > 0) return `${yrs}년`;
        return `${mos}개월`;
    }

    /** 손실률에 따른 4단계 위험 등급 메타 정보를 반환합니다. */
    function getRiskInfo(lossPct) {
        if (lossPct <= 0) {
            return {
                label: '손실 없음',
                badgeDark: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
                badgeLight: 'bg-emerald-100 text-emerald-800'
            };
        }
        if (lossPct <= 15) {
            return {
                label: '관리 가능',
                badgeDark: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
                badgeLight: 'bg-emerald-100 text-emerald-800'
            };
        }
        if (lossPct <= 35) {
            return {
                label: '주의 경보',
                badgeDark: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
                badgeLight: 'bg-amber-100 text-amber-800'
            };
        }
        if (lossPct <= 65) {
            return {
                label: '고위험',
                badgeDark: 'bg-orange-500/20 text-orange-300 border-orange-500/40',
                badgeLight: 'bg-orange-100 text-orange-800'
            };
        }
        return {
            label: '회복 불능 구간',
            badgeDark: 'bg-rose-500/25 text-rose-300 border-rose-500/50',
            badgeLight: 'bg-rose-100 text-rose-900'
        };
    }

    // =========================================================================
    // 3. 핵심 수학 계산 엔진 (순수 함수 — 검증 및 재사용 용이)
    // =========================================================================

    /** 현재 유효한 기준 환율(USD -> KRW)을 반환합니다. */
    function getActiveFxRate() {
        return state.fxRate > 0 ? state.fxRate : 1400;
    }

    /**
     * 미국주식(USD) 원금·손실률에 매수 환율 vs 현재 환율 변동을 결합해 원화 실질 손익 및 복구율을 계산합니다.
     * - buyFx / curFx가 0이면 현재 기준 환율(getActiveFxRate())과 동일하게 적용됩니다.
     */
    function calculateFxAdjustedRecovery(usdCapital, usdLossPct, buyFx, curFx, feeEnabled, feePct) {
        const activeFx = getActiveFxRate();
        const effectiveBuyFx = buyFx > 0 ? buyFx : activeFx;
        const effectiveCurFx = curFx > 0 ? curFx : activeFx;
        const safeCap = Math.max(0, Number(usdCapital) || 0);
        const safeLoss = clamp(Number(usdLossPct) || 0, 0, 99.9);
        const f = feeEnabled ? clamp(Number(feePct) || 0, 0, 20) / 100 : 0;

        const krwCapital = safeCap * effectiveBuyFx;
        const usdRemain = safeCap * (1 - safeLoss / 100);
        const krwRemain = usdRemain * effectiveCurFx;
        const krwNetProfit = krwRemain - krwCapital;
        const krwLostAmount = Math.max(0, krwCapital - krwRemain);
        const krwReturnPct = krwCapital > 0 ? ((krwRemain - krwCapital) / krwCapital) * 100 : 0;
        const krwLossPct = krwReturnPct < 0 ? Math.min(99.9, -krwReturnPct) : 0;

        // 현재 환율이 유지될 때 원화 본전(krwCapital) 회복을 위해 필요한 추가 주가 상승률
        const denom = krwRemain * (1 - f);
        const krwRequiredGainPct = (krwRemain > 0 && denom < krwCapital)
            ? Math.max(0, (krwCapital / denom - 1) * 100)
            : 0;
        const krwRequiredAmount = Math.max(0, (f < 1 ? krwCapital / (1 - f) : krwCapital) - krwRemain);

        const fxChangePct = effectiveBuyFx > 0 ? ((effectiveCurFx - effectiveBuyFx) / effectiveBuyFx) * 100 : 0;
        const fxImpactKrw = usdRemain * (effectiveCurFx - effectiveBuyFx);

        return {
            effectiveBuyFx,
            effectiveCurFx,
            krwCapital,
            krwRemain,
            krwNetProfit,
            krwLostAmount,
            krwReturnPct,
            krwLossPct,
            krwRequiredGainPct,
            krwRequiredAmount,
            fxChangePct,
            fxImpactKrw
        };
    }

    /**
     * 목표 주가 도달 시 매수 환율 vs 매도(오늘) 환율을 반영한 원화 실질 수익·양도세·환차손익을 계산합니다.
     */
    function calculateFxAdjustedProfit({ buyPrice, shares, targetPrice, buyFx, sellFx, taxEnabled, feePct, usTaxEnabled }) {
        const activeFx = getActiveFxRate();
        const effectiveBuyFx = buyFx > 0 ? buyFx : activeFx;
        const effectiveSellFx = sellFx > 0 ? sellFx : activeFx;

        const usdCalc = calculateTargetProfit({
            buyPrice,
            shares,
            curPrice: 0,
            targetPrice,
            taxEnabled,
            feePct,
            usTaxEnabled,
            fxRate: effectiveSellFx,
            currency: 'USD'
        });

        const safeFeePct = clamp(Number(feePct) || 0, 0, 20);
        const krwCost = usdCalc.totalCost * effectiveBuyFx;
        const krwGrossFinal = usdCalc.grossFinalVal * effectiveSellFx;
        const krwSellFee = taxEnabled ? krwGrossFinal * (safeFeePct / 100) : 0;
        const krwProfitAfterFee = krwGrossFinal - krwSellFee - krwCost;
        const krwCapGainsTax = (taxEnabled && usTaxEnabled && krwProfitAfterFee > 0)
            ? Math.max(0, krwProfitAfterFee - 2500000) * 0.22
            : 0;

        const krwNetFinal = krwGrossFinal - krwSellFee - krwCapGainsTax;
        const krwNetProfit = krwNetFinal - krwCost;
        const krwNetReturnPct = krwCost > 0 ? (krwNetProfit / krwCost) * 100 : 0;
        const afterFeeUsdVal = usdCalc.grossFinalVal - (taxEnabled ? usdCalc.grossFinalVal * (safeFeePct / 100) : 0);
        const fxImpactKrw = afterFeeUsdVal * (effectiveSellFx - effectiveBuyFx);
        const fxChangePct = effectiveBuyFx > 0 ? ((effectiveSellFx - effectiveBuyFx) / effectiveBuyFx) * 100 : 0;

        return {
            usdCalc,
            effectiveBuyFx,
            effectiveSellFx,
            krwCost,
            krwSellFee,
            krwCapGainsTax,
            krwNetFinal,
            krwNetProfit,
            krwNetReturnPct,
            fxImpactKrw,
            fxChangePct
        };
    }

    /**
     * 원금과 손실률(%), 거래비용(%)을 바탕으로 복구 핵심 지표를 계산합니다.
     * - 순수 본전 배수: M = 1 / (1 - L)
     * - 매도 거래비용 f 반영 시: 최종 수령액 V*(1+R)*(1-f) = C => 1+R = 1 / ((1-L)*(1-f))
     */
    function calculateCoreRecovery(capital, lossPct, feeEnabled, feePct) {
        const safeCap = Math.max(0, capital);
        const safeLoss = clamp(lossPct, 0, 99.9);
        const L = safeLoss / 100;
        const remainRatio = Math.max(0.001, 1 - L);
        const remainingAmount = safeCap * remainRatio;
        const lostAmount = safeCap - remainingAmount;

        const f = feeEnabled ? clamp(feePct, 0, 20) / 100 : 0;
        const multiplier = 1 / (remainRatio * (1 - f));
        const requiredGainPct = Math.max(0, (multiplier - 1) * 100);
        const requiredGainAmount = remainingAmount * (requiredGainPct / 100);

        const years10 = multiplier > 1 ? Math.log(multiplier) / Math.log(1.10) : 0;
        const years20 = multiplier > 1 ? Math.log(multiplier) / Math.log(1.20) : 0;

        return {
            capital: safeCap,
            lossPct: safeLoss,
            remainRatio,
            remainingAmount,
            lostAmount,
            multiplier,
            requiredGainPct,
            requiredGainAmount,
            asymmetryGap: Math.max(0, requiredGainPct - safeLoss),
            years10,
            years20
        };
    }

    // =========================================================================
    // 4. [탭 1] 메인 실전 시뮬레이터 UI 렌더링 & 양방향 입력 동기화
    // =========================================================================

    function renderQuickCapitalButtons() {
        const container = document.getElementById('quickCapitalButtons');
        if (!container) return;

        const presets = state.currency === 'USD'
            ? [
                { label: '+$1,000', add: 1000 },
                { label: '+$5,000', add: 5000 },
                { label: '+$10,000', add: 10000 },
                { label: '+$50,000', add: 50000 }
            ]
            : [
                { label: '+100만', add: 1000000 },
                { label: '+500만', add: 5000000 },
                { label: '+1,000만', add: 10000000 },
                { label: '+5,000만', add: 50000000 },
                { label: '+1억', add: 100000000 }
            ];

        container.innerHTML = presets.map(p =>
            `<button type="button" data-add="${p.add}"
                class="quick-cap-btn px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-indigo-100 hover:text-indigo-800 text-xs font-bold text-slate-700 transition-colors">
                ${p.label}
            </button>`
        ).join('');

        container.querySelectorAll('.quick-cap-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const addVal = parseFloat(btn.dataset.add || '0');
                state.capital = Math.max(0, state.capital + addVal);
                updateSimulatorUI('quickCap');
            });
        });
    }

    /** STEP 1 보유 종목에 입력된 실제 현재가를 기준으로 실시간 평가 손익을 계산합니다. */
    function computeSimLiveValuation() {
        if (state.capitalMode !== 'shares') {
            return { hasLiveCurPrice: false, isProfitState: false, totalCost: state.capital, totalCurVal: 0, diffAmount: 0, returnPct: 0 };
        }
        const validRows = state.holdings.filter(h => h.unitPrice > 0 && h.shares > 0);
        const hasLiveCurPrice = validRows.some(h => Number(h.curPrice) > 0);
        if (!hasLiveCurPrice || validRows.length === 0) {
            return { hasLiveCurPrice: false, isProfitState: false, totalCost: state.capital, totalCurVal: 0, diffAmount: 0, returnPct: 0 };
        }
        const totalCost = validRows.reduce((sum, h) => sum + (h.unitPrice * h.shares), 0);
        const totalCurVal = validRows.reduce((sum, h) => {
            const effCur = Number(h.curPrice) > 0 ? Number(h.curPrice) : h.unitPrice;
            return sum + (effCur * h.shares);
        }, 0);
        const diffAmount = totalCurVal - totalCost;
        const returnPct = totalCost > 0 ? (diffAmount / totalCost) * 100 : 0;
        return {
            hasLiveCurPrice: true,
            isProfitState: diffAmount > 0 && state.lossPct === 0,
            totalCost,
            totalCurVal,
            diffAmount,
            returnPct
        };
    }

    /** STEP 1 보유 종목의 현재 주가 입력값을 합산해 손실률(state.lossPct)에 즉시 반영합니다. */
    function applyHoldingsCurPriceToLossPct() {
        const validRows = state.holdings.filter(h => h.unitPrice > 0 && h.shares > 0);
        const hasAnyCur = validRows.some(h => Number(h.curPrice) > 0);
        if (!hasAnyCur || validRows.length === 0) {
            state.lossPct = 0;
            return;
        }
        const totalCost = validRows.reduce((sum, h) => sum + (h.unitPrice * h.shares), 0);
        const totalCurVal = validRows.reduce((sum, h) => {
            const effCur = Number(h.curPrice) > 0 ? Number(h.curPrice) : h.unitPrice;
            return sum + (effCur * h.shares);
        }, 0);
        state.lossPct = (totalCost > 0 && totalCurVal < totalCost)
            ? Number(clamp(((totalCost - totalCurVal) / totalCost) * 100, 0, 99.9).toFixed(2))
            : 0;
    }

    /** STEP 1 단일 종목 현재 주가 박스(#simCurPriceBox) · 등락 배지 · 금고 저장 버튼 UI를 동기화합니다. */
    function syncSimCurPriceUI(activeSource = 'all') {
        const boxEl = document.getElementById('simCurPriceBox');
        const inputEl = document.getElementById('simCurPriceInput');
        const suffixEl = document.getElementById('simCurPriceUnitSuffix');
        const badgeEl = document.getElementById('simCurDiffBadge');
        const syncBtnEl = document.getElementById('btnSyncSimCurPriceToStock');
        if (suffixEl) suffixEl.textContent = state.currency === 'USD' ? 'USD' : '원';

        const isSingle = state.holdings.length <= 1;
        if (boxEl) boxEl.classList.toggle('hidden', !isSingle);
        if (!isSingle) return;

        const h = state.holdings[0] || { unitPrice: 0, shares: 0, curPrice: 0 };
        const explicitCur = Number(h.curPrice) || 0;
        let effCur = explicitCur;

        if (activeSource !== 'simCurPrice' && inputEl) {
            if (explicitCur > 0) {
                inputEl.value = formatInputAmountOrEmpty(explicitCur);
            } else if (h.unitPrice > 0 && state.lossPct > 0) {
                effCur = state.currency === 'USD'
                    ? Number((h.unitPrice * (1 - state.lossPct / 100)).toFixed(2))
                    : Math.max(1, Math.round(h.unitPrice * (1 - state.lossPct / 100)));
                inputEl.value = formatInputAmountOrEmpty(effCur);
            } else {
                inputEl.value = '';
            }
        } else if (inputEl) {
            effCur = Math.max(0, parseCleanNumber(inputEl.value, 0));
        }

        if (badgeEl) {
            if (h.unitPrice > 0 && effCur > 0) {
                const pct = ((effCur - h.unitPrice) / h.unitPrice) * 100;
                badgeEl.textContent = pct >= 0
                    ? `평단 대비 +${pct.toFixed(1)}% 수익 중`
                    : `평단 대비 ${pct.toFixed(1)}% 손실`;
                badgeEl.className = `text-[11px] font-bold ${pct >= 0 ? 'text-emerald-600' : 'text-rose-600'}`;
            } else {
                badgeEl.textContent = '';
                badgeEl.className = 'text-[11px] font-bold text-slate-500';
            }
        }

        if (syncBtnEl) {
            const hasActiveStock = Boolean(state.activeLoadedStockId && state.stocks.some(s => s.id === state.activeLoadedStockId));
            const hasSyncableData = effCur > 0 || (state.currency === 'USD' && state.simBuyFxRate > 0);
            syncBtnEl.classList.toggle('hidden', !(hasActiveStock && hasSyncableData));
        }
    }

    /**
     * 메인 시뮬레이터 화면 전체를 갱신합니다.
     * @param {string} activeSource - 현재 사용자가 타이핑 중인 입력창 ID (커서 튐 방지용)
     */
    function updateSimulatorUI(activeSource = 'all') {
        // STEP 2 손실 입력을 직접 조작했을 때 단일 종목 현재가도 손실률에 맞춰 역산 동기화
        const step2Sources = ['inputLossPct', 'lossRangeSlider', 'quickChip', 'inputLossAmount', 'inputCurrentValue'];
        if (step2Sources.includes(activeSource) && state.capitalMode === 'shares' && state.holdings.length === 1 && state.holdings[0].unitPrice > 0) {
            const h0 = state.holdings[0];
            h0.curPrice = state.lossPct > 0
                ? (state.currency === 'USD'
                    ? Number((h0.unitPrice * (1 - state.lossPct / 100)).toFixed(2))
                    : Math.max(1, Math.round(h0.unitPrice * (1 - state.lossPct / 100))))
                : 0;
        }

        const res = calculateCoreRecovery(state.capital, state.lossPct, state.feeEnabled, state.feePct);
        const liveVal = computeSimLiveValuation();

        // 1) 입력창 값 동기화 (현재 입력 중인 창은 덮어쓰지 않음)
        const elCap = document.getElementById('inputCapital');
        const elLossPct = document.getElementById('inputLossPct');
        const elSlider = document.getElementById('lossRangeSlider');
        const elLossAmt = document.getElementById('inputLossAmount');
        const elCurVal = document.getElementById('inputCurrentValue');

        if (activeSource !== 'inputCapital' && elCap) {
            elCap.value = formatInputAmountOrEmpty(res.capital);
        }
        if (activeSource !== 'inputLossPct' && elLossPct) {
            elLossPct.value = res.lossPct > 0 ? Number(res.lossPct.toFixed(2)) : '';
        }
        if (activeSource !== 'lossRangeSlider' && elSlider) {
            elSlider.value = clamp(res.lossPct, 0, 95);
        }
        if (activeSource !== 'inputLossAmount' && elLossAmt) {
            elLossAmt.value = res.lostAmount > 0 ? formatInputAmount(res.lostAmount) : '';
        }
        if (activeSource !== 'inputCurrentValue' && elCurVal) {
            elCurVal.value = liveVal.isProfitState
                ? formatInputAmount(liveVal.totalCurVal)
                : (res.capital > 0 ? formatInputAmount(res.remainingAmount) : '');
        }

        // 읽기 쉬운 금액 보조 표시 (만 단위 미만까지 정밀 한글 변환)
        document.getElementById('capitalReadable').textContent = res.capital > 0
            ? formatReadableInputValue(res.capital, 'money')
            : formatMoney(0);
        const directKrwHintEl = document.getElementById('capitalDirectKrwHint');
        if (directKrwHintEl) {
            if (state.currency === 'USD' && res.capital > 0) {
                const effCurFx = state.simCurFxRate > 0 ? state.simCurFxRate : getActiveFxRate();
                const curLabel = state.simCurFxRate > 0 ? '비교환율' : '현재환율';
                directKrwHintEl.innerHTML = buildUsdCapitalFxHtml(res.capital, state.simBuyFxRate, effCurFx, {
                    theme: 'light',
                    layout: 'stacked',
                    align: 'right',
                    curLabel,
                    showPromptWhenNoBuyFx: true
                });
                directKrwHintEl.classList.remove('hidden');
            } else {
                directKrwHintEl.innerHTML = '';
                directKrwHintEl.classList.add('hidden');
            }
        }
        document.getElementById('lossAmountReadable').textContent = res.lostAmount > 0
            ? formatReadableInputValue(res.lostAmount, 'money')
            : formatMoney(0);
        const curValForReadable = liveVal.isProfitState ? liveVal.totalCurVal : res.remainingAmount;
        document.getElementById('currentValueReadable').textContent = curValForReadable > 0
            ? formatReadableInputValue(curValForReadable, 'money')
            : formatMoney(0);

        // 빠른 손실률 칩 하이라이트
        document.querySelectorAll('.quick-loss-chip').forEach(chip => {
            const val = parseFloat(chip.dataset.loss || '0');
            if (res.lossPct > 0 && Math.abs(val - res.lossPct) < 0.05) {
                chip.className = 'quick-loss-chip whitespace-nowrap shrink-0 px-2.5 py-1.5 sm:py-1 rounded-md bg-rose-600 border border-rose-600 text-xs font-bold text-white shadow-xs';
            } else {
                chip.className = 'quick-loss-chip whitespace-nowrap shrink-0 px-2.5 py-1.5 sm:py-1 rounded-md bg-white border border-slate-200 hover:border-slate-400 text-xs font-semibold text-slate-700';
            }
        });

        // 2) 다크 슬레이트 결과 대시보드 갱신 (현재가가 평단 이상인 수익 상태일 때는 평가 수익 모드로 전환)
        const riskBadge = document.getElementById('resRiskBadge');
        const feeBadge = document.getElementById('resFeeBadge');
        if (state.feeEnabled) {
            feeBadge.classList.remove('hidden');
        } else {
            feeBadge.classList.add('hidden');
        }

        const heroSubEl = document.getElementById('resHeroSubtitle');
        const elReqPct = document.getElementById('resRequiredPct');
        const elMult = document.getElementById('resMultiplier');
        const rightLabelEl = document.getElementById('resRightBoxLabel');
        const elReqAmt = document.getElementById('resRequiredAmount');
        const elGap = document.getElementById('resAsymmetryGap');
        const remLabelEl = document.getElementById('resRemainingLabel');
        const elRem = document.getElementById('resRemaining');
        const lostLabelEl = document.getElementById('resLostLabel');
        const elLost = document.getElementById('resLost');
        const chartLabelEl = document.getElementById('chartPointLabel');

        if (liveVal.isProfitState) {
            riskBadge.textContent = '수익 구간 (본전 초과)';
            riskBadge.className = 'px-2.5 py-0.5 rounded-full text-xs font-bold border bg-emerald-500/20 text-emerald-300 border-emerald-400/40';
            if (heroSubEl) heroSubEl.textContent = '현재 주가 기준 원금 대비 평가 수익률';
            elReqPct.textContent = `+${liveVal.returnPct.toLocaleString('ko-KR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
            elReqPct.className = 'fluid-hero-num font-black text-emerald-400 tracking-tight';
            const multRatio = liveVal.totalCost > 0 ? (liveVal.totalCurVal / liveVal.totalCost) : 1;
            elMult.textContent = `(원금의 ${multRatio.toFixed(2)}배)`;
            if (rightLabelEl) rightLabelEl.textContent = '현재 평가 이익 금액';
            elReqAmt.textContent = `+${formatMoney(liveVal.diffAmount)}`;
            elGap.textContent = '원금 초과 달성 · 목표수익 탭에서 익절 전략 확인';
            elGap.className = 'text-[11px] text-emerald-300 mt-1';

            if (remLabelEl) remLabelEl.textContent = '현재 평가 금액';
            elRem.textContent = formatMoney(liveVal.totalCurVal);
            if (lostLabelEl) lostLabelEl.textContent = '현재 평가 이익';
            elLost.textContent = `+${formatMoney(liveVal.diffAmount)}`;
            elLost.className = 'fluid-metric-num font-extrabold text-emerald-400 mt-0.5 break-keep';
            document.getElementById('resYears10').textContent = '달성 완료';
            document.getElementById('resYears20').textContent = '달성 완료';

            document.getElementById('resRemainRatioText').textContent = '100.0%';
            document.getElementById('resLossRatioText').textContent = '0.0%';
            document.getElementById('resGaugeRemain').style.width = '100%';
            document.getElementById('resGaugeLost').style.width = '0%';
            if (chartLabelEl) {
                chartLabelEl.textContent = `+${liveVal.returnPct.toFixed(1)}% 수익 중`;
                chartLabelEl.className = 'text-[11px] font-bold text-emerald-600';
            }
        } else {
            const risk = res.capital <= 0 && res.lossPct <= 0
                ? { label: '입력 대기', badgeDark: 'bg-slate-700/80 text-slate-300 border-slate-600' }
                : getRiskInfo(res.lossPct);
            riskBadge.textContent = risk.label;
            riskBadge.className = `px-2.5 py-0.5 rounded-full text-xs font-bold border ${risk.badgeDark}`;
            if (heroSubEl) heroSubEl.textContent = '원금 본전을 회복하려면 남은 돈에서';
            elReqPct.textContent =
                `+${res.requiredGainPct.toLocaleString('ko-KR', { minimumFractionDigits: res.requiredGainPct >= 100 ? 1 : 2, maximumFractionDigits: 2 })}%`;
            elReqPct.className = 'fluid-hero-num font-black text-amber-300 tracking-tight';
            elMult.textContent = `(${res.multiplier.toFixed(2)}배 필요)`;
            if (rightLabelEl) rightLabelEl.textContent = '복구해야 할 수익 금액';
            elReqAmt.textContent = `+${formatMoney(res.requiredGainAmount)}`;
            elGap.textContent = `비대칭 격차: +${res.asymmetryGap.toFixed(2)}%p 추가 상승 필요`;
            elGap.className = 'text-[11px] text-rose-300 mt-1';

            if (remLabelEl) remLabelEl.textContent = '남은 평가 금액';
            elRem.textContent = formatMoney(res.remainingAmount);
            if (lostLabelEl) lostLabelEl.textContent = '현재 손실 금액';
            elLost.textContent = `-${formatMoney(res.lostAmount)}`;
            elLost.className = 'fluid-metric-num font-extrabold text-rose-400 mt-0.5 break-keep';
            document.getElementById('resYears10').textContent = `${res.years10.toFixed(1)}년`;
            document.getElementById('resYears20').textContent = `${res.years20.toFixed(1)}년`;

            const remainPctText = (100 - res.lossPct).toFixed(1);
            const lossPctText = res.lossPct.toFixed(1);
            document.getElementById('resRemainRatioText').textContent = `${remainPctText}%`;
            document.getElementById('resLossRatioText').textContent = `${lossPctText}%`;
            document.getElementById('resGaugeRemain').style.width = `${100 - res.lossPct}%`;
            document.getElementById('resGaugeLost').style.width = `${res.lossPct}%`;

            if (chartLabelEl) {
                chartLabelEl.textContent = `-${res.lossPct.toFixed(1)}% → +${res.requiredGainPct.toFixed(1)}%`;
                chartLabelEl.className = 'text-[11px] font-bold text-rose-600';
            }
        }

        // STEP 1 단일 현재가 입력칸·배지·저장버튼 동기화
        syncSimCurPriceUI(activeSource);

        // 3) USD 모드 전용: 원화 체감 환산 요약 줄 & 환율 변동 비교 카드 갱신
        renderSimFxComparison(res, liveVal);

        // 4) 실시간 차트 2종 및 수수료 프리셋 하이라이트 갱신
        renderSimulatorCharts(res);
        syncFeePresetButtonHighlights();
        refreshAllReadableHints();
        if (activeSource !== 'init' && activeSource !== 'restore' && activeSource !== 'privacy') {
            scheduleSessionAutoSave();
        }
    }

    /** 메인 시뮬레이터의 막대 비교 차트 & J-Curve 내 위치 트래커를 렌더링합니다. */
    function renderSimulatorCharts(res) {
        if (typeof Chart === 'undefined') return;

        // 차트 A: 손실률 vs 복구 필요 상승률 막대 비교
        const barCanvas = document.getElementById('simBarChart');
        if (barCanvas) {
            const dataVals = [Number(res.lossPct.toFixed(2)), Number(res.requiredGainPct.toFixed(2))];
            if (!charts.simBar) {
                charts.simBar = new Chart(barCanvas, {
                    type: 'bar',
                    data: {
                        labels: ['현재 손실률 (%)', '복구 필요 상승률 (%)'],
                        datasets: [{
                            data: dataVals,
                            backgroundColor: ['#f43f5e', '#f59e0b'],
                            borderRadius: 10,
                            barThickness: 44
                        }]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        animation: { duration: 150 },
                        plugins: {
                            legend: { display: false },
                            tooltip: {
                                callbacks: {
                                    label: (ctx) => ` ${ctx.parsed.y.toLocaleString()}%`
                                }
                            }
                        },
                        scales: {
                            y: {
                                beginAtZero: true,
                                grid: { color: '#f1f5f9' },
                                ticks: { callback: (v) => `${v}%`, font: { size: 10 } }
                            },
                            x: {
                                grid: { display: false },
                                ticks: { font: { size: 11, weight: '700' } }
                            }
                        }
                    }
                });
            } else {
                charts.simBar.data.datasets[0].data = dataVals;
                charts.simBar.update('none');
            }
        }

        // 차트 B: 0~95% J-Curve 곡선 위에 내 현재 손실 위치 표시
        const curveCanvas = document.getElementById('simCurveChart');
        if (curveCanvas) {
            const xAxisMax = res.lossPct <= 60 ? 60 : 95;
            const curvePoints = [];
            for (let l = 0; l <= xAxisMax; l += 5) {
                const g = (100 / (100 - l) - 1) * 100;
                curvePoints.push({ x: l, y: Number(g.toFixed(1)) });
            }
            const userPoint = [{
                x: Number(clamp(res.lossPct, 0, 95).toFixed(2)),
                y: Number(res.requiredGainPct.toFixed(2))
            }];

            if (!charts.simCurve) {
                charts.simCurve = new Chart(curveCanvas, {
                    type: 'scatter',
                    data: {
                        datasets: [
                            {
                                label: '복구 곡선',
                                data: curvePoints,
                                showLine: true,
                                borderColor: '#cbd5e1',
                                borderWidth: 2.5,
                                pointRadius: 0,
                                tension: 0.35
                            },
                            {
                                label: '내 현재 위치',
                                data: userPoint,
                                backgroundColor: '#e11d48',
                                borderColor: '#ffffff',
                                borderWidth: 2.5,
                                pointRadius: 7,
                                pointHoverRadius: 9
                            }
                        ]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        animation: { duration: 150 },
                        plugins: {
                            legend: { display: false },
                            tooltip: {
                                callbacks: {
                                    label: (ctx) => ` 손실 -${ctx.parsed.x}% → 복구 +${ctx.parsed.y}%`
                                }
                            }
                        },
                        scales: {
                            x: {
                                type: 'linear',
                                min: 0,
                                max: xAxisMax,
                                grid: { color: '#f1f5f9' },
                                ticks: { callback: (v) => `-${v}%`, font: { size: 10 } }
                            },
                            y: {
                                beginAtZero: true,
                                grid: { color: '#f1f5f9' },
                                ticks: { callback: (v) => `+${v}%`, font: { size: 10 } }
                            }
                        }
                    }
                });
            } else {
                charts.simCurve.data.datasets[0].data = curvePoints;
                charts.simCurve.data.datasets[1].data = userPoint;
                charts.simCurve.options.scales.x.max = xAxisMax;
                charts.simCurve.update('none');
            }
        }
    }

    // =========================================================================
    // 5. [탭 2] 실전 전략 실험실 5대 모듈 계산 로직
    // =========================================================================

    /** [서브탭 1] 종목 평단가 복구 계산기 */
    function updateAvgCalculator() {
        const buyPrice = Math.max(0, parseCleanNumber(document.getElementById('avgBuyPrice').value, 0));
        const shares = Math.max(0, parseCleanNumber(document.getElementById('avgShares').value, 0));
        const curPrice = Math.max(0, parseCleanNumber(document.getElementById('avgCurPrice').value, 0));
        const targetProfit = Math.max(0, parseCleanNumber(document.getElementById('avgTargetProfit').value, 0));

        // 각 입력란 옆 실시간 읽기 쉬운 보조 표시
        document.getElementById('avgBuyPriceReadable').textContent = buyPrice > 0
            ? formatReadableInputValue(buyPrice, 'money')
            : '';
        document.getElementById('avgSharesCostReadable').textContent = (buyPrice > 0 && shares > 0)
            ? `총 원금 ${formatMoney(buyPrice * shares)}`
            : '';
        const avgDiffEl = document.getElementById('avgCurPriceDiffReadable');
        if (buyPrice > 0 && curPrice > 0) {
            const diffPct = ((curPrice - buyPrice) / buyPrice) * 100;
            avgDiffEl.textContent = `평단 대비 ${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(1)}%`;
            avgDiffEl.className = `text-[11px] font-semibold ${diffPct >= 0 ? 'text-emerald-600' : 'text-rose-600'}`;
        } else {
            avgDiffEl.textContent = '';
        }
        refreshAllReadableHints();

        if (buyPrice <= 0 || shares <= 0 || curPrice <= 0) {
            document.getElementById('avgNeedGainPct').textContent = '+0.00%';
            const elPnlPct = document.getElementById('avgCurLossPct');
            elPnlPct.textContent = '0.00%';
            elPnlPct.className = 'fluid-sub-num font-black mt-1 text-slate-400';
            const partialCost = buyPrice * shares;
            document.getElementById('avgTotalCost').textContent = formatMoney(partialCost);
            document.getElementById('avgCurVal').textContent = formatMoney(0);
            const elPnlAmt = document.getElementById('avgPnlAmount');
            elPnlAmt.textContent = formatMoney(0);
            elPnlAmt.className = 'fluid-metric-num font-extrabold mt-0.5 text-slate-400 break-keep';

            const elTotalCostKrw = document.getElementById('avgTotalCostKrw');
            const elCurValKrw = document.getElementById('avgCurValKrw');
            const elPnlKrw = document.getElementById('avgPnlAmountKrw');
            if (elTotalCostKrw) {
                if (state.currency === 'USD' && partialCost > 0) {
                    elTotalCostKrw.innerHTML = buildUsdCapitalFxHtml(partialCost, state.labBuyFxRate, getActiveFxRate(), {
                        theme: 'dark',
                        layout: 'card',
                        curLabel: '현재환율'
                    });
                    elTotalCostKrw.classList.remove('hidden');
                } else {
                    elTotalCostKrw.innerHTML = '';
                    elTotalCostKrw.classList.add('hidden');
                }
            }
            if (elCurValKrw) { elCurValKrw.innerHTML = ''; elCurValKrw.classList.add('hidden'); }
            if (elPnlKrw) { elPnlKrw.innerHTML = ''; elPnlKrw.classList.add('hidden'); }

            document.getElementById('avgBreakEvenPrice').textContent = formatUnitPrice(0);
            document.getElementById('avgPriceDiff').textContent = '평단가·수량·현재가를 입력하면 자동 계산됩니다.';
            document.getElementById('avgGoalTitle').textContent = `+${targetProfit}% 수익 달성 목표 주가`;
            document.getElementById('avgGoalPrice').textContent = formatUnitPrice(0);
            document.getElementById('avgGoalNeedPct').textContent = '목표 주가 대기 중';
            return;
        }

        const totalCost = buyPrice * shares;
        const curVal = curPrice * shares;
        const pnl = curVal - totalCost;
        const curLossPct = totalCost > 0 ? ((curVal - totalCost) / totalCost) * 100 : 0;
        const needGainPct = curPrice > 0 && buyPrice > curPrice ? ((buyPrice - curPrice) / curPrice) * 100 : 0;

        const goalPrice = buyPrice * (1 + targetProfit / 100);
        const goalNeedPct = curPrice > 0 && goalPrice > curPrice ? ((goalPrice - curPrice) / curPrice) * 100 : 0;

        document.getElementById('avgNeedGainPct').textContent = `+${needGainPct.toFixed(2)}%`;
        const elPnlPct = document.getElementById('avgCurLossPct');
        elPnlPct.textContent = `${curLossPct >= 0 ? '+' : ''}${curLossPct.toFixed(2)}%`;
        elPnlPct.className = `fluid-sub-num font-black mt-1 ${curLossPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`;

        document.getElementById('avgTotalCost').textContent = formatMoney(totalCost);
        document.getElementById('avgCurVal').textContent = formatMoney(curVal);
        const elPnlAmt = document.getElementById('avgPnlAmount');
        elPnlAmt.textContent = `${pnl >= 0 ? '+' : '-'}${formatMoney(Math.abs(pnl))}`;
        elPnlAmt.className = `fluid-metric-num font-extrabold mt-0.5 break-keep ${pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}`;

        const elTotalCostKrw = document.getElementById('avgTotalCostKrw');
        const elCurValKrw = document.getElementById('avgCurValKrw');
        const elPnlKrw = document.getElementById('avgPnlAmountKrw');
        if (state.currency === 'USD') {
            const todayFx = roundFxRate(getActiveFxRate());
            const bridge = calcUsdCapitalFxBridge(totalCost, state.labBuyFxRate, todayFx);
            const curValKrw = Math.round(curVal * todayFx);
            const realKrwPnl = curValKrw - bridge.krwBuyCapital;
            const realKrwPct = bridge.krwBuyCapital > 0 ? (realKrwPnl / bridge.krwBuyCapital) * 100 : 0;
            if (elTotalCostKrw) {
                elTotalCostKrw.innerHTML = buildUsdCapitalFxHtml(totalCost, state.labBuyFxRate, todayFx, {
                    theme: 'dark',
                    layout: 'card',
                    curLabel: '현재환율'
                });
                elTotalCostKrw.classList.remove('hidden');
            }
            if (elCurValKrw) {
                elCurValKrw.innerHTML = `<span class="fx-chunk">현재환율 ${escapeHTML(formatPreciseKrw(curValKrw))}</span><span class="fx-chunk text-slate-400">(${escapeHTML(formatFxRateLabel(todayFx))})</span>`;
                elCurValKrw.classList.remove('hidden');
            }
            if (elPnlKrw) {
                const pnlSign = realKrwPnl >= 0 ? '+' : '-';
                elPnlKrw.innerHTML = `<span class="fx-chunk">원화 실질 ${pnlSign}${escapeHTML(formatPreciseKrw(Math.abs(realKrwPnl)))}</span><span class="fx-chunk">(${realKrwPnl >= 0 ? '+' : ''}${realKrwPct.toFixed(1)}%)</span>`;
                elPnlKrw.className = `metric-sub-line text-[10px] font-semibold mt-1 ${realKrwPnl >= 0 ? 'text-emerald-300' : 'text-rose-300'}`;
                elPnlKrw.classList.remove('hidden');
            }
        } else {
            if (elTotalCostKrw) { elTotalCostKrw.innerHTML = ''; elTotalCostKrw.classList.add('hidden'); }
            if (elCurValKrw) { elCurValKrw.innerHTML = ''; elCurValKrw.classList.add('hidden'); }
            if (elPnlKrw) { elPnlKrw.innerHTML = ''; elPnlKrw.classList.add('hidden'); }
        }

        document.getElementById('avgBreakEvenPrice').textContent = formatUnitPrice(buyPrice);
        document.getElementById('avgPriceDiff').textContent = buyPrice > curPrice
            ? `현재가 대비 +${formatUnitPrice(buyPrice - curPrice)} 상승 필요`
            : '이미 본전 이상 구간입니다!';

        document.getElementById('avgGoalTitle').textContent = `+${targetProfit}% 수익 달성 목표 주가`;
        document.getElementById('avgGoalPrice').textContent = formatUnitPrice(goalPrice);
        document.getElementById('avgGoalNeedPct').textContent = `현재가 대비 +${goalNeedPct.toFixed(2)}% 상승 필요`;
    }

    /** [서브탭 2] 물타기(추가 매수) 시뮬레이터 */
    function updateDcaCalculator() {
        const oldPrice = Math.max(0, parseCleanNumber(document.getElementById('dcaOldPrice').value, 0));
        const oldShares = Math.max(0, parseCleanNumber(document.getElementById('dcaOldShares').value, 0));
        const curPrice = Math.max(0, parseCleanNumber(document.getElementById('dcaCurPrice').value, 0));
        const rawAddAmount = Math.max(0, parseCleanNumber(document.getElementById('dcaAddAmount').value, 0));
        const rawAddShares = Math.max(0, parseCleanNumber(document.getElementById('dcaAddShares').value, 0));

        // 1) 추가 투입 금액 & 추가 매수 수량 실시간 읽기 쉬운 표시 및 상호 비용 연동
        document.getElementById('dcaAddAmountReadable').textContent = rawAddAmount > 0
            ? formatReadableInputValue(rawAddAmount, 'money')
            : formatMoney(0);
        const sharesBasedCost = curPrice > 0 ? rawAddShares * curPrice : 0;
        document.getElementById('dcaAddSharesCostReadable').textContent = `비용 ${formatMoney(sharesBasedCost)}`;
        refreshAllReadableHints();

        const amountPreviewEl = document.getElementById('dcaAmountPreview');
        if (curPrice > 0 && rawAddAmount > 0) {
            const estAddShares = rawAddAmount / curPrice;
            const estTotalShares = oldShares + estAddShares;
            amountPreviewEl.innerHTML =
                `현재가 <strong>${formatUnitPrice(curPrice)}</strong> 기준 약 <strong>${estAddShares.toLocaleString('ko-KR', { maximumFractionDigits: 2 })}주</strong> 추가 매수` +
                (oldShares > 0 ? ` → 총 <strong>${estTotalShares.toLocaleString('ko-KR', { maximumFractionDigits: 2 })}주</strong> 보유` : '');
        } else {
            amountPreviewEl.textContent = curPrice > 0
                ? '추가 투입 금액을 입력하면 매수 가능한 주식 수가 자동 계산됩니다.'
                : '현재 주가와 추가 투입 금액을 입력하면 예상 매수 수량이 표시됩니다.';
        }

        const sharesCostPreviewEl = document.getElementById('dcaSharesCostPreview');
        if (curPrice > 0 && rawAddShares > 0) {
            const exactCostText = formatInputAmount(sharesBasedCost) + (state.currency === 'USD' ? ' USD' : '원');
            const totalSharesAfter = oldShares + rawAddShares;
            sharesCostPreviewEl.innerHTML =
                `추가 매수 비용: <strong>${exactCostText}</strong> (<strong>${formatMoney(sharesBasedCost)}</strong>) · ${formatUnitPrice(curPrice)} × ${rawAddShares.toLocaleString('ko-KR', { maximumFractionDigits: 4 })}주` +
                (oldShares > 0 ? ` → 총 ${totalSharesAfter.toLocaleString('ko-KR', { maximumFractionDigits: 2 })}주` : '');
        } else {
            sharesCostPreviewEl.textContent = curPrice > 0
                ? '추가 매수 수량을 입력하면 필요한 투자 비용이 자동 계산됩니다.'
                : '현재 주가와 추가 매수 수량을 입력하면 필요 비용이 표시됩니다.';
        }

        // 2) 기존 보유 정보 요약 바 갱신
        const holdSummaryEl = document.getElementById('dcaHoldSummaryText');
        const todayFx = roundFxRate(getActiveFxRate());
        if (oldPrice > 0 && oldShares > 0) {
            const holdCost = oldPrice * oldShares;
            const usdHoldExtra = state.currency === 'USD'
                ? `<div class="mt-1 pt-1 border-t border-slate-200/70 text-[10px]">${buildUsdCapitalFxHtml(holdCost, state.labBuyFxRate, todayFx, { theme: 'light', layout: 'inline', curLabel: '현재환율' })}</div>`
                : '';
            if (curPrice > 0) {
                const holdVal = curPrice * oldShares;
                const holdPnlPct = ((holdVal - holdCost) / holdCost) * 100;
                holdSummaryEl.innerHTML =
                    `<div class="fx-group"><span class="fx-chunk">기존 보유 원금 <strong>${escapeHTML(formatMoney(holdCost))}</strong></span><span class="fx-chunk text-slate-400">·</span><span class="fx-chunk">현재 평가 <strong>${escapeHTML(formatMoney(holdVal))}</strong><strong class="${holdPnlPct >= 0 ? 'text-emerald-700' : 'text-rose-600'}">(${holdPnlPct >= 0 ? '+' : ''}${holdPnlPct.toFixed(1)}%)</strong></span></div>${usdHoldExtra}`;
            } else {
                holdSummaryEl.innerHTML = `<div class="fx-group"><span class="fx-chunk">기존 보유 원금 <strong>${escapeHTML(formatMoney(holdCost))}</strong></span><span class="fx-chunk">(${oldShares.toLocaleString('ko-KR', { maximumFractionDigits: 4 })}주)</span></div>${usdHoldExtra}`;
            }
        } else {
            holdSummaryEl.textContent = '기존 평단가·수량·현재가를 입력하면 현재 평가 금액과 손실률이 표시됩니다.';
        }

        let beforeCost = 0, beforeLossPct = 0, beforeNeedPct = 0;
        let afterAvg = 0, afterCost = 0, afterLossPct = 0, afterNeedPct = 0, reducedPctPoint = 0;
        let totalShares = oldShares, addShares = 0, addAmount = 0;

        if (oldPrice > 0 && oldShares > 0 && curPrice > 0) {
            if (state.dcaMode === 'amount') {
                addAmount = rawAddAmount;
                addShares = addAmount / curPrice;
            } else {
                addShares = rawAddShares;
                addAmount = addShares * curPrice;
            }

            beforeCost = oldPrice * oldShares;
            const beforeVal = curPrice * oldShares;
            beforeLossPct = beforeCost > 0 ? clamp(((beforeCost - beforeVal) / beforeCost) * 100, 0, 99.9) : 0;
            beforeNeedPct = beforeVal > 0 && beforeCost > beforeVal ? ((beforeCost - beforeVal) / beforeVal) * 100 : 0;

            totalShares = oldShares + addShares;
            afterCost = beforeCost + addAmount;
            afterAvg = totalShares > 0 ? afterCost / totalShares : oldPrice;
            const afterVal = totalShares * curPrice;
            afterLossPct = afterCost > 0 ? clamp(((afterCost - afterVal) / afterCost) * 100, 0, 99.9) : 0;
            afterNeedPct = afterVal > 0 && afterCost > afterVal ? ((afterCost - afterVal) / afterVal) * 100 : 0;
            reducedPctPoint = Math.max(0, beforeNeedPct - afterNeedPct);

            const extraDropRisk = addValDropRisk(beforeVal, afterVal, 0.10);
            document.getElementById('dcaRiskWarning').innerHTML =
                `물타기로 복구 필요 상승률이 <strong>${beforeNeedPct.toFixed(1)}% → ${afterNeedPct.toFixed(1)}%</strong>로 낮아지지만, ` +
                `총 원금이 <strong>+${formatMoney(addAmount)}</strong> 늘어납니다. 만약 여기서 주가가 10% 추가 하락하면 평가 손실이 ` +
                `기존보다 <strong>${formatMoney(extraDropRisk)} 더 커집니다.</strong>`;
        } else {
            document.getElementById('dcaRiskWarning').textContent = '기존 보유 정보(평단가·수량·현재가)와 추가 매수 조건을 입력해 주세요.';
        }

        document.getElementById('dcaBeforeAvg').textContent = formatUnitPrice(oldPrice);
        document.getElementById('dcaBeforeCost').textContent = formatMoney(beforeCost);
        document.getElementById('dcaBeforeLoss').textContent = `-${beforeLossPct.toFixed(2)}%`;
        document.getElementById('dcaBeforeNeed').textContent = `+${beforeNeedPct.toFixed(2)}%`;

        document.getElementById('dcaAfterAvg').textContent = formatUnitPrice(afterAvg);
        document.getElementById('dcaAfterShares').textContent = addShares > 0
            ? `${totalShares.toLocaleString('ko-KR', { maximumFractionDigits: 2 })}주 (+${addShares.toLocaleString('ko-KR', { maximumFractionDigits: 2 })}주)`
            : `${totalShares.toLocaleString('ko-KR', { maximumFractionDigits: 2 })}주`;
        document.getElementById('dcaAfterCost').textContent = formatMoney(afterCost);
        document.getElementById('dcaAfterLoss').textContent = `-${afterLossPct.toFixed(2)}%`;
        document.getElementById('dcaAfterNeed').textContent = `+${afterNeedPct.toFixed(2)}%`;
        document.getElementById('dcaDeltaBadge').textContent = `-${reducedPctPoint.toFixed(2)}%p 단축`;

        const dcaBeforeKrwEl = document.getElementById('dcaBeforeCostKrw');
        const dcaAfterKrwEl = document.getElementById('dcaAfterCostKrw');
        if (state.currency === 'USD' && beforeCost > 0) {
            if (dcaBeforeKrwEl) {
                dcaBeforeKrwEl.innerHTML = buildUsdCapitalFxHtml(beforeCost, state.labBuyFxRate, todayFx, {
                    theme: 'light',
                    layout: 'inline',
                    align: 'right',
                    curLabel: '현재환율'
                });
                dcaBeforeKrwEl.classList.remove('hidden');
            }
            if (dcaAfterKrwEl) {
                if (afterCost > 0) {
                    const beforeBridge = calcUsdCapitalFxBridge(beforeCost, state.labBuyFxRate, todayFx);
                    const addKrwCost = Math.round(addAmount * todayFx);
                    const totalKrwBuyCost = beforeBridge.krwBuyCapital + addKrwCost;
                    const weightedBuyFx = afterCost > 0 ? roundFxRate(totalKrwBuyCost / afterCost) : todayFx;
                    const hasAnyBuyFx = state.labBuyFxRate > 0 && Math.abs(weightedBuyFx - todayFx) >= 0.0001;
                    dcaAfterKrwEl.innerHTML = buildUsdCapitalFxHtml(afterCost, hasAnyBuyFx ? weightedBuyFx : 0, todayFx, {
                        theme: 'dark',
                        layout: 'inline',
                        align: 'right',
                        curLabel: '현재환율'
                    });
                    dcaAfterKrwEl.classList.remove('hidden');
                } else {
                    dcaAfterKrwEl.innerHTML = '';
                    dcaAfterKrwEl.classList.add('hidden');
                }
            }
        } else {
            if (dcaBeforeKrwEl) { dcaBeforeKrwEl.innerHTML = ''; dcaBeforeKrwEl.classList.add('hidden'); }
            if (dcaAfterKrwEl) { dcaAfterKrwEl.innerHTML = ''; dcaAfterKrwEl.classList.add('hidden'); }
        }

        // 차트 업데이트 (보이는 상태일 때만)
        const canvas = document.getElementById('dcaChart');
        if (canvas && typeof Chart !== 'undefined') {
            const vals = [Number(beforeNeedPct.toFixed(2)), Number(afterNeedPct.toFixed(2))];
            if (!charts.dca) {
                charts.dca = new Chart(canvas, {
                    type: 'bar',
                    data: {
                        labels: ['물타기 전 필요 상승률', '물타기 후 필요 상승률'],
                        datasets: [{
                            data: vals,
                            backgroundColor: ['#f43f5e', '#10b981'],
                            borderRadius: 10,
                            barThickness: 40
                        }]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        animation: { duration: 150 },
                        plugins: { legend: { display: false } },
                        scales: {
                            y: { beginAtZero: true, ticks: { callback: (v) => `+${v}%`, font: { size: 10 } } },
                            x: { grid: { display: false }, ticks: { font: { size: 11, weight: '700' } } }
                        }
                    }
                });
            } else {
                charts.dca.data.datasets[0].data = vals;
                charts.dca.update('none');
            }
        }
    }

    function addValDropRisk(beforeVal, afterVal, dropRatio) {
        return Math.max(0, (afterVal - beforeVal) * dropRatio);
    }

    /** [서브탭 3] 복구 기간 & 월 적립식 로드맵 계산 */
    function updateRoadmapCalculator() {
        const initial = Math.max(0, parseCleanNumber(document.getElementById('roadInitial').value, 0));
        const current = Math.max(0, parseCleanNumber(document.getElementById('roadCurrent').value, 0));
        const inputRate = Math.max(0, parseCleanNumber(document.getElementById('roadRate').value, 0));
        const monthlyAdd = Math.max(0, parseCleanNumber(document.getElementById('roadMonthlyAdd').value, 0));

        document.getElementById('roadInitialReadable').textContent = initial > 0
            ? formatReadableInputValue(initial, 'money')
            : '';
        if (current > 0 && initial > 0) {
            const pct = ((current - initial) / initial) * 100;
            document.getElementById('roadCurrentReadable').textContent = `${formatReadableInputValue(current, 'money')} (${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%)`;
        } else {
            document.getElementById('roadCurrentReadable').textContent = current > 0
                ? formatReadableInputValue(current, 'money')
                : '';
        }
        document.getElementById('roadMonthlyAddReadable').textContent = monthlyAdd > 0
            ? `${formatReadableInputValue(monthlyAdd, 'money')} (연 ${formatMoney(monthlyAdd * 12)})`
            : '';
        refreshAllReadableHints();

        if (initial <= 0 || current <= 0 || inputRate <= 0) {
            document.getElementById('roadTimeWithAdd').textContent = '입력 대기';
            document.getElementById('roadTimePure').textContent = '-';
            document.getElementById('roadSavedMonths').textContent = '원금·현재금액·목표 수익률을 입력하세요';
            document.getElementById('roadFinalPrincipal').textContent = formatMoney(0);
            document.getElementById('roadTotalAddedText').textContent = '추가 납입 합계 포함';
            if (charts.roadmap) {
                charts.roadmap.data.labels = ['현재'];
                charts.roadmap.data.datasets[0].data = [0];
                charts.roadmap.data.datasets[1].data = [0];
                charts.roadmap.update('none');
            }
            return;
        }

        // 월 복리 이자율 환산
        const monthlyRate = state.roadmapPeriod === 'year'
            ? Math.pow(1 + inputRate / 100, 1 / 12) - 1
            : inputRate / 100;

        // 1) 적립식 포함 시뮬레이션 (최대 600개월)
        let balWith = current;
        let prinWith = initial;
        let monthsWith = 0;
        const labels = ['현재'];
        const balSeries = [balWith];
        const prinSeries = [prinWith];

        while (balWith < prinWith && monthsWith < 600) {
            monthsWith += 1;
            balWith = balWith * (1 + monthlyRate) + monthlyAdd;
            prinWith += monthlyAdd;
            labels.push(`${monthsWith}개월`);
            balSeries.push(Math.round(balWith));
            prinSeries.push(Math.round(prinWith));
        }

        // 도달 직후 2개월 정도 더 그려 교차점을 명확히 시각화
        const extraTail = Math.min(4, 600 - monthsWith);
        for (let i = 0; i < extraTail; i++) {
            const m = monthsWith + i + 1;
            balWith = balWith * (1 + monthlyRate) + monthlyAdd;
            prinWith += monthlyAdd;
            labels.push(`${m}개월`);
            balSeries.push(Math.round(balWith));
            prinSeries.push(Math.round(prinWith));
        }

        // 2) 순수 복리(추가 납입 없음) 시뮬레이션
        let balPure = current;
        let monthsPure = 0;
        while (balPure < initial && monthsPure < 600) {
            monthsPure += 1;
            balPure = balPure * (1 + monthlyRate);
        }

        const savedMonths = Math.max(0, monthsPure - monthsWith);

        document.getElementById('roadTimeWithAdd').textContent = formatMonthsToKorean(monthsWith);
        document.getElementById('roadTimePure').textContent = formatMonthsToKorean(monthsPure);
        document.getElementById('roadSavedMonths').textContent = monthlyAdd > 0
            ? `적립 없을 때보다 ${formatMonthsToKorean(savedMonths)} 단축`
            : '추가 납입금 없음 (순수 복리)';

        const totalPrincipalAtRecovery = initial + monthlyAdd * monthsWith;
        document.getElementById('roadFinalPrincipal').textContent = formatMoney(totalPrincipalAtRecovery);
        document.getElementById('roadTotalAddedText').textContent =
            `추가 납입 ${formatMoney(monthlyAdd * monthsWith)} 포함`;

        // 차트 데이터 샘플링 (포인트가 너무 많으면 최대 40개로 간추림)
        const step = Math.max(1, Math.floor(labels.length / 40));
        const sampledLabels = [];
        const sampledBal = [];
        const sampledPrin = [];
        for (let i = 0; i < labels.length; i += step) {
            sampledLabels.push(labels[i]);
            sampledBal.push(balSeries[i]);
            sampledPrin.push(prinSeries[i]);
        }
        if (sampledLabels[sampledLabels.length - 1] !== labels[labels.length - 1]) {
            sampledLabels.push(labels[labels.length - 1]);
            sampledBal.push(balSeries[balSeries.length - 1]);
            sampledPrin.push(prinSeries[prinSeries.length - 1]);
        }

        const canvas = document.getElementById('roadmapChart');
        if (canvas && typeof Chart !== 'undefined') {
            if (!charts.roadmap) {
                charts.roadmap = new Chart(canvas, {
                    type: 'line',
                    data: {
                        labels: sampledLabels,
                        datasets: [
                            {
                                label: '예상 평가 자산',
                                data: sampledBal,
                                borderColor: '#10b981',
                                backgroundColor: 'rgba(16, 185, 129, 0.12)',
                                borderWidth: 3,
                                fill: true,
                                pointRadius: 1.5,
                                tension: 0.25
                            },
                            {
                                label: '누적 투입 원금 (본전선)',
                                data: sampledPrin,
                                borderColor: '#f43f5e',
                                borderDash: [6, 5],
                                borderWidth: 2,
                                fill: false,
                                pointRadius: 0
                            }
                        ]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        animation: { duration: 150 },
                        interaction: { mode: 'index', intersect: false },
                        scales: {
                            y: {
                                ticks: {
                                    callback: (v) => formatMoney(v),
                                    font: { size: 10 }
                                },
                                grid: { color: '#f1f5f9' }
                            },
                            x: { grid: { display: false }, ticks: { font: { size: 10 }, maxTicksLimit: 10 } }
                        }
                    }
                });
            } else {
                charts.roadmap.data.labels = sampledLabels;
                charts.roadmap.data.datasets[0].data = sampledBal;
                charts.roadmap.data.datasets[1].data = sampledPrin;
                charts.roadmap.update('none');
            }
        }
    }

    /** [서브탭 4] 손절 vs 존버(교체매매) 비교기 */
    function updateCompareCalculator() {
        const initial = Math.max(0, parseCleanNumber(document.getElementById('cmpInitial').value, 0));
        const lossPct = clamp(parseCleanNumber(document.getElementById('cmpLossPct').value, 0), 0, 95);
        const holdRate = parseCleanNumber(document.getElementById('cmpHoldRate').value, 0) / 100;
        const switchRate = parseCleanNumber(document.getElementById('cmpSwitchRate').value, 0) / 100;
        const switchFee = clamp(parseCleanNumber(document.getElementById('cmpSwitchFee').value, 0), 0, 20) / 100;
        const years = Math.max(1, Math.round(parseCleanNumber(document.getElementById('cmpHorizon').value, 5)));

        document.getElementById('cmpHorizonLabel').textContent = `${years}년 후 기준`;
        document.getElementById('cmpInitialReadable').textContent = initial > 0
            ? formatReadableInputValue(initial, 'money')
            : '';
        document.getElementById('cmpRemainReadable').textContent = initial > 0
            ? `남은 금액 ${formatMoney(initial * (1 - lossPct / 100))}`
            : '';
        refreshAllReadableHints();

        if (initial <= 0 || lossPct <= 0) {
            document.getElementById('cmpHoldEndVal').textContent = formatMoney(0);
            document.getElementById('cmpHoldBreak').textContent = '원금과 손실률 입력 대기';
            document.getElementById('cmpSwitchEndVal').textContent = formatMoney(0);
            document.getElementById('cmpSwitchBreak').textContent = '원금과 손실률 입력 대기';
            document.getElementById('cmpDiffVal').textContent = formatMoney(0);
            document.getElementById('cmpWinnerText').textContent = '조건을 입력하면 비교가 시작됩니다';
            if (charts.compare) {
                charts.compare.data.labels = ['현재'];
                charts.compare.data.datasets[0].data = [0];
                charts.compare.data.datasets[1].data = [0];
                charts.compare.data.datasets[2].data = [0];
                charts.compare.update('none');
            }
            return;
        }

        const startRemain = initial * (1 - lossPct / 100);
        const switchStart = startRemain * (1 - switchFee);

        const labels = ['현재'];
        const holdSeries = [Math.round(startRemain)];
        const switchSeries = [Math.round(switchStart)];
        const originSeries = [Math.round(initial)];

        for (let y = 1; y <= years; y++) {
            labels.push(`${y}년`);
            holdSeries.push(Math.round(startRemain * Math.pow(1 + holdRate, y)));
            switchSeries.push(Math.round(switchStart * Math.pow(1 + switchRate, y)));
            originSeries.push(Math.round(initial));
        }

        const holdEnd = holdSeries[holdSeries.length - 1];
        const switchEnd = switchSeries[switchSeries.length - 1];
        const diff = switchEnd - holdEnd;

        const holdBreakYears = holdRate > 0 && startRemain < initial
            ? Math.log(initial / startRemain) / Math.log(1 + holdRate)
            : (startRemain >= initial ? 0 : Infinity);
        const switchBreakYears = switchRate > 0 && switchStart < initial
            ? Math.log(initial / switchStart) / Math.log(1 + switchRate)
            : (switchStart >= initial ? 0 : Infinity);

        document.getElementById('cmpHoldEndVal').textContent = formatMoney(holdEnd);
        document.getElementById('cmpHoldBreak').textContent = Number.isFinite(holdBreakYears)
            ? `본전까지 ${holdBreakYears.toFixed(1)}년` : '수익률 ≤ 0% (본전 불가)';

        document.getElementById('cmpSwitchEndVal').textContent = formatMoney(switchEnd);
        document.getElementById('cmpSwitchBreak').textContent = Number.isFinite(switchBreakYears)
            ? `본전까지 ${switchBreakYears.toFixed(1)}년` : '수익률 ≤ 0% (본전 불가)';

        document.getElementById('cmpDiffVal').textContent =
            `${diff >= 0 ? '+' : '-'}${formatMoney(Math.abs(diff))}`;
        document.getElementById('cmpWinnerText').textContent = diff > 0
            ? `${years}년 후 교체 매매(전략 B)가 유리`
            : (diff < 0 ? `${years}년 후 기존 보유(전략 A)가 유리` : '두 전략 결과 동일');

        const canvas = document.getElementById('compareChart');
        if (canvas && typeof Chart !== 'undefined') {
            if (!charts.compare) {
                charts.compare = new Chart(canvas, {
                    type: 'line',
                    data: {
                        labels,
                        datasets: [
                            {
                                label: '전략 B (손절 후 교체)',
                                data: switchSeries,
                                borderColor: '#4f46e5',
                                backgroundColor: 'rgba(79, 70, 229, 0.1)',
                                borderWidth: 3,
                                fill: true,
                                tension: 0.2
                            },
                            {
                                label: '전략 A (기존 종목 존버)',
                                data: holdSeries,
                                borderColor: '#64748b',
                                borderWidth: 2.5,
                                fill: false,
                                tension: 0.2
                            },
                            {
                                label: '원금 기준선',
                                data: originSeries,
                                borderColor: '#e11d48',
                                borderDash: [5, 5],
                                borderWidth: 1.5,
                                pointRadius: 0,
                                fill: false
                            }
                        ]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        animation: { duration: 150 },
                        interaction: { mode: 'index', intersect: false },
                        scales: {
                            y: {
                                ticks: { callback: (v) => formatMoney(v), font: { size: 10 } },
                                grid: { color: '#f1f5f9' }
                            },
                            x: { grid: { display: false } }
                        }
                    }
                });
            } else {
                charts.compare.data.labels = labels;
                charts.compare.data.datasets[0].data = switchSeries;
                charts.compare.data.datasets[1].data = holdSeries;
                charts.compare.data.datasets[2].data = originSeries;
                charts.compare.update('none');
            }
        }
    }

    // =========================================================================
    // 6. [서브탭 5] 시나리오 암호화 저장 보드 (macOS · Windows · Web Crypto 전 플랫폼)
    // =========================================================================

    const WEB_CIPHER_KEY = 'loss_recovery_scenarios_enc_v21';
    const WEB_KEY_DB = 'loss_recovery_keystore_db';
    const WEB_KEY_STORE = 'keys';
    const WEB_KEY_ID = 'aes256_master';

    /** 현재 실행 환경에서 작동 중인 보안 암호화 엔진 이름을 반환합니다. */
    function getActiveCryptoEngineName() {
        if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.scenarioStore) {
            return 'Apple CryptoKit (AES-256-GCM · 비영구 웹캐시)';
        }
        if (window.desktopScenarioStore && window.desktopScenarioStore.engineName) {
            return window.desktopScenarioStore.engineName;
        }
        if (window.crypto && window.crypto.subtle && window.indexedDB) {
            return 'Web Crypto API (AES-256-GCM · 비추출 로컬 키)';
        }
        return '세션 메모리 전용 (디스크에 평문 미저장)';
    }

    /** IndexedDB에서 추출 불가능한(extractable: false) AES-256-GCM 키를 가져오거나 새로 만듭니다. */
    function getOrCreateWebCryptoKey() {
        return new Promise((resolve, reject) => {
            const req = indexedDB.open(WEB_KEY_DB, 1);
            req.onupgradeneeded = () => {
                if (!req.result.objectStoreNames.contains(WEB_KEY_STORE)) {
                    req.result.createObjectStore(WEB_KEY_STORE);
                }
            };
            req.onerror = () => reject(req.error);
            req.onsuccess = async () => {
                const db = req.result;
                try {
                    const txRead = db.transaction(WEB_KEY_STORE, 'readonly');
                    const getReq = txRead.objectStore(WEB_KEY_STORE).get(WEB_KEY_ID);
                    getReq.onsuccess = async () => {
                        if (getReq.result) {
                            resolve(getReq.result);
                            return;
                        }
                        try {
                            const newKey = await window.crypto.subtle.generateKey(
                                { name: 'AES-GCM', length: 256 },
                                false, // 보안 핵심: JS에서 원본 키 바이트를 추출할 수 없도록 차단
                                ['encrypt', 'decrypt']
                            );
                            const txWrite = db.transaction(WEB_KEY_STORE, 'readwrite');
                            txWrite.objectStore(WEB_KEY_STORE).put(newKey, WEB_KEY_ID);
                            txWrite.oncomplete = () => resolve(newKey);
                            txWrite.onerror = () => reject(txWrite.error);
                        } catch (err) {
                            reject(err);
                        }
                    };
                    getReq.onerror = () => reject(getReq.error);
                } catch (err) {
                    reject(err);
                }
            };
        });
    }

    function bytesToBase64(bytes) {
        let bin = '';
        for (let i = 0; i < bytes.length; i++) {
            bin += String.fromCharCode(bytes[i]);
        }
        return btoa(bin);
    }

    function base64ToBytes(b64) {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) {
            bytes[i] = bin.charCodeAt(i);
        }
        return bytes;
    }

    /** 브라우저/PWA 환경에서 Web Crypto AES-256-GCM으로 시나리오 목록을 암호화 저장합니다. */
    async function saveWebEncryptedScenarios(jsonText) {
        if (!(window.crypto && window.crypto.subtle && window.indexedDB)) return;
        const key = await getOrCreateWebCryptoKey();
        const iv = window.crypto.getRandomValues(new Uint8Array(12));
        const encoded = new TextEncoder().encode(jsonText);
        const cipherBuf = await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
        const payload = {
            iv: bytesToBase64(iv),
            data: bytesToBase64(new Uint8Array(cipherBuf))
        };
        localStorage.setItem(WEB_CIPHER_KEY, JSON.stringify(payload));
    }

    /** 삭제 이력(Tombstone) 객체를 정규화하고 90일 초과 기록을 정리합니다. */
    function sanitizeTombstoneMap(rawMap) {
        const clean = {};
        if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return clean;
        const cutoffMs = Date.now() - 90 * 24 * 60 * 60 * 1000;
        Object.keys(rawMap).forEach((key) => {
            const ts = Number(rawMap[key]);
            if (key && Number.isFinite(ts) && ts > cutoffMs) {
                clean[String(key)] = ts;
            }
        });
        return clean;
    }

    /** 기존 v1(배열)과 v2(통합 금고 객체) 데이터를 안전하게 파싱·마이그레이션합니다. */
    function parseVaultData(parsed) {
        if (Array.isArray(parsed)) {
            return { scenarios: parsed, stocks: [], privacyMode: false, lastSession: null, deletedStockIds: {}, deletedScenarioIds: {}, vaultUpdatedAtMs: 0, fxRate: 1400, fxDate: '', fxSource: 'default', fxProvider: '', stockSortMode: 'custom', localAuthState: null };
        }
        if (parsed && typeof parsed === 'object') {
            const savedFx = Number(parsed.fxRate);
            const rawVaultTs = Number(parsed.vaultUpdatedAtMs);
            const validSortModes = ['custom', 'costDesc', 'costAsc', 'nameAsc', 'currency', 'recent'];
            return {
                scenarios: Array.isArray(parsed.scenarios) ? parsed.scenarios : [],
                stocks: Array.isArray(parsed.stocks) ? parsed.stocks : [],
                privacyMode: Boolean(parsed.privacyMode),
                lastSession: parsed.lastSession && typeof parsed.lastSession === 'object' ? parsed.lastSession : null,
                deletedStockIds: sanitizeTombstoneMap(parsed.deletedStockIds),
                deletedScenarioIds: sanitizeTombstoneMap(parsed.deletedScenarioIds),
                vaultUpdatedAtMs: Number.isFinite(rawVaultTs) && rawVaultTs > 0 ? rawVaultTs : 0,
                fxRate: Number.isFinite(savedFx) && savedFx >= 800 && savedFx <= 3000 ? roundFxRate(savedFx) : 1400,
                fxDate: typeof parsed.fxDate === 'string' ? parsed.fxDate : '',
                fxSource: typeof parsed.fxSource === 'string' ? parsed.fxSource : 'default',
                fxProvider: typeof parsed.fxProvider === 'string' ? parsed.fxProvider : '',
                stockSortMode: validSortModes.includes(parsed.stockSortMode) ? parsed.stockSortMode : 'custom',
                localAuthState: parsed.localAuthState && typeof parsed.localAuthState === 'object' ? parsed.localAuthState : null
            };
        }
        return { scenarios: [], stocks: [], privacyMode: false, lastSession: null, deletedStockIds: {}, deletedScenarioIds: {}, vaultUpdatedAtMs: 0, fxRate: 1400, fxDate: '', fxSource: 'default', fxProvider: '', stockSortMode: 'custom', localAuthState: null };
    }

    /** 현재 시뮬레이터 + 목표 주가 수익 탭의 입력 스냅샷을 직렬화합니다. */
    function buildCurrentSessionSnapshot() {
        const profitBuyPrice = Math.max(0, parseCleanNumber(document.getElementById('profitBuyPrice')?.value, 0));
        const profitShares = Math.max(0, parseCleanNumber(document.getElementById('profitShares')?.value, 0));
        const profitCurPrice = Math.max(0, parseCleanNumber(document.getElementById('profitCurPrice')?.value, 0));
        const profitTargetPrice = Math.max(0, parseCleanNumber(document.getElementById('profitTargetPrice')?.value, 0));
        const hasMainData = state.capital > 0 || state.lossPct > 0 || state.holdings.some(h => h.name || h.unitPrice > 0 || h.shares > 0);
        const hasProfitData = profitBuyPrice > 0 || profitShares > 0 || profitCurPrice > 0 || profitTargetPrice > 0;
        if (!hasMainData && !hasProfitData) {
            return null;
        }
        return {
            savedAt: new Date().toISOString(),
            currency: state.currency,
            capitalMode: state.capitalMode,
            holdings: state.holdings.map(h => ({
                id: h.id,
                name: String(h.name || ''),
                unitPrice: Number(h.unitPrice) || 0,
                shares: Number(h.shares) || 0,
                curPrice: Math.max(0, Number(h.curPrice) || 0)
            })),
            capital: state.capital,
            lossPct: state.lossPct,
            feeEnabled: state.feeEnabled,
            feePct: state.feePct,
            simBuyFxRate: Number(state.simBuyFxRate) || 0,
            profit: {
                buyPrice: profitBuyPrice,
                shares: profitShares,
                curPrice: profitCurPrice,
                targetPrice: profitTargetPrice,
                buyFxRate: Number(state.profitBuyFxRate) || 0,
                taxEnabled: Boolean(document.getElementById('toggleProfitTax')?.checked),
                curTaxEnabled: Boolean(document.getElementById('toggleProfitCurTax')?.checked),
                feePct: document.getElementById('profitFeePct')?.value || '',
                usTaxEnabled: Boolean(document.getElementById('toggleUsTax')?.checked),
                fxRate: document.getElementById('profitFxRate')?.value || ''
            }
        };
    }

    /** 브라우저/PWA 환경에서 Web Crypto AES-256-GCM 암호문을 복호화합니다 (v1·v2 공용). */
    async function loadWebEncryptedVault() {
        if (!(window.crypto && window.crypto.subtle && window.indexedDB)) return parseVaultData(null);
        const raw = localStorage.getItem(WEB_CIPHER_KEY);
        if (!raw) return parseVaultData(null);
        const payload = JSON.parse(raw);
        const key = await getOrCreateWebCryptoKey();
        const iv = base64ToBytes(payload.iv);
        const cipherBytes = base64ToBytes(payload.data);
        const plainBuf = await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipherBytes);
        const decoded = new TextDecoder().decode(plainBuf);
        return parseVaultData(JSON.parse(decoded));
    }

    let sessionAutoSaveTimer = null;

    /** 입력 변경 직후 600ms 디바운스로 마지막 작업 스냅샷을 로컬 암호화 금고에 안전하게 자동 저장합니다 (클라우드 동기화 미유발). */
    function scheduleSessionAutoSave() {
        if (!state.vaultLoaded) return;
        if (sessionAutoSaveTimer) clearTimeout(sessionAutoSaveTimer);
        sessionAutoSaveTimer = setTimeout(() => {
            persistVault(true, { skipCloudSync: true });
        }, 600);
    }

    /** 저장된 직전 작업 스냅샷(lastSession)을 화면 입력란에 복원합니다. */
    function applyLastSession(session) {
        if (!session || typeof session !== 'object') return;
        if (session.currency === 'USD' || session.currency === 'KRW') {
            if (state.currency !== session.currency) {
                window.setCurrency(session.currency);
            }
        }
        state.capitalMode = session.capitalMode === 'direct' ? 'direct' : 'shares';
        if (Array.isArray(session.holdings) && session.holdings.length > 0) {
            state.holdings = session.holdings.map((h, i) => ({
                id: Number(h.id) || (i + 1),
                name: String(h.name || ''),
                unitPrice: Math.max(0, Number(h.unitPrice) || 0),
                shares: Math.max(0, Number(h.shares) || 0),
                curPrice: Math.max(0, Number(h.curPrice) || 0)
            }));
            const maxId = state.holdings.reduce((m, item) => Math.max(m, item.id), 0);
            state.nextHoldingId = Math.max(2, maxId + 1);
        }
        state.capital = Math.max(0, Number(session.capital) || 0);
        state.lossPct = clamp(Number(session.lossPct) || 0, 0, 99.9);
        state.feeEnabled = Boolean(session.feeEnabled);
        state.feePct = clamp(Number(session.feePct) || 0.20, 0, 20);
        state.simBuyFxRate = roundFxRate(session.simBuyFxRate);
        const simBuyFxEl = document.getElementById('simBuyFxInput');
        if (simBuyFxEl) {
            simBuyFxEl.value = formatFxRateInput(state.simBuyFxRate);
        }

        const toggleFeeEl = document.getElementById('toggleFee');
        const feeBoxEl = document.getElementById('feeOptionsBox');
        const inputFeePctEl = document.getElementById('inputFeePct');
        if (toggleFeeEl) toggleFeeEl.checked = state.feeEnabled;
        if (feeBoxEl) feeBoxEl.classList.toggle('hidden', !state.feeEnabled);
        if (inputFeePctEl) inputFeePctEl.value = state.feePct;

        renderHoldingsList();
        window.setCapitalMode(state.capitalMode);
        updateSharesSummaryOnly();
        if (state.capitalMode === 'direct') {
            updateSimulatorUI('restore');
        }

        if (session.profit && typeof session.profit === 'object') {
            const p = session.profit;
            const buyEl = document.getElementById('profitBuyPrice');
            const shEl = document.getElementById('profitShares');
            const curEl = document.getElementById('profitCurPrice');
            const tgtEl = document.getElementById('profitTargetPrice');
            if (buyEl) buyEl.value = formatInputAmountOrEmpty(Number(p.buyPrice) || 0);
            if (shEl) shEl.value = formatCountOrEmpty(Number(p.shares) || 0);
            if (curEl) curEl.value = formatInputAmountOrEmpty(Number(p.curPrice) || 0);
            if (tgtEl) tgtEl.value = formatInputAmountOrEmpty(Number(p.targetPrice) || 0);
            state.profitBuyFxRate = roundFxRate(p.buyFxRate);
            const profitBuyFxEl = document.getElementById('profitBuyFxInput');
            if (profitBuyFxEl) {
                profitBuyFxEl.value = formatFxRateInput(state.profitBuyFxRate);
            }

            const taxToggle = document.getElementById('toggleProfitTax');
            const curTaxToggle = document.getElementById('toggleProfitCurTax');
            const taxBox = document.getElementById('profitTaxBox');
            const feeInput = document.getElementById('profitFeePct');
            const usToggle = document.getElementById('toggleUsTax');
            const fxRow = document.getElementById('usTaxFxRow');
            const fxInput = document.getElementById('profitFxRate');
            if (taxToggle) taxToggle.checked = Boolean(p.taxEnabled);
            if (curTaxToggle) curTaxToggle.checked = Boolean(p.curTaxEnabled);
            if (taxBox) taxBox.classList.toggle('hidden', !(Boolean(p.taxEnabled) || Boolean(p.curTaxEnabled)));
            if (feeInput) feeInput.value = p.feePct || '';
            if (usToggle) usToggle.checked = Boolean(p.usTaxEnabled);
            if (fxRow) fxRow.classList.toggle('hidden', !Boolean(p.usTaxEnabled));
            if (fxInput) fxInput.value = p.fxRate || '';
            updateProfitSimulator('restore');
        }
    }

    /** 로드된 통합 금고 상태를 앱 전역에 적용합니다. */
    function applyVaultPayload(vault) {
        state.scenarios = vault.scenarios;
        state.stocks = vault.stocks;
        state.privacyMode = Boolean(vault.privacyMode);
        state.lastSession = vault.lastSession;
        state.deletedStockIds = vault.deletedStockIds || {};
        state.deletedScenarioIds = vault.deletedScenarioIds || {};
        state.vaultUpdatedAtMs = Number(vault.vaultUpdatedAtMs) || 0;
        state.fxRate = vault.fxRate > 0 ? roundFxRate(vault.fxRate) : 1400;
        state.fxDate = vault.fxDate || '';
        state.fxSource = vault.fxSource || 'default';
        state.fxProvider = vault.fxProvider || '';
        state.stockSortMode = vault.stockSortMode || 'custom';
        state.localAuthState = vault.localAuthState && typeof vault.localAuthState === 'object' ? vault.localAuthState : null;
        state.vaultLoaded = true;

        if (window.CloudSync && typeof window.CloudSync.hydrateLocalAuthState === 'function') {
            window.CloudSync.hydrateLocalAuthState(state.localAuthState);
        }

        const sortSelectEl = document.getElementById('stockSortSelect');
        if (sortSelectEl) sortSelectEl.value = state.stockSortMode;
        if (typeof syncPrivacyUI === 'function') syncPrivacyUI();
        if (typeof syncFxPanelsUI === 'function') syncFxPanelsUI();
        if (vault.lastSession) {
            applyLastSession(vault.lastSession);
        } else {
            updateSimulatorUI('restore');
            updateProfitSimulator('restore');
        }
        renderScenarioTable();
        if (typeof renderStocksUI === 'function') renderStocksUI();

        // 오늘(KST) 환율이 아직 갱신되지 않았거나 구 글로벌 환율 캐시인 경우(수동 고정 제외) Npay 증권 최신 환율 자동 조회
        const todayStr = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
        if (state.fxSource !== 'manual' && (state.fxDate !== todayStr || state.fxProvider !== 'npay-hana') && typeof window.refreshLiveFxRate === 'function') {
            window.refreshLiveFxRate(true);
        }
    }

    /** 플랫폼별(macOS CryptoKit -> Windows DPAPI -> Web Crypto AES-256-GCM) 저장소에서 통합 금고를 불러옵니다. */
    async function loadScenarios() {
        const macBridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.scenarioStore;
        if (macBridge) {
            macBridge.postMessage({ action: 'load' });
            return;
        }
        if (window.desktopScenarioStore) {
            try {
                const jsonStr = await window.desktopScenarioStore.load();
                const vault = parseVaultData(JSON.parse(jsonStr));
                applyVaultPayload(vault);
            } catch (e) {
                applyVaultPayload(parseVaultData(null));
            }
            return;
        }
        try {
            const vault = await loadWebEncryptedVault();
            applyVaultPayload(vault);
        } catch (e) {
            applyVaultPayload(parseVaultData(null));
        }
    }

    /** 현재 앱 상태 전체를 통합 금고 v2 JSON 객체로 조립합니다 (로컬 저장 · 클라우드 동기화 공용). */
    function buildVaultPayload(includeSession = true, options = {}) {
        const nextSession = includeSession ? buildCurrentSessionSnapshot() : state.lastSession;
        state.lastSession = nextSession;
        const payload = {
            version: 2,
            scenarios: state.scenarios,
            stocks: state.stocks,
            privacyMode: state.privacyMode,
            fxRate: state.fxRate,
            fxDate: state.fxDate,
            fxSource: state.fxSource,
            fxProvider: state.fxProvider,
            stockSortMode: state.stockSortMode,
            lastSession: nextSession,
            deletedStockIds: state.deletedStockIds || {},
            deletedScenarioIds: state.deletedScenarioIds || {},
            vaultUpdatedAtMs: state.vaultUpdatedAtMs || Date.now()
        };
        // 로그인 세션과 간편 잠금(PIN·생체인증) 메타데이터는 기기 로컬 암호화 금고에만 보관하고 클라우드 업로드에서는 제외합니다.
        if (!options.forCloud && state.localAuthState) {
            payload.localAuthState = state.localAuthState;
        }
        return payload;
    }

    /** CloudSync 모듈이 세션·PIN·생체인증 메타데이터를 로컬 암호화 금고에 안전하게 보관하기 위한 저장 콜백 */
    window.__saveLocalAuthState = function (nextAuthState) {
        state.localAuthState = (nextAuthState && typeof nextAuthState === 'object') ? nextAuthState : null;
        if (state.vaultLoaded) {
            persistVault(false, { skipCloudSync: true });
        }
    };

    /** 시나리오·보유 종목·프라이버시 설정·최근 세션을 통합 금고 v2 JSON으로 암호화 저장합니다. */
    async function persistVault(includeSession = true, options = {}) {
        // 원격 병합 반영이나 로컬 인증 메타 저장이 아닌 실제 사용자 편집일 때만 전역 수정 시각을 갱신
        if (!options.skipCloudSync) {
            state.vaultUpdatedAtMs = Date.now();
        }
        const vaultObj = buildVaultPayload(includeSession);
        const json = JSON.stringify(vaultObj);
        const macBridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.scenarioStore;
        if (macBridge) {
            macBridge.postMessage({
                action: 'save',
                payloadBase64: encodeBase64Utf8(json)
            });
        } else if (window.desktopScenarioStore) {
            try {
                await window.desktopScenarioStore.save(json);
            } catch (e) {
                console.error('Windows 암호화 저장 실패:', e);
            }
        } else {
            try {
                await saveWebEncryptedScenarios(json);
            } catch (e) {
                console.error('웹 암호화 저장 실패(세션 메모리로만 유지):', e);
            }
        }

        if (!options.skipCloudSync && window.CloudSync && typeof window.CloudSync.onLocalVaultChanged === 'function') {
            window.CloudSync.onLocalVaultChanged();
        }
    }

    /** 클라우드 동기화 및 암호화 백업 내보내기용 금고 스냅샷 반환 (로컬 인증 메타 제외) */
    window.__exportVaultForSync = function () {
        return buildVaultPayload(true, { forCloud: true });
    };

    /** 현재 사용자가 input/textarea/select를 입력 중인지 확인합니다. */
    function isInputCurrentlyFocused() {
        const ae = document.activeElement;
        return Boolean(ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT'));
    }

    /** 원격 클라우드 또는 암호화 코드/파일에서 병합된 금고 데이터를 앱 상태와 로컬 저장소에 반영 (입력 포커스 보호) */
    window.__applySyncedVault = async function (mergedVault, options = {}) {
        const prevVaultTs = Number(state.vaultUpdatedAtMs) || 0;
        const safeVault = parseVaultData(mergedVault);
        state.stocks = safeVault.stocks;
        state.scenarios = safeVault.scenarios;
        state.deletedStockIds = safeVault.deletedStockIds || {};
        state.deletedScenarioIds = safeVault.deletedScenarioIds || {};
        state.vaultUpdatedAtMs = Number(safeVault.vaultUpdatedAtMs) || prevVaultTs;

        // 원격 변경 시각이 더 최신인 경우 정렬/프라이버시/환율 설정도 자동 동기화 반영
        if (safeVault.vaultUpdatedAtMs > prevVaultTs) {
            state.privacyMode = Boolean(safeVault.privacyMode);
            if (safeVault.fxRate > 0) {
                state.fxRate = roundFxRate(safeVault.fxRate);
                state.fxDate = safeVault.fxDate || state.fxDate;
                state.fxSource = safeVault.fxSource || state.fxSource;
                state.fxProvider = safeVault.fxProvider || state.fxProvider;
            }
            if (typeof syncPrivacyUI === 'function') syncPrivacyUI();
            if (typeof syncFxPanelsUI === 'function') syncFxPanelsUI();
        }

        if (safeVault.stockSortMode) {
            state.stockSortMode = safeVault.stockSortMode;
            const sortSelectEl = document.getElementById('stockSortSelect');
            if (sortSelectEl) sortSelectEl.value = state.stockSortMode;
        }
        state.vaultLoaded = true;

        renderScenarioTable();
        if (typeof renderStocksUI === 'function') renderStocksUI();

        // 현재 입력 중이 아니고 preserveActiveInputs가 꺼져 있으며 메인 화면이 완전히 비어있는 초기 상태일 때만 lastSession 복원
        const isScreenBlank = state.capital === 0 && state.lossPct === 0 &&
            state.holdings.every(h => !h.name && Number(h.unitPrice) === 0 && Number(h.shares) === 0);
        if (!isInputCurrentlyFocused() && !options.preserveActiveInputs && isScreenBlank && safeVault.lastSession) {
            applyLastSession(safeVault.lastSession);
        }

        await persistVault(true, { skipCloudSync: true });
    };

    /** 기존 시나리오 저장 호환 래퍼 */
    async function persistScenarios() {
        return persistVault(true);
    }

    /** Swift에서 복호화된 금고 데이터(Base64 JSON)를 전달받을 때 호출되는 콜백 */
    window.__onNativeScenariosLoaded = function (base64Json) {
        try {
            const decoded = decodeBase64Utf8(base64Json);
            const vault = parseVaultData(JSON.parse(decoded));
            applyVaultPayload(vault);
        } catch (e) {
            applyVaultPayload(parseVaultData(null));
        }
    };

    window.__onNativeScenarioSaved = function (success) {
        if (!success) {
            alert('시나리오 암호화 저장 중 오류가 발생했습니다.');
        }
    };

    function createScenarioSnapshot(name, note) {
        const res = calculateCoreRecovery(state.capital, state.lossPct, state.feeEnabled, state.feePct);
        const nowTs = Date.now();
        return {
            id: `${nowTs}_${Math.random().toString(36).slice(2, 7)}`,
            name: (name || '').trim() || `시나리오 #${state.scenarios.length + 1}`,
            note: (note || '').trim(),
            currency: state.currency,
            capital: res.capital,
            lossPct: Number(res.lossPct.toFixed(2)),
            feeEnabled: state.feeEnabled,
            feePct: state.feePct,
            remainingAmount: res.remainingAmount,
            requiredGainPct: Number(res.requiredGainPct.toFixed(2)),
            createdAt: new Date(nowTs).toLocaleDateString('ko-KR'),
            updatedTs: nowTs
        };
    }

    function renderScenarioTable() {
        const tbody = document.getElementById('scenarioTableBody');
        const countEl = document.getElementById('scenarioCountText');
        if (!tbody || !countEl) return;

        countEl.textContent = `저장된 시나리오 ${state.scenarios.length}건`;

        if (state.scenarios.length === 0) {
            tbody.innerHTML = `
                <tr>
                    <td colspan="8" class="py-10 text-center text-slate-400">
                        아직 저장된 시나리오가 없습니다. 상단에서 현재 시뮬레이터 조건을 저장해 비교해 보세요.
                    </td>
                </tr>`;
            return;
        }

        tbody.innerHTML = state.scenarios.map(item => {
            const risk = getRiskInfo(item.lossPct);
            return `
                <tr class="hover:bg-slate-50 transition-colors">
                    <td class="py-3 px-4 font-bold text-slate-900 whitespace-nowrap">
                        ${escapeHTML(item.name)}
                        <div class="text-[10px] text-slate-400 font-normal">${escapeHTML(item.createdAt || '')}</div>
                    </td>
                    <td class="py-3 px-4 font-semibold text-slate-700 whitespace-nowrap tabular-nums">${escapeHTML(formatMoney(item.capital, item.currency))}</td>
                    <td class="py-3 px-4 font-bold text-rose-600 whitespace-nowrap tabular-nums">-${Number(item.lossPct).toFixed(1)}%</td>
                    <td class="py-3 px-4 font-semibold text-slate-800 whitespace-nowrap tabular-nums">${escapeHTML(formatMoney(item.remainingAmount, item.currency))}</td>
                    <td class="py-3 px-4 font-black text-amber-600 whitespace-nowrap tabular-nums">+${Number(item.requiredGainPct).toLocaleString('ko-KR')}%</td>
                    <td class="py-3 px-4 whitespace-nowrap">
                        <span class="inline-block px-2 py-0.5 rounded-full text-[11px] font-bold ${risk.badgeLight}">
                            ${escapeHTML(risk.label)}
                        </span>
                    </td>
                    <td class="py-3 px-4 text-slate-500 max-w-[180px] truncate">${escapeHTML(item.note || '-')}</td>
                    <td class="py-3 px-4 text-right space-x-1 no-print whitespace-nowrap">
                        <button type="button" onclick="window.loadScenarioItem('${escapeHTML(item.id)}')"
                            class="px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-bold whitespace-nowrap">
                            불러오기
                        </button>
                        <button type="button" onclick="window.deleteScenarioItem('${escapeHTML(item.id)}')"
                            class="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold whitespace-nowrap">
                            삭제
                        </button>
                    </td>
                </tr>`;
        }).join('');
    }

    // =========================================================================
    // 7. 전역 화면 전환 & 연동 액션 (HTML onclick 및 Swift Cmd+1/2/3 호출용)
    // =========================================================================

    /** 상단 4대 메인 메뉴 카드별 시그니처 컬러 테마 정의 (데스크톱 카드 + 모바일 하단 바 공용) */
    const MAIN_TAB_THEMES = {
        simulator: {
            activeBtn: 'main-tab-btn group flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl border bg-indigo-600 text-white border-indigo-600 shadow-md transition-all text-left',
            inactiveBtn: 'main-tab-btn group flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl border bg-white text-slate-800 border-slate-200/90 hover:border-indigo-300 hover:bg-indigo-50/50 shadow-xs transition-all text-left',
            activeIcon: 'main-tab-icon-box w-8 h-8 rounded-lg bg-white/20 text-white inline-flex items-center justify-center shrink-0 transition-colors',
            inactiveIcon: 'main-tab-icon-box w-8 h-8 rounded-lg bg-indigo-50 text-indigo-600 inline-flex items-center justify-center shrink-0 transition-colors',
            mobileActive: 'text-indigo-600',
            mobilePill: 'bg-indigo-50'
        },
        profit: {
            activeBtn: 'main-tab-btn group flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl border bg-emerald-600 text-white border-emerald-600 shadow-md transition-all text-left',
            inactiveBtn: 'main-tab-btn group flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl border bg-white text-slate-800 border-slate-200/90 hover:border-emerald-300 hover:bg-emerald-50/50 shadow-xs transition-all text-left',
            activeIcon: 'main-tab-icon-box w-8 h-8 rounded-lg bg-white/20 text-white inline-flex items-center justify-center shrink-0 transition-colors',
            inactiveIcon: 'main-tab-icon-box w-8 h-8 rounded-lg bg-emerald-50 text-emerald-600 inline-flex items-center justify-center shrink-0 transition-colors',
            mobileActive: 'text-emerald-600',
            mobilePill: 'bg-emerald-50'
        },
        lab: {
            activeBtn: 'main-tab-btn group flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl border bg-sky-600 text-white border-sky-600 shadow-md transition-all text-left',
            inactiveBtn: 'main-tab-btn group flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl border bg-white text-slate-800 border-slate-200/90 hover:border-sky-300 hover:bg-sky-50/50 shadow-xs transition-all text-left',
            activeIcon: 'main-tab-icon-box w-8 h-8 rounded-lg bg-white/20 text-white inline-flex items-center justify-center shrink-0 transition-colors',
            inactiveIcon: 'main-tab-icon-box w-8 h-8 rounded-lg bg-sky-50 text-sky-600 inline-flex items-center justify-center shrink-0 transition-colors',
            mobileActive: 'text-sky-600',
            mobilePill: 'bg-sky-50'
        },
        guide: {
            activeBtn: 'main-tab-btn group flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl border bg-amber-600 text-white border-amber-600 shadow-md transition-all text-left',
            inactiveBtn: 'main-tab-btn group flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl border bg-white text-slate-800 border-slate-200/90 hover:border-amber-300 hover:bg-amber-50/50 shadow-xs transition-all text-left',
            activeIcon: 'main-tab-icon-box w-8 h-8 rounded-lg bg-white/20 text-white inline-flex items-center justify-center shrink-0 transition-colors',
            inactiveIcon: 'main-tab-icon-box w-8 h-8 rounded-lg bg-amber-50 text-amber-600 inline-flex items-center justify-center shrink-0 transition-colors',
            mobileActive: 'text-amber-600',
            mobilePill: 'bg-amber-50'
        }
    };

    /** 스마트폰·데스크톱 공용 전단계(뒤로가기) 히스토리 스택 & 모달 상태 관리 */
    const navHistory = [];
    let isRestoringHistory = false;
    const NAV_STEP_LABELS = {
        simulator: '손실복구',
        profit: '목표수익',
        guide: '가이드',
        lab: '실험실',
        avg: '평단가',
        dca: '물타기',
        roadmap: '로드맵',
        compare: '손절비교',
        scenarios: '시나리오'
    };

    function pushBrowserHistoryState(meta) {
        try {
            if (window.history && typeof window.history.pushState === 'function' && window.location.protocol !== 'file:') {
                window.history.pushState(Object.assign({ lrsNav: true }, meta || {}), '');
            }
        } catch (_e) { /* ignore */ }
    }

    function getOpenModalName() {
        const order = ['syncModal', 'stocksModal', 'quickSaveModal', 'securityModal', 'installModal'];
        for (const id of order) {
            const el = document.getElementById(id);
            if (el && !el.classList.contains('hidden')) return id;
        }
        return null;
    }

    function closeTopOpenModal() {
        const openId = getOpenModalName();
        if (!openId) return false;
        if (openId === 'syncModal' && window.closeSyncModal) window.closeSyncModal();
        else if (openId === 'stocksModal') window.closeStocksModal();
        else if (openId === 'quickSaveModal') window.closeQuickSaveModal();
        else if (openId === 'securityModal') window.closeSecurityModal();
        else if (openId === 'installModal') window.closeInstallModal();
        return true;
    }

    function updateBackButtonUI() {
        const btn = document.getElementById('btnAppBack');
        const label = document.getElementById('labelAppBack');
        if (!btn || !label) return;

        const hasModal = Boolean(getOpenModalName());
        if (hasModal) {
            btn.classList.remove('hidden');
            label.textContent = '닫기';
            return;
        }
        if (navHistory.length === 0) {
            btn.classList.add('hidden');
            return;
        }
        const prev = navHistory[navHistory.length - 1];
        const prevName = prev.mainTab === 'lab'
            ? (NAV_STEP_LABELS[prev.labSubTab] || '실험실')
            : (NAV_STEP_LABELS[prev.mainTab] || '이전');
        label.textContent = prevName;
        btn.classList.remove('hidden');
    }

    window.__notifyModalOpened = function (modalName) {
        pushBrowserHistoryState({ modal: modalName });
        updateBackButtonUI();
    };

    window.__notifyModalClosed = function () {
        updateBackButtonUI();
    };

    /** 전단계로 돌아가기: 열린 모달 먼저 닫기 -> 직전 메인/서브 탭 복귀 */
    window.goBackStep = function () {
        if (closeTopOpenModal()) {
            updateBackButtonUI();
            return;
        }
        if (navHistory.length === 0) {
            updateBackButtonUI();
            return;
        }
        const prev = navHistory.pop();
        isRestoringHistory = true;
        try {
            window.switchMainTab(prev.mainTab, { fromHistory: true });
            if (prev.mainTab === 'lab' && prev.labSubTab) {
                window.switchLabSubTab(prev.labSubTab, { fromHistory: true });
            }
            if (typeof window.scrollTo === 'function') {
                window.scrollTo({ top: 0, behavior: 'smooth' });
            }
        } finally {
            isRestoringHistory = false;
            updateBackButtonUI();
        }
    };

    window.switchMainTab = function (tabName, opts = {}) {
        const prevMain = state.mainTab;
        const prevSub = state.labSubTab;
        if (!opts.fromHistory && !isRestoringHistory && prevMain && prevMain !== tabName) {
            const last = navHistory[navHistory.length - 1];
            if (!last || last.mainTab !== prevMain || last.labSubTab !== prevSub) {
                navHistory.push({ mainTab: prevMain, labSubTab: prevSub });
                if (navHistory.length > 30) navHistory.shift();
            }
            pushBrowserHistoryState({ mainTab: tabName, labSubTab: prevSub });
        }

        state.mainTab = tabName;
        const tabs = ['simulator', 'profit', 'lab', 'guide'];

        tabs.forEach(t => {
            const btn = document.getElementById(`mainTab-${t}`);
            const mobBtn = document.getElementById(`mobileTab-${t}`);
            const panel = document.getElementById(`panel-${t}`);
            if (!btn || !panel) return;

            const theme = MAIN_TAB_THEMES[t] || MAIN_TAB_THEMES.simulator;
            const iconBox = btn.querySelector('.main-tab-icon-box');
            const subEl = btn.querySelector('.main-tab-sub');
            const numEl = btn.querySelector('.main-tab-num');
            const isActive = t === tabName;

            if (isActive) {
                btn.className = theme.activeBtn;
                btn.setAttribute('aria-current', 'page');
                if (iconBox) iconBox.className = theme.activeIcon;
                if (subEl) subEl.className = 'main-tab-sub text-[10px] sm:text-[11px] text-white/85 font-medium truncate mt-0.5';
                if (numEl) numEl.className = 'main-tab-num hidden sm:inline-flex items-center justify-center w-5 h-5 rounded-md text-[10px] font-extrabold bg-white/20 text-white shrink-0';
                panel.classList.remove('hidden');
            } else {
                btn.className = theme.inactiveBtn;
                btn.removeAttribute('aria-current');
                if (iconBox) iconBox.className = theme.inactiveIcon;
                if (subEl) subEl.className = 'main-tab-sub text-[10px] sm:text-[11px] text-slate-500 font-medium truncate mt-0.5';
                if (numEl) numEl.className = 'main-tab-num hidden sm:inline-flex items-center justify-center w-5 h-5 rounded-md text-[10px] font-extrabold bg-slate-100 text-slate-500 shrink-0';
                panel.classList.add('hidden');
            }

            // 모바일 하단 고정 탭 바 활성/비활성 상태 동기화
            if (mobBtn) {
                const mobPill = mobBtn.querySelector('.mobile-tab-pill');
                const mobLabel = mobBtn.querySelector('span:last-child');
                if (isActive) {
                    mobBtn.className = `mobile-tab-btn flex flex-col items-center justify-center gap-1 px-1 py-1.5 ${theme.mobileActive} transition-colors`;
                    mobBtn.setAttribute('aria-current', 'page');
                    if (mobPill) mobPill.className = `mobile-tab-pill inline-flex items-center justify-center w-10 h-6 rounded-full ${theme.mobilePill} transition-colors`;
                    if (mobLabel) mobLabel.className = 'text-[11px] font-extrabold leading-none whitespace-nowrap';
                } else {
                    mobBtn.className = 'mobile-tab-btn flex flex-col items-center justify-center gap-1 px-1 py-1.5 text-slate-500 transition-colors';
                    mobBtn.removeAttribute('aria-current');
                    if (mobPill) mobPill.className = 'mobile-tab-pill inline-flex items-center justify-center w-10 h-6 rounded-full bg-transparent transition-colors';
                    if (mobLabel) mobLabel.className = 'text-[11px] font-semibold leading-none whitespace-nowrap';
                }
            }
        });

        // 가이드 탭 최초 진입 시에만 원본 guide.html 지연 로드 (Chart.js 0px 깨짐 방지)
        if (tabName === 'guide') {
            const frame = document.getElementById('guideFrame');
            if (frame && frame.dataset.loaded !== 'true') {
                frame.src = './guide.html';
                frame.dataset.loaded = 'true';
            }
        } else if (tabName === 'simulator') {
            updateSimulatorUI('tabSwitch');
        } else if (tabName === 'profit') {
            requestAnimationFrame(() => updateProfitSimulator('tabSwitch'));
        } else if (tabName === 'lab') {
            window.switchLabSubTab(state.labSubTab, { fromHistory: true });
        }
        updateBackButtonUI();
    };

    window.switchLabSubTab = function (subTab, opts = {}) {
        const prevSub = state.labSubTab;
        if (state.mainTab === 'lab' && !opts.fromHistory && !isRestoringHistory && prevSub && prevSub !== subTab) {
            const last = navHistory[navHistory.length - 1];
            if (!last || last.mainTab !== 'lab' || last.labSubTab !== prevSub) {
                navHistory.push({ mainTab: 'lab', labSubTab: prevSub });
                if (navHistory.length > 30) navHistory.shift();
            }
            pushBrowserHistoryState({ mainTab: 'lab', labSubTab: subTab });
        }

        state.labSubTab = subTab;
        const list = ['avg', 'dca', 'roadmap', 'compare', 'scenarios'];

        list.forEach(s => {
            const btn = document.getElementById(`subTab-${s}`);
            const panel = document.getElementById(`subPanel-${s}`);
            if (!btn || !panel) return;

            if (s === subTab) {
                btn.className = 'lab-sub-btn shrink-0 whitespace-nowrap inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold bg-slate-900 text-white shadow-sm transition-all';
                panel.classList.remove('hidden');
            } else {
                btn.className = 'lab-sub-btn shrink-0 whitespace-nowrap inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold text-slate-600 hover:bg-slate-100 transition-all';
                panel.classList.add('hidden');
            }
        });

        // 화면이 실제로 보이는 상태에서 차트와 수치를 갱신
        requestAnimationFrame(() => {
            if (subTab === 'avg') updateAvgCalculator();
            if (subTab === 'dca') updateDcaCalculator();
            if (subTab === 'roadmap') updateRoadmapCalculator();
            if (subTab === 'compare') updateCompareCalculator();
            if (subTab === 'scenarios') renderScenarioTable();
        });
        updateBackButtonUI();
    };

    window.setCurrency = function (curr) {
        if (state.currency === curr) return;
        state.currency = curr;

        const btnKrw = document.getElementById('currBtn-KRW');
        const btnUsd = document.getElementById('currBtn-USD');
        const fxFactor = getActiveFxRate();
        if (curr === 'USD') {
            btnUsd.className = 'h-full px-2.5 py-1 rounded-md text-xs font-bold bg-slate-900 text-white shadow-sm transition-all whitespace-nowrap shrink-0 leading-none';
            btnKrw.className = 'h-full px-2.5 py-1 rounded-md text-xs font-semibold text-slate-600 hover:text-slate-900 transition-all whitespace-nowrap shrink-0 leading-none';
            document.getElementById('capitalUnitPrefix').textContent = '$';
            document.getElementById('capitalUnitSuffix').textContent = 'USD';
            document.getElementById('inputCapital').placeholder = '예: 50,000';
            document.getElementById('inputLossAmount').placeholder = '예: 15,000';
            document.getElementById('inputCurrentValue').placeholder = '예: 35,000';
            if (state.unitPrice >= 1000) {
                state.unitPrice = Number((state.unitPrice / fxFactor).toFixed(2));
            }
            if (state.capital >= 1000000) {
                state.capital = Math.round(state.capital / fxFactor);
            }
            // 보유 종목 리스트 각 평단가·현재가도 달러 단위로 환산
            state.holdings.forEach(h => {
                if (h.unitPrice >= 1000) {
                    h.unitPrice = Number((h.unitPrice / fxFactor).toFixed(2));
                }
                if (h.curPrice >= 1000) {
                    h.curPrice = Number((h.curPrice / fxFactor).toFixed(2));
                }
            });
        } else {
            btnKrw.className = 'h-full px-2.5 py-1 rounded-md text-xs font-bold bg-slate-900 text-white shadow-sm transition-all whitespace-nowrap shrink-0 leading-none';
            btnUsd.className = 'h-full px-2.5 py-1 rounded-md text-xs font-semibold text-slate-600 hover:text-slate-900 transition-all whitespace-nowrap shrink-0 leading-none';
            document.getElementById('capitalUnitPrefix').textContent = '₩';
            document.getElementById('capitalUnitSuffix').textContent = '원';
            document.getElementById('inputCapital').placeholder = '예: 100,000,000';
            document.getElementById('inputLossAmount').placeholder = '예: 30,000,000';
            document.getElementById('inputCurrentValue').placeholder = '예: 70,000,000';
            if (state.unitPrice > 0 && state.unitPrice < 1000) {
                state.unitPrice = Math.round(state.unitPrice * fxFactor);
            }
            if (state.capital > 0 && state.capital < 1000000) {
                state.capital = Math.round(state.capital * fxFactor);
            }
            // 보유 종목 리스트 각 평단가·현재가도 원화 단위로 환산
            state.holdings.forEach(h => {
                if (h.unitPrice > 0 && h.unitPrice < 1000) {
                    h.unitPrice = Math.round(h.unitPrice * fxFactor);
                }
                if (h.curPrice > 0 && h.curPrice < 1000) {
                    h.curPrice = Math.round(h.curPrice * fxFactor);
                }
            });
        }

        if (typeof syncFxPanelsUI === 'function') syncFxPanelsUI();
        const singleNameOnSwitch = state.holdings.length === 1 ? (state.holdings[0]?.name || '') : '';
        applyAutoFeePresetForContext('both', curr, singleNameOnSwitch);
        renderHoldingsList();
        syncSimCurPriceUI('currencySwitch');
        if (state.capitalMode === 'shares') {
            recalcCapitalFromHoldings('currencySwitch');
        } else {
            updateSharesSummaryOnly();
        }
        document.querySelectorAll('.profit-unit-suffix').forEach(el => {
            el.textContent = curr === 'USD' ? 'USD' : '원';
        });
        const profitBuyEl = document.getElementById('profitBuyPrice');
        const profitTargetEl = document.getElementById('profitTargetPrice');
        if (profitBuyEl && profitTargetEl) {
            profitBuyEl.placeholder = curr === 'USD' ? '예: 100' : '예: 50,000';
            profitTargetEl.placeholder = curr === 'USD' ? '예: 250' : '예: 125,000';
        }

        renderQuickCapitalButtons();
        updateSimulatorUI('currencySwitch');
        updateProfitSimulator('currencySwitch');
        updateAvgCalculator();
        updateDcaCalculator();
        updateRoadmapCalculator();
        updateCompareCalculator();
        renderScenarioTable();
        if (typeof renderStocksUI === 'function') renderStocksUI();
        refreshAllReadableHints();
    };

    /** STEP 1 여러 종목 평단가 × 수량 합산 요약 문구를 갱신합니다. */
    function updateSharesSummaryOnly() {
        const formulaEl = document.getElementById('sharesFormulaText');
        const totalEl = document.getElementById('sharesComputedTotal');
        const krwHintEl = document.getElementById('sharesComputedKrwHint');
        if (!formulaEl || !totalEl) return;

        const validRows = state.holdings.filter(h => h.unitPrice > 0 && h.shares > 0);
        const total = state.holdings.reduce((sum, h) => sum + Math.max(0, h.unitPrice * h.shares), 0);

        if (validRows.length === 0) {
            formulaEl.textContent = '평단가와 보유 주식 수를 입력하세요';
            totalEl.textContent = formatMoney(0);
            if (krwHintEl) {
                krwHintEl.innerHTML = '';
                krwHintEl.classList.add('hidden');
            }
            return;
        }

        if (validRows.length === 1) {
            const h = validRows[0];
            if (state.privacyMode) {
                const labelPrefix = h.name && h.name.trim() ? `[${h.name.trim()}] ` : '';
                formulaEl.textContent = `${labelPrefix}금액 숨김 모드 활성 중`;
            } else {
                const shareText = Number(h.shares).toLocaleString('ko-KR', { maximumFractionDigits: 4 });
                const labelPrefix = h.name && h.name.trim() ? `[${h.name.trim()}] ` : '';
                formulaEl.textContent = `${labelPrefix}${formatUnitPrice(h.unitPrice)} × ${shareText}주`;
            }
        } else {
            formulaEl.textContent = `${validRows.length}개 종목 매수 금액 합산 (평단가 × 수량)`;
        }
        totalEl.textContent = formatMoney(total);

        if (krwHintEl) {
            if (state.currency === 'USD' && total > 0) {
                const effectiveCurFx = state.simCurFxRate > 0 ? state.simCurFxRate : getActiveFxRate();
                const curLabel = state.simCurFxRate > 0 ? '비교환율' : '현재환율';
                krwHintEl.innerHTML = buildUsdCapitalFxHtml(total, state.simBuyFxRate, effectiveCurFx, {
                    theme: 'light',
                    layout: 'stacked',
                    align: 'right',
                    curLabel,
                    showPromptWhenNoBuyFx: true
                });
                krwHintEl.classList.remove('hidden');
            } else {
                krwHintEl.innerHTML = '';
                krwHintEl.classList.add('hidden');
            }
        }
    }

    /** STEP 1 보유 종목 입력 카드 리스트를 렌더링하고 각 입력란 이벤트를 연결합니다. */
    function renderHoldingsList() {
        const container = document.getElementById('capitalHoldingsList');
        const btnAdd = document.getElementById('btnAddHoldingRow');
        if (!container) return;

        const isMulti = state.holdings.length > 1;
        const unitSuffix = state.currency === 'USD' ? 'USD' : '원';
        const unitPlaceholder = state.currency === 'USD' ? '예: 100' : '예: 85,000';
        const namePlaceholder = state.currency === 'USD' ? '종목명 (선택, 예: NVDA)' : '종목명 (선택, 예: 삼성전자)';

        container.innerHTML = state.holdings.map((h, idx) => {
            const subtotal = Math.max(0, h.unitPrice * h.shares);
            const priceVal = formatInputAmountOrEmpty(h.unitPrice);
            const shareVal = formatCountOrEmpty(h.shares);

            if (!isMulti) {
                return `
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5" data-holding-id="${h.id}">
                        <div>
                            <label for="holdingPrice-${h.id}" class="block text-xs font-bold text-slate-700 mb-1">매수 평단가</label>
                            <div class="relative">
                                <input id="holdingPrice-${h.id}" data-holding-role="price" data-holding-id="${h.id}"
                                    data-readable="money"
                                    type="text" inputmode="decimal" value="${priceVal}"
                                    class="comma-num-input w-full pl-3 pr-9 py-2.5 text-sm font-black text-slate-900 bg-slate-50 border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:bg-white transition-all placeholder:text-slate-300 placeholder:font-semibold"
                                    placeholder="${unitPlaceholder}">
                                <span class="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-bold text-slate-400">${unitSuffix}</span>
                            </div>
                        </div>
                        <div>
                            <label for="holdingShares-${h.id}" class="block text-xs font-bold text-slate-700 mb-1">보유 주식 수</label>
                            <div class="relative">
                                <input id="holdingShares-${h.id}" data-holding-role="shares" data-holding-id="${h.id}"
                                    data-readable="shares"
                                    type="text" inputmode="decimal" value="${shareVal}"
                                    class="comma-num-input w-full pl-3 pr-8 py-2.5 text-sm font-black text-slate-900 bg-slate-50 border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:bg-white transition-all placeholder:text-slate-300 placeholder:font-semibold"
                                    placeholder="예: 1,000">
                                <span class="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-bold text-slate-400">주</span>
                            </div>
                        </div>
                    </div>
                `;
            }

            const curValStr = formatInputAmountOrEmpty(Number(h.curPrice) || 0);
            return `
                <div class="rounded-xl bg-slate-50/90 border border-slate-200 p-2.5 space-y-2" data-holding-id="${h.id}">
                    <div class="flex items-center justify-between gap-2">
                        <div class="flex items-center gap-1.5 min-w-0 flex-1">
                            <span class="px-1.5 py-0.5 rounded-md bg-indigo-100 text-indigo-700 text-[10px] font-extrabold shrink-0">종목 ${idx + 1}</span>
                            <input type="text" data-holding-role="name" data-holding-id="${h.id}"
                                value="${escapeHTML(h.name || '')}" maxlength="24"
                                class="w-full min-w-0 px-2 py-1 text-xs font-semibold text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500 placeholder:text-slate-300"
                                placeholder="${namePlaceholder}">
                            <button type="button" onclick="window.openNpayForHoldingRow(${h.id})" title="Npay 증권에서 현재가 확인"
                                class="px-1.5 py-0.5 rounded-md bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-[10px] font-extrabold text-emerald-700 shrink-0 whitespace-nowrap transition-colors">
                                Npay ↗
                            </button>
                        </div>
                        <div class="flex items-center gap-1.5 shrink-0">
                            <span id="holdingSubtotal-${h.id}" class="text-xs font-extrabold text-indigo-700">${formatMoney(subtotal)}</span>
                            <button type="button" onclick="window.removeHoldingRow(${h.id})" title="이 종목 삭제" aria-label="종목 ${idx + 1} 삭제"
                                class="p-1 rounded-md text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition-colors">
                                <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
                                    <path d="M18 6L6 18M6 6l12 12" />
                                </svg>
                            </button>
                        </div>
                    </div>
                    <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <div>
                            <label for="holdingPrice-${h.id}" class="block text-[11px] font-bold text-slate-600 mb-0.5">매수 평단가</label>
                            <div class="relative">
                                <input id="holdingPrice-${h.id}" data-holding-role="price" data-holding-id="${h.id}"
                                    data-readable="money"
                                    type="text" inputmode="decimal" value="${priceVal}"
                                    class="comma-num-input w-full pl-2.5 pr-8 py-2 text-xs font-black text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 placeholder:text-slate-300 placeholder:font-semibold"
                                    placeholder="${unitPlaceholder}">
                                <span class="absolute right-2 top-1/2 -translate-y-1/2 text-[10px] font-bold text-slate-400">${unitSuffix}</span>
                            </div>
                        </div>
                        <div>
                            <label for="holdingShares-${h.id}" class="block text-[11px] font-bold text-slate-600 mb-0.5">보유 주식 수</label>
                            <div class="relative">
                                <input id="holdingShares-${h.id}" data-holding-role="shares" data-holding-id="${h.id}"
                                    data-readable="shares"
                                    type="text" inputmode="decimal" value="${shareVal}"
                                    class="comma-num-input w-full pl-2.5 pr-7 py-2 text-xs font-black text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 placeholder:text-slate-300 placeholder:font-semibold"
                                    placeholder="예: 1,000">
                                <span class="absolute right-2 top-1/2 -translate-y-1/2 text-[10px] font-bold text-slate-400">주</span>
                            </div>
                        </div>
                        <div>
                            <label for="holdingCurPrice-${h.id}" class="block text-[11px] font-bold text-slate-600 mb-0.5">현재 주가 <span class="text-slate-400 font-normal">(선택)</span></label>
                            <div class="relative">
                                <input id="holdingCurPrice-${h.id}" data-holding-role="curPrice" data-holding-id="${h.id}"
                                    data-readable="money"
                                    type="text" inputmode="decimal" value="${curValStr}"
                                    class="comma-num-input w-full pl-2.5 pr-8 py-2 text-xs font-bold text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500 placeholder:text-slate-300 placeholder:font-normal"
                                    placeholder="현재가">
                                <span class="absolute right-2 top-1/2 -translate-y-1/2 text-[10px] font-bold text-slate-400">${unitSuffix}</span>
                            </div>
                        </div>
                    </div>
                </div>
            `;
        }).join('');

        // 동적 생성된 모든 입력란에 자동 전체 선택 + 자동 한글 읽기 + 실시간 쉼표 + 계산 리스너 연결
        container.querySelectorAll('input').forEach((el) => {
            bindAutoSelectToInput(el);
            if (el.dataset.readable) {
                bindAutoReadableInput(el);
            }
            const role = el.dataset.holdingRole;
            const id = Number(el.dataset.holdingId);
            const target = state.holdings.find(item => item.id === id);
            if (!target) return;

            if (role === 'name') {
                el.addEventListener('input', () => {
                    target.name = el.value;
                    updateSharesSummaryOnly();
                    if (state.holdings.length === 1 && state.currency === 'KRW') {
                        const prevFee = state.feePct;
                        applyAutoFeePresetForContext('simulator', state.currency, target.name);
                        if (Math.abs(prevFee - state.feePct) >= 0.001) {
                            updateSimulatorUI('holding_name');
                        }
                    }
                });
                return;
            }

            el.addEventListener('input', () => {
                formatLiveCommaInput(el);
                const num = Math.max(0, parseCleanNumber(el.value, 0));
                if (role === 'price') target.unitPrice = num;
                if (role === 'shares') target.shares = num;
                if (role === 'curPrice') target.curPrice = num;
                if (role === 'curPrice' || state.holdings.some(item => Number(item.curPrice) > 0)) {
                    applyHoldingsCurPriceToLossPct();
                }
                recalcCapitalFromHoldings(`holding_${role}`, id);
            });

            el.addEventListener('blur', () => {
                if (role === 'price') el.value = formatInputAmountOrEmpty(target.unitPrice);
                if (role === 'shares') el.value = formatCountOrEmpty(target.shares);
                if (role === 'curPrice') el.value = formatInputAmountOrEmpty(target.curPrice);
            });
        });

        // 최대 15종목 제한 표시
        if (btnAdd) {
            const isMaxed = state.holdings.length >= 15;
            btnAdd.disabled = isMaxed;
            btnAdd.classList.toggle('opacity-50', isMaxed);
            btnAdd.classList.toggle('cursor-not-allowed', isMaxed);
        }
    }

    /** 보유 종목 리스트 전체 합산으로 초기 투자 원금을 재계산해 시뮬레이터에 반영합니다. */
    function recalcCapitalFromHoldings(activeSource = 'holdingsCalc', activeRowId = null) {
        const total = state.holdings.reduce((sum, h) => sum + Math.max(0, h.unitPrice * h.shares), 0);
        state.capital = total;

        // 유효 종목이 정확히 1개일 때만 단일 종목 평단가·수량을 실험실·목표수익 연동용으로 동기화합니다.
        const validRows = state.holdings.filter(h => h.unitPrice > 0 && h.shares > 0);
        if (validRows.length === 1) {
            state.unitPrice = validRows[0].unitPrice;
            state.shareCount = validRows[0].shares;
        } else {
            state.unitPrice = 0;
            state.shareCount = 0;
        }

        // 여러 종목 표시 중이면 방금 수정한 행의 소계 텍스트만 즉시 갱신 (포커스 유지)
        if (activeRowId !== null) {
            const row = state.holdings.find(item => item.id === activeRowId);
            const subEl = document.getElementById(`holdingSubtotal-${activeRowId}`);
            if (row && subEl) {
                subEl.textContent = formatMoney(Math.max(0, row.unitPrice * row.shares));
            }
        }

        updateSharesSummaryOnly();
        updateSimulatorUI(activeSource);
    }

    /** STEP 1 새 보유 종목 입력 행 추가 (최대 15종목) */
    window.addHoldingRow = function () {
        if (state.holdings.length >= 15) return;
        const newId = state.nextHoldingId++;
        state.holdings.push({ id: newId, name: '', unitPrice: 0, shares: 0, curPrice: 0 });
        renderHoldingsList();
        recalcCapitalFromHoldings('holdingAdd');
        const nextFocusEl = document.getElementById(`holdingPrice-${newId}`);
        if (nextFocusEl) nextFocusEl.focus();
    };

    /** STEP 1 보유 종목 행 삭제 (최소 1행 유지) */
    window.removeHoldingRow = function (id) {
        if (state.holdings.length <= 1) {
            state.holdings[0].name = '';
            state.holdings[0].unitPrice = 0;
            state.holdings[0].shares = 0;
            state.holdings[0].curPrice = 0;
            state.activeLoadedStockId = null;
            state.lossPct = 0;
        } else {
            state.holdings = state.holdings.filter(h => h.id !== id);
            applyHoldingsCurPriceToLossPct();
        }
        renderHoldingsList();
        recalcCapitalFromHoldings('holdingRemove');
    };

    /** STEP 1 원금 입력 모드 전환 ('shares' | 'direct') */
    window.setCapitalMode = function (mode) {
        state.capitalMode = mode;
        const btnDirect = document.getElementById('capModeDirectBtn');
        const btnShares = document.getElementById('capModeSharesBtn');
        const boxDirect = document.getElementById('capitalDirectBox');
        const boxShares = document.getElementById('capitalSharesBox');

        if (mode === 'shares') {
            btnShares.className = 'px-2.5 py-1 rounded-md text-[11px] font-bold bg-white text-slate-900 shadow-xs transition-all whitespace-nowrap shrink-0';
            btnDirect.className = 'px-2.5 py-1 rounded-md text-[11px] font-semibold text-slate-600 hover:text-slate-900 transition-all whitespace-nowrap shrink-0';
            boxShares.classList.remove('hidden');
            boxDirect.classList.add('hidden');
            recalcCapitalFromHoldings('modeSwitch');
        } else {
            btnDirect.className = 'px-2.5 py-1 rounded-md text-[11px] font-bold bg-white text-slate-900 shadow-xs transition-all whitespace-nowrap shrink-0';
            btnShares.className = 'px-2.5 py-1 rounded-md text-[11px] font-semibold text-slate-600 hover:text-slate-900 transition-all whitespace-nowrap shrink-0';
            boxDirect.classList.remove('hidden');
            boxShares.classList.add('hidden');
            updateSimulatorUI('modeSwitch');
        }
    };

    /** 메인 시뮬레이터에서 전략 실험실 각 탭으로 조건을 싣고 점프 */
    window.jumpToLab = function (subTab) {
        if (subTab === 'dca') window.syncDcaFromMain();
        if (subTab === 'roadmap') window.syncRoadmapFromMain();
        if (subTab === 'compare') window.syncCompareFromMain();
        window.switchMainTab('lab');
        window.switchLabSubTab(subTab);
    };

    window.syncDcaFromMain = function () {
        const res = calculateCoreRecovery(state.capital, state.lossPct, false, 0);
        // 평단가×수량 입력 또는 종목 평단가 탭에서 반영된 실제 단가·수량이 원금과 일치하면 그대로 불러옵니다.
        const hasMatchingUnitPrice = state.unitPrice > 0 && state.shareCount > 0 &&
            Math.abs(state.unitPrice * state.shareCount - res.capital) <= Math.max(1, res.capital * 0.001);
        state.labBuyFxRate = state.currency === 'USD' ? roundFxRate(state.simBuyFxRate) : 0;

        if (hasMatchingUnitPrice) {
            document.getElementById('dcaOldPrice').value = formatInputAmountOrEmpty(state.unitPrice);
            document.getElementById('dcaOldShares').value = formatCountOrEmpty(state.shareCount);
            const explicitCur = state.holdings.length === 1 ? (Number(state.holdings[0].curPrice) || 0) : 0;
            const estCurPrice = explicitCur > 0
                ? explicitCur
                : (state.currency === 'USD'
                    ? Number((state.unitPrice * (1 - res.lossPct / 100)).toFixed(2))
                    : Math.max(1, Math.round(state.unitPrice * (1 - res.lossPct / 100))));
            document.getElementById('dcaCurPrice').value = formatInputAmountOrEmpty(estCurPrice);
        } else if (res.capital > 0) {
            document.getElementById('dcaOldPrice').value = formatInputAmount(10000);
            document.getElementById('dcaOldShares').value = formatCountOrEmpty(Math.max(1, Math.round(res.capital / 10000)));
            document.getElementById('dcaCurPrice').value = formatInputAmount(Math.max(1, Math.round(10000 * (1 - res.lossPct / 100))));
        } else {
            document.getElementById('dcaOldPrice').value = '';
            document.getElementById('dcaOldShares').value = '';
            document.getElementById('dcaCurPrice').value = '';
        }

        // 사용자가 곧바로 원하는 추가 투자금이나 추가 매입 수량을 입력할 수 있도록 추가 매수 칸은 비워둡니다.
        document.getElementById('dcaAddAmount').value = '';
        document.getElementById('dcaAddShares').value = '';
        updateDcaCalculator();
    };

    window.syncRoadmapFromMain = function () {
        const res = calculateCoreRecovery(state.capital, state.lossPct, false, 0);
        document.getElementById('roadInitial').value = formatInputAmountOrEmpty(res.capital);
        document.getElementById('roadCurrent').value = res.capital > 0 ? formatInputAmountOrEmpty(Math.max(1, Math.round(res.remainingAmount))) : '';
        updateRoadmapCalculator();
    };

    window.syncCompareFromMain = function () {
        document.getElementById('cmpInitial').value = formatInputAmountOrEmpty(state.capital);
        document.getElementById('cmpLossPct').value = state.lossPct > 0 ? Number(state.lossPct.toFixed(1)) : '';
        updateCompareCalculator();
    };

    window.applyAvgToSimulator = function () {
        const buyPrice = Math.max(0, parseCleanNumber(document.getElementById('avgBuyPrice').value, 0));
        const shares = Math.max(0, parseCleanNumber(document.getElementById('avgShares').value, 0));
        const curPrice = Math.max(0, parseCleanNumber(document.getElementById('avgCurPrice').value, 0));
        const totalCost = buyPrice * shares;
        const curVal = curPrice * shares;
        if (totalCost > 0) {
            const firstId = state.holdings[0] ? state.holdings[0].id : 1;
            state.holdings = [{ id: firstId, name: '', unitPrice: buyPrice, shares, curPrice }];
            state.capital = totalCost;
            state.unitPrice = buyPrice;
            state.shareCount = shares;
            state.lossPct = curVal < totalCost ? clamp(((totalCost - curVal) / totalCost) * 100, 0, 99.9) : 0;
            if (state.currency === 'USD' && state.labBuyFxRate > 0) {
                state.simBuyFxRate = roundFxRate(state.labBuyFxRate);
                const simBuyFxEl = document.getElementById('simBuyFxInput');
                if (simBuyFxEl) simBuyFxEl.value = formatFxRateInput(state.simBuyFxRate);
            }
            renderHoldingsList();
            window.setCapitalMode('shares');
            window.switchMainTab('simulator');
        }
    };

    window.copyAvgToDca = function () {
        document.getElementById('dcaOldPrice').value = document.getElementById('avgBuyPrice').value;
        document.getElementById('dcaOldShares').value = document.getElementById('avgShares').value;
        document.getElementById('dcaCurPrice').value = document.getElementById('avgCurPrice').value;
        document.getElementById('dcaAddAmount').value = '';
        document.getElementById('dcaAddShares').value = '';
        window.switchLabSubTab('dca');
    };

    // =========================================================================
    // 7-B. [목표 주가 수익 시뮬레이터] 계산 · 세금 · 분할 익절 · 차트 · 연동
    // =========================================================================

    /**
     * 목표 주가 도달 시 세전/세후 예상 수익률·수익금·세금을 계산하는 순수 함수입니다.
     */
    function calculateTargetProfit({ buyPrice, shares, curPrice, targetPrice, taxEnabled, feePct, usTaxEnabled, fxRate, currency }) {
        const totalCost = Math.max(0, buyPrice * shares);
        const grossFinalVal = Math.max(0, targetPrice * shares);
        const grossProfit = grossFinalVal - totalCost;

        const safeFeePct = clamp(feePct, 0, 20);
        const sellFee = taxEnabled ? grossFinalVal * (safeFeePct / 100) : 0;
        const profitAfterFee = grossProfit - sellFee;

        // 해외주식 양도소득세 22% (연간 250만 원 기본공제 적용)
        let capitalGainsTax = 0;
        if (taxEnabled && usTaxEnabled && profitAfterFee > 0) {
            if (currency === 'USD') {
                const fx = fxRate > 0 ? fxRate : 1400;
                const profitKrw = profitAfterFee * fx;
                const taxKrw = Math.max(0, profitKrw - 2500000) * 0.22;
                capitalGainsTax = taxKrw / fx;
            } else {
                capitalGainsTax = Math.max(0, profitAfterFee - 2500000) * 0.22;
            }
        }

        const totalTaxAndFee = sellFee + capitalGainsTax;
        const netProfit = grossProfit - totalTaxAndFee;
        const netFinalVal = grossFinalVal - totalTaxAndFee;
        const netReturnPct = totalCost > 0 ? (netProfit / totalCost) * 100 : 0;
        const grossReturnPct = totalCost > 0 ? (grossProfit / totalCost) * 100 : 0;
        const multiplier = totalCost > 0 ? netFinalVal / totalCost : 0;
        const fromCurPct = curPrice > 0 ? ((targetPrice - curPrice) / curPrice) * 100 : null;

        return {
            totalCost,
            grossFinalVal,
            grossProfit,
            sellFee,
            capitalGainsTax,
            totalTaxAndFee,
            netProfit,
            netFinalVal,
            netReturnPct,
            grossReturnPct,
            multiplier,
            fromCurPct
        };
    }

    /** 목표 수익률 구간에 맞는 배지와 색상을 반환합니다. */
    function getProfitTierInfo(returnPct) {
        if (returnPct < 0) {
            return { label: '손실 구간', badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/40' };
        }
        if (returnPct === 0) {
            return { label: '본전 (0%)', badgeClass: 'bg-slate-700/80 text-slate-300 border-slate-600' };
        }
        if (returnPct < 20) {
            return { label: '안정 수익', badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' };
        }
        if (returnPct < 50) {
            return { label: '우수 수익', badgeClass: 'bg-emerald-500/25 text-emerald-200 border-emerald-400/50' };
        }
        if (returnPct < 100) {
            return { label: '고수익 구간', badgeClass: 'bg-teal-500/25 text-teal-200 border-teal-400/50' };
        }
        if (returnPct < 300) {
            return { label: '따블 이상 (2배+)', badgeClass: 'bg-amber-500/25 text-amber-200 border-amber-400/50' };
        }
        if (returnPct < 900) {
            return { label: '멀티배거 (4배+)', badgeClass: 'bg-amber-400/30 text-amber-100 border-amber-300/60' };
        }
        return { label: '텐배거 (10배+)', badgeClass: 'bg-gradient-to-r from-amber-400/40 to-rose-400/40 text-amber-100 border-amber-300/70' };
    }

    /** 목표 주가 수익 시뮬레이터 전체 UI·표·분할 익절·차트를 갱신합니다. */
    function updateProfitSimulator(activeSource = 'all') {
        const buyPrice = Math.max(0, parseCleanNumber(document.getElementById('profitBuyPrice').value, 0));
        const shares = Math.max(0, parseCleanNumber(document.getElementById('profitShares').value, 0));
        const curPrice = Math.max(0, parseCleanNumber(document.getElementById('profitCurPrice').value, 0));
        const targetPrice = Math.max(0, parseCleanNumber(document.getElementById('profitTargetPrice').value, 0));

        const targetTaxEnabled = document.getElementById('toggleProfitTax').checked;
        const curTaxEnabled = Boolean(document.getElementById('toggleProfitCurTax')?.checked);
        const feePctInput = document.getElementById('profitFeePct').value;
        const feePct = feePctInput === '' ? 0.20 : Math.max(0, parseCleanNumber(feePctInput, 0.20));
        const usTaxEnabled = document.getElementById('toggleUsTax').checked;
        const fxRaw = parseCleanNumber(document.getElementById('profitFxRate').value, 0);
        const fxRate = fxRaw > 0 ? fxRaw : getActiveFxRate();

        const isTargetMode = buyPrice > 0 && shares > 0 && targetPrice > 0;
        const isCurrentOnlyMode = buyPrice > 0 && shares > 0 && targetPrice <= 0 && curPrice > 0;
        const isReady = isTargetMode || isCurrentOnlyMode;
        const effectivePrice = isTargetMode ? targetPrice : (isCurrentOnlyMode ? curPrice : 0);
        const effectiveTaxEnabled = isTargetMode ? targetTaxEnabled : curTaxEnabled;

        // 현재가 세금·수수료 요약 배지 및 제비용 설정 박스 동기화
        const curTaxSummaryEl = document.getElementById('profitCurTaxSummary');
        if (curTaxSummaryEl) {
            if (curTaxEnabled) {
                curTaxSummaryEl.textContent = `세후 적용 (수수료 ${feePct}%${usTaxEnabled ? ' + 양도세 22%' : ''})`;
                curTaxSummaryEl.className = 'px-1.5 py-0.5 rounded bg-amber-100 text-[10px] font-bold text-amber-800';
            } else {
                curTaxSummaryEl.textContent = '세전 평가';
                curTaxSummaryEl.className = 'px-1.5 py-0.5 rounded bg-slate-100 text-[10px] font-bold text-slate-500';
            }
        }
        const profitTaxBoxEl = document.getElementById('profitTaxBox');
        if (profitTaxBoxEl) {
            profitTaxBoxEl.classList.toggle('hidden', !(targetTaxEnabled || curTaxEnabled));
        }

        // 1) 입력란 우측 읽기 쉬운 보조 표시 & USD 원금 환율 차이 카드
        const totalCostNow = buyPrice * shares;
        const effectiveSellFx = state.profitSellFxRate > 0 ? state.profitSellFxRate : getActiveFxRate();
        const sellFxLabel = state.profitSellFxRate > 0 ? '매도환율' : '현재환율';

        document.getElementById('profitBuyPriceReadable').textContent = buyPrice > 0
            ? formatReadableInputValue(buyPrice, 'money')
            : '';
        document.getElementById('profitCostReadable').textContent = totalCostNow > 0
            ? `원금 ${formatMoney(totalCostNow)}`
            : '';

        const profitCostKrwEl = document.getElementById('profitCostKrwHint');
        const profitSummaryCostKrwEl = document.getElementById('profitSummaryCostKrw');
        const profitFinalValKrwEl = document.getElementById('profitFinalValKrw');
        if (state.currency === 'USD' && totalCostNow > 0) {
            if (profitCostKrwEl) {
                profitCostKrwEl.innerHTML = buildUsdCapitalFxHtml(totalCostNow, state.profitBuyFxRate, effectiveSellFx, {
                    theme: 'light',
                    layout: 'stacked',
                    curLabel: sellFxLabel,
                    showPromptWhenNoBuyFx: true
                });
                profitCostKrwEl.classList.remove('hidden');
            }
            if (profitSummaryCostKrwEl) {
                profitSummaryCostKrwEl.innerHTML = buildUsdCapitalFxHtml(totalCostNow, state.profitBuyFxRate, effectiveSellFx, {
                    theme: 'dark',
                    layout: 'card',
                    curLabel: sellFxLabel
                });
                profitSummaryCostKrwEl.classList.remove('hidden');
            }
        } else {
            if (profitCostKrwEl) { profitCostKrwEl.innerHTML = ''; profitCostKrwEl.classList.add('hidden'); }
            if (profitSummaryCostKrwEl) { profitSummaryCostKrwEl.innerHTML = ''; profitSummaryCostKrwEl.classList.add('hidden'); }
        }

        const curDiffEl = document.getElementById('profitCurDiffReadable');
        if (buyPrice > 0 && curPrice > 0) {
            const curPct = ((curPrice - buyPrice) / buyPrice) * 100;
            curDiffEl.textContent = `평단 대비 ${curPct >= 0 ? '+' : ''}${curPct.toFixed(1)}%`;
            curDiffEl.className = `text-[11px] font-semibold ${curPct >= 0 ? 'text-emerald-600' : 'text-rose-600'}`;
        } else {
            curDiffEl.textContent = '';
        }

        const vsCurEl = document.getElementById('profitTargetVsCurReadable');
        if (targetPrice > 0 && curPrice > 0) {
            const upFromCur = ((targetPrice - curPrice) / curPrice) * 100;
            vsCurEl.textContent = `현재가 대비 ${upFromCur >= 0 ? '+' : ''}${upFromCur.toFixed(1)}%`;
        } else if (targetPrice > 0 && buyPrice > 0) {
            const upFromBuy = ((targetPrice - buyPrice) / buyPrice) * 100;
            vsCurEl.textContent = `평단가 대비 ${upFromBuy >= 0 ? '+' : ''}${upFromBuy.toFixed(1)}%`;
        } else {
            vsCurEl.textContent = '';
        }

        // 슬라이더 동기화 (슬라이더 자체를 드래그 중일 때는 덮어쓰지 않음)
        const sliderEl = document.getElementById('profitTargetSlider');
        const sliderLabelEl = document.getElementById('profitSliderPctLabel');
        if (buyPrice > 0 && targetPrice > 0) {
            const rawPct = ((targetPrice - buyPrice) / buyPrice) * 100;
            if (activeSource !== 'slider') {
                sliderEl.value = clamp(rawPct, -50, 500);
            }
            sliderLabelEl.textContent = `평단가 대비 ${rawPct >= 0 ? '+' : ''}${rawPct.toFixed(1)}%`;
        } else {
            if (activeSource !== 'slider') sliderEl.value = 0;
            sliderLabelEl.textContent = '평단가 대비 0%';
        }
        refreshAllReadableHints();

        // 목표 주가별 수익 시나리오 표 갱신 (평단가와 주식 수만 있어도 바로 표가 채워짐)
        renderProfitScenarioTable({ buyPrice, shares, curPrice, taxEnabled: targetTaxEnabled, feePct, usTaxEnabled, fxRate, targetPrice });

        // 세금 반영 배지 및 수수료 프리셋 버튼 하이라이트 동기화
        syncFeePresetButtonHighlights();
        const taxBadgeEl = document.getElementById('profitTaxAppliedBadge');
        if (taxBadgeEl) {
            if (isCurrentOnlyMode) {
                taxBadgeEl.classList.remove('hidden');
                if (effectiveTaxEnabled) {
                    taxBadgeEl.textContent = '세후 실수령';
                    taxBadgeEl.className = 'px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/20 text-amber-200 border border-amber-400/40';
                } else {
                    taxBadgeEl.textContent = '세전 평가';
                    taxBadgeEl.className = 'px-2 py-0.5 rounded-full text-[11px] font-semibold bg-slate-700/80 text-slate-200 border border-slate-500/60';
                }
            } else if (isTargetMode) {
                taxBadgeEl.textContent = '세후 순수익';
                taxBadgeEl.className = 'px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/20 text-amber-200 border border-amber-400/40';
                taxBadgeEl.classList.toggle('hidden', !effectiveTaxEnabled);
            } else {
                taxBadgeEl.textContent = '세후 순수익';
                taxBadgeEl.className = 'px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/20 text-amber-200 border border-amber-400/40';
                taxBadgeEl.classList.toggle('hidden', !targetTaxEnabled);
            }
        }

        const syncProfitBtnEl = document.getElementById('btnSyncProfitCurPriceToStock');
        if (syncProfitBtnEl) {
            const hasActiveStock = Boolean(state.activeLoadedStockId && state.stocks.some(s => s.id === state.activeLoadedStockId));
            const hasSyncable = curPrice > 0 || (state.currency === 'USD' && state.profitBuyFxRate > 0);
            syncProfitBtnEl.classList.toggle('hidden', !(hasActiveStock && hasSyncable));
        }

        const heroSubtitleEl = document.getElementById('profitHeroSubtitle');
        const pctLabelEl = document.getElementById('profitPctLabel');
        const finalValLabelEl = document.getElementById('profitFinalValLabel');
        const fromCurLabelEl = document.getElementById('profitFromCurLabel');
        const barChartTitleEl = document.getElementById('profitBarChartTitle');
        const lineChartTitleEl = document.getElementById('profitLineChartTitle');
        const elFinalVal = document.getElementById('profitFinalVal');
        const elFromCurPct = document.getElementById('profitFromCurPct');
        const profitKrwEl = document.getElementById('profitKrwHint');

        if (!isReady) {
            if (heroSubtitleEl) heroSubtitleEl.textContent = '가정 목표 주가 도달 시 예상 수익 금액';
            if (pctLabelEl) pctLabelEl.textContent = '예상 수익률';
            if (finalValLabelEl) finalValLabelEl.textContent = '최종 예상 평가금';
            if (fromCurLabelEl) fromCurLabelEl.textContent = '현재가 대비 상승';
            if (barChartTitleEl) barChartTitleEl.textContent = '투자 원금 vs 예상 수익금';
            if (lineChartTitleEl) lineChartTitleEl.textContent = '주가 구간별 예상 평가 자산';

            document.getElementById('profitTierBadge').textContent = '입력 대기';
            document.getElementById('profitTierBadge').className = 'px-2.5 py-0.5 rounded-full text-xs font-bold border bg-slate-700/80 text-slate-300 border-slate-600';
            document.getElementById('profitNetAmount').textContent = '+0원';
            document.getElementById('profitNetAmount').className = 'fluid-hero-num font-black text-emerald-400 tracking-tight mt-1';
            if (profitKrwEl) profitKrwEl.classList.add('hidden');
            document.getElementById('profitExactAmount').textContent = '평단가 · 주식 수 · 현재 주가(또는 목표 주가)를 입력하세요';
            document.getElementById('profitNetPct').textContent = '+0.00%';
            document.getElementById('profitNetPct').className = 'fluid-sub-num font-black text-amber-300 mt-0.5';
            document.getElementById('profitMultiplier').textContent = '원금의 0.00배';
            document.getElementById('profitSummaryCost').textContent = formatMoney(buyPrice * shares);
            if (elFinalVal) {
                elFinalVal.textContent = formatMoney(0);
                elFinalVal.className = 'fluid-metric-num font-extrabold text-emerald-300 mt-0.5 break-keep';
            }
            if (profitFinalValKrwEl) {
                profitFinalValKrwEl.innerHTML = '';
                profitFinalValKrwEl.classList.add('hidden');
            }
            document.getElementById('profitTotalTax').textContent = formatMoney(0);
            if (elFromCurPct) {
                elFromCurPct.textContent = '-';
                elFromCurPct.className = 'fluid-metric-num font-extrabold text-sky-300 mt-0.5 break-keep';
            }
            document.getElementById('profitChartPointLabel').textContent = '현재가 · 목표가 대기';

            updatePartialProfitUI(0, 0, 0, 0);
            renderProfitFxPanel(buyPrice, shares, 0, null, { taxEnabled: effectiveTaxEnabled, isCurrentOnlyMode: false });
            renderProfitCharts(buyPrice, shares, 0, null, { isCurrentOnlyMode: false });
            return;
        }

        // 2) 핵심 수익 계산 (STEP 2 목표 주가가 있으면 목표가 기준, 없으면 STEP 1 현재가 기준)
        const calc = calculateTargetProfit({
            buyPrice, shares, curPrice, targetPrice: effectivePrice,
            taxEnabled: effectiveTaxEnabled, feePct, usTaxEnabled, fxRate,
            currency: state.currency
        });

        const tier = getProfitTierInfo(calc.netReturnPct);
        const tierBadge = document.getElementById('profitTierBadge');
        tierBadge.textContent = isCurrentOnlyMode ? `현재 기준 · ${tier.label}` : tier.label;
        tierBadge.className = `px-2.5 py-0.5 rounded-full text-xs font-bold border ${tier.badgeClass}`;

        if (heroSubtitleEl) {
            heroSubtitleEl.textContent = isCurrentOnlyMode
                ? (effectiveTaxEnabled
                    ? '현재 주가 매도 시 세후 순손익 (목표가 입력 시 자동 전환)'
                    : '현재 주가 기준 평가 손익 (목표가 입력 시 자동 전환)')
                : '가정 목표 주가 도달 시 예상 수익 금액';
        }
        if (pctLabelEl) pctLabelEl.textContent = isCurrentOnlyMode ? '현재 수익률' : '예상 수익률';
        if (finalValLabelEl) {
            finalValLabelEl.textContent = isCurrentOnlyMode
                ? (effectiveTaxEnabled ? '현재 매도 실수령액' : '현재 평가 금액')
                : '최종 예상 평가금';
        }
        if (fromCurLabelEl) fromCurLabelEl.textContent = isCurrentOnlyMode ? '평단 대비 등락 (세전)' : '현재가 대비 상승';
        if (barChartTitleEl) barChartTitleEl.textContent = isCurrentOnlyMode ? '투자 원금 vs 현재 평가 손익' : '투자 원금 vs 예상 수익금';
        if (lineChartTitleEl) lineChartTitleEl.textContent = isCurrentOnlyMode ? '주가 구간별 평가 자산' : '주가 구간별 예상 평가 자산';

        const netSign = calc.netProfit >= 0 ? '+' : '-';
        const elNetAmt = document.getElementById('profitNetAmount');
        elNetAmt.textContent = `${netSign}${formatMoney(Math.abs(calc.netProfit))}`;
        elNetAmt.className = `fluid-hero-num font-black tracking-tight mt-1 ${calc.netProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'}`;

        const profitExactEl = document.getElementById('profitExactAmount');
        if (state.privacyMode) {
            profitExactEl.textContent = '금액 숨김 모드 활성 중 (비율과 배수만 표시)';
        } else {
            const exactNetText = state.currency === 'USD'
                ? `${netSign}$${Math.abs(calc.netProfit).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                : `${netSign}${Math.round(Math.abs(calc.netProfit)).toLocaleString('ko-KR')}원`;
            const grossText = `${calc.grossProfit >= 0 ? '+' : '-'}${formatMoney(Math.abs(calc.grossProfit))}`;
            if (isCurrentOnlyMode) {
                profitExactEl.innerHTML = effectiveTaxEnabled
                    ? `<span class="fx-group"><span class="fx-chunk">정확한 현재 세후 순손익 ${escapeHTML(exactNetText)}</span><span class="fx-chunk">(세전 ${escapeHTML(grossText)})</span></span>`
                    : `<span class="fx-group"><span class="fx-chunk">정확한 현재 평가 손익 ${escapeHTML(exactNetText)}</span><span class="fx-chunk">(STEP 2 목표 주가 입력 시 예상 수익 자동 전환)</span></span>`;
            } else {
                profitExactEl.innerHTML = effectiveTaxEnabled
                    ? `<span class="fx-group"><span class="fx-chunk">정확한 세후 순수익 ${escapeHTML(exactNetText)}</span><span class="fx-chunk">(세전 ${escapeHTML(grossText)})</span></span>`
                    : `<span class="fx-group"><span class="fx-chunk">정확한 예상 수익 ${escapeHTML(exactNetText)}</span></span>`;
            }
        }

        const elNetPct = document.getElementById('profitNetPct');
        elNetPct.textContent = `${calc.netReturnPct >= 0 ? '+' : ''}${calc.netReturnPct.toLocaleString('ko-KR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
        elNetPct.className = `fluid-sub-num font-black mt-0.5 ${calc.netReturnPct >= 0 ? 'text-amber-300' : 'text-rose-400'}`;

        document.getElementById('profitMultiplier').textContent = `원금의 ${calc.multiplier.toFixed(2)}배`;
        document.getElementById('profitSummaryCost').textContent = formatMoney(calc.totalCost);
        if (elFinalVal) {
            elFinalVal.textContent = formatMoney(calc.netFinalVal);
            elFinalVal.className = `fluid-metric-num font-extrabold mt-0.5 break-keep ${calc.netProfit >= 0 ? 'text-emerald-300' : 'text-rose-300'}`;
        }
        if (profitFinalValKrwEl) {
            if (state.currency === 'USD') {
                const effSellFxForBox = state.profitSellFxRate > 0 ? state.profitSellFxRate : getActiveFxRate();
                const sellBoxTag = state.profitSellFxRate > 0 ? '매도환율' : '현재환율';
                profitFinalValKrwEl.innerHTML = `<span class="fx-chunk">${escapeHTML(sellBoxTag)}</span><span class="fx-chunk">${escapeHTML(formatPreciseKrw(calc.netFinalVal * effSellFxForBox))}</span>`;
                profitFinalValKrwEl.classList.remove('hidden');
            } else {
                profitFinalValKrwEl.innerHTML = '';
                profitFinalValKrwEl.classList.add('hidden');
            }
        }
        document.getElementById('profitTotalTax').textContent = formatMoney(calc.totalTaxAndFee);

        if (elFromCurPct) {
            if (isCurrentOnlyMode) {
                elFromCurPct.textContent = `${calc.grossReturnPct >= 0 ? '+' : ''}${calc.grossReturnPct.toFixed(1)}%`;
                elFromCurPct.className = `fluid-metric-num font-extrabold mt-0.5 break-keep ${calc.grossReturnPct >= 0 ? 'text-emerald-300' : 'text-rose-400'}`;
            } else {
                elFromCurPct.textContent = calc.fromCurPct !== null
                    ? `${calc.fromCurPct >= 0 ? '+' : ''}${calc.fromCurPct.toFixed(1)}%`
                    : '현재가 미입력';
                elFromCurPct.className = `fluid-metric-num font-extrabold mt-0.5 break-keep ${calc.fromCurPct !== null && calc.fromCurPct < 0 ? 'text-rose-400' : 'text-sky-300'}`;
            }
        }

        document.getElementById('profitChartPointLabel').textContent =
            `${isCurrentOnlyMode ? '현재가' : '목표가'} ${formatUnitPrice(effectivePrice)} (${calc.netReturnPct >= 0 ? '+' : ''}${calc.netReturnPct.toFixed(1)}%)`;

        // 3) 분할 익절 & USD 원화 환산 패널 갱신
        updatePartialProfitUI(calc.totalCost, calc.netFinalVal, calc.netProfit, shares);
        renderProfitFxPanel(buyPrice, shares, effectivePrice, calc, { taxEnabled: effectiveTaxEnabled, isCurrentOnlyMode });

        // 4) 차트 2종 갱신
        renderProfitCharts(buyPrice, shares, effectivePrice, calc, { isCurrentOnlyMode });
        if (activeSource !== 'init' && activeSource !== 'restore' && activeSource !== 'privacy') {
            scheduleSessionAutoSave();
        }
    }

    /** 분할 익절 시뮬레이터 UI를 계산해 업데이트합니다. */
    function updatePartialProfitUI(totalCost, netFinalVal, netProfit, shares) {
        const ratio = clamp(parseCleanNumber(document.getElementById('profitSellRatioSlider').value, 50), 10, 100);
        document.getElementById('profitSellRatioLabel').textContent = `${ratio}% 매도`;

        const frac = ratio / 100;
        const cashOut = netFinalVal * frac;
        const realizedGain = netProfit * frac;
        const remainShares = shares * (1 - frac);
        const remainVal = netFinalVal * (1 - frac);
        const recoveryPct = totalCost > 0 ? (cashOut / totalCost) * 100 : 0;

        document.getElementById('profitPartialCash').textContent = formatMoney(cashOut);
        const gainEl = document.getElementById('profitPartialGain');
        gainEl.textContent = `${realizedGain >= 0 ? '+' : '-'}${formatMoney(Math.abs(realizedGain))}`;
        gainEl.className = realizedGain >= 0 ? 'text-emerald-700 font-bold' : 'text-rose-600 font-bold';

        const badgeEl = document.getElementById('profitPrincipalRecoveryBadge');
        if (totalCost <= 0) {
            badgeEl.textContent = '0% 회수';
            badgeEl.className = 'px-2 py-0.5 rounded-full bg-slate-200 text-slate-700 text-[11px] font-bold';
        } else if (recoveryPct >= 100) {
            badgeEl.textContent = ratio < 100
                ? `${recoveryPct.toFixed(0)}% 회수 · 잔여 주식 무위험 보유`
                : '100% 전량 익절 완료';
            badgeEl.className = 'px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[11px] font-bold';
        } else {
            badgeEl.textContent = `원금의 ${recoveryPct.toFixed(1)}% 회수`;
            badgeEl.className = 'px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[11px] font-bold';
        }

        document.getElementById('profitRemainHolding').textContent =
            `${formatSharesText(remainShares, 2)} (${formatMoney(remainVal)})`;
    }

    /** 목표 주가별 수익 시나리오 표를 렌더링합니다. */
    function renderProfitScenarioTable({ buyPrice, shares, curPrice, taxEnabled, feePct, usTaxEnabled, fxRate, targetPrice }) {
        const tbody = document.getElementById('profitScenarioTableBody');
        if (!tbody) return;

        if (buyPrice <= 0 || shares <= 0) {
            tbody.innerHTML = `
                <tr>
                    <td colspan="4" class="py-6 text-center text-slate-400">보유 평단가와 주식 수를 입력하면 목표 주가별 수익표가 자동으로 생성됩니다.</td>
                </tr>`;
            return;
        }

        const milestones = [
            { label: '+10%', gain: 10 },
            { label: '+20%', gain: 20 },
            { label: '+30%', gain: 30 },
            { label: '+50%', gain: 50 },
            { label: '2배 (+100%)', gain: 100 },
            { label: '3배 (+200%)', gain: 200 },
            { label: '5배 (+400%)', gain: 400 },
            { label: '10배 (텐배거)', gain: 900 }
        ];

        tbody.innerHTML = milestones.map(m => {
            const mPrice = state.currency === 'USD'
                ? Number((buyPrice * (1 + m.gain / 100)).toFixed(2))
                : Math.round(buyPrice * (1 + m.gain / 100));
            const res = calculateTargetProfit({
                buyPrice, shares, curPrice, targetPrice: mPrice,
                taxEnabled, feePct, usTaxEnabled, fxRate,
                currency: state.currency
            });
            const isSelected = targetPrice > 0 && Math.abs(targetPrice - mPrice) <= Math.max(0.01, mPrice * 0.005);

            return `
                <tr onclick="window.selectProfitTargetPrice(${mPrice})"
                    class="cursor-pointer transition-colors ${isSelected ? 'bg-emerald-50 font-bold' : 'hover:bg-slate-50'}">
                    <td class="py-2.5 px-3.5 font-bold text-slate-800 whitespace-nowrap">${m.label}</td>
                    <td class="py-2.5 px-3.5 font-semibold text-indigo-700 whitespace-nowrap tabular-nums">${escapeHTML(formatUnitPrice(mPrice))}</td>
                    <td class="py-2.5 px-3.5 text-slate-700 whitespace-nowrap tabular-nums">${escapeHTML(formatMoney(res.netFinalVal))}</td>
                    <td class="py-2.5 px-3.5 text-right font-black text-emerald-700 whitespace-nowrap tabular-nums">+${escapeHTML(formatMoney(res.netProfit))}</td>
                </tr>`;
        }).join('');
    }

    /** 목표 주가 시나리오 표의 행을 클릭했을 때 해당 목표 주가를 즉시 반영합니다. */
    window.selectProfitTargetPrice = function (price) {
        const el = document.getElementById('profitTargetPrice');
        if (!el) return;
        el.value = formatInputAmountOrEmpty(price);
        updateProfitSimulator('tableClick');
    };

    /** 목표 주가 수익 차트 2종(원금 vs 수익금 막대 + 주가별 성장 곡선)을 렌더링합니다. */
    function renderProfitCharts(buyPrice, shares, targetPrice, calc, options = {}) {
        if (typeof Chart === 'undefined') return;
        const isCurrentOnlyMode = Boolean(options.isCurrentOnlyMode);

        // 대기 상태(0값)일 때 Chart.js가 ±1원 범위로 자동 축척하여 '1원, 1원, 0원, -1원'처럼
        // 중복 눈금을 출력하는 현상을 막기 위해 대기 축 범위를 정리합니다.
        const idleMin = !calc ? 0 : undefined;
        const idleSuggestedMax = !calc ? (state.currency === 'USD' ? 10000 : 10000000) : undefined;
        const formatChartMoneyTick = (v) => {
            if (state.currency !== 'USD' && !state.privacyMode && Math.abs(v) > 0 && Math.abs(v) < 1) {
                return '';
            }
            return formatMoney(v);
        };

        // 차트 A: 투자 원금 vs 예상(또는 현재) 순손익 막대 비교
        const barCanvas = document.getElementById('profitBarChart');
        if (barCanvas) {
            const barLabels = isCurrentOnlyMode
                ? ['투자 원금', calc && calc.netProfit < 0 ? '현재 평가손실' : '현재 순수익', '현재 평가액']
                : ['투자 원금', calc && calc.netProfit < 0 ? '예상 손실' : '예상 순수익', '최종 평가액'];
            const barVals = calc
                ? [Math.round(calc.totalCost), Math.round(calc.netProfit), Math.round(calc.netFinalVal)]
                : [0, 0, 0];
            const gainColor = calc && calc.netProfit < 0 ? '#f43f5e' : '#10b981';

            if (!charts.profitBar) {
                charts.profitBar = new Chart(barCanvas, {
                    type: 'bar',
                    data: {
                        labels: barLabels,
                        datasets: [{
                            data: barVals,
                            backgroundColor: ['#64748b', gainColor, '#4f46e5'],
                            borderRadius: 10,
                            barThickness: 36
                        }]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        animation: { duration: 150 },
                        plugins: {
                            legend: { display: false },
                            tooltip: {
                                callbacks: { label: (ctx) => ` ${formatMoney(ctx.parsed.y)}` }
                            }
                        },
                        scales: {
                            y: {
                                min: idleMin,
                                suggestedMax: idleSuggestedMax,
                                grid: { color: '#f1f5f9' },
                                ticks: { callback: formatChartMoneyTick, font: { size: 10 } }
                            },
                            x: { grid: { display: false }, ticks: { font: { size: 11, weight: '700' } } }
                        }
                    }
                });
            } else {
                charts.profitBar.data.labels = barLabels;
                charts.profitBar.data.datasets[0].data = barVals;
                charts.profitBar.data.datasets[0].backgroundColor = ['#64748b', gainColor, '#4f46e5'];
                charts.profitBar.options.scales.y.min = idleMin;
                charts.profitBar.options.scales.y.suggestedMax = idleSuggestedMax;
                charts.profitBar.update('none');
            }
        }

        // 차트 B: 평단가 ~ 목표(또는 현재) 주가 구간별 예상 평가 자산 선 그래프
        const lineCanvas = document.getElementById('profitLineChart');
        if (lineCanvas) {
            const lineLabels = [];
            const valSeries = [];
            const costSeries = [];
            const highlightSeries = [];
            const pointLabel = isCurrentOnlyMode ? '현재가 위치' : '목표가 위치';
            const lineValueLabel = isCurrentOnlyMode ? '평가 금액' : '예상 평가 금액';
            const highlightColor = calc && calc.netProfit < 0 ? '#f43f5e' : '#10b981';

            if (calc && buyPrice > 0 && shares > 0 && targetPrice > 0) {
                const totalCost = buyPrice * shares;
                const minP = Math.min(buyPrice * 0.7, targetPrice * 0.85);
                const maxP = Math.max(buyPrice * 1.5, targetPrice * 1.25);
                const steps = 10;
                let closestIdx = 0;
                let closestDist = Infinity;

                for (let i = 0; i <= steps; i++) {
                    const p = minP + ((maxP - minP) * i) / steps;
                    lineLabels.push(formatUnitPrice(p));
                    valSeries.push(Math.round(p * shares));
                    costSeries.push(Math.round(totalCost));
                    highlightSeries.push(null);

                    const dist = Math.abs(p - targetPrice);
                    if (dist < closestDist) {
                        closestDist = dist;
                        closestIdx = i;
                    }
                }
                lineLabels[closestIdx] = formatUnitPrice(targetPrice);
                valSeries[closestIdx] = Math.round(calc.netFinalVal);
                highlightSeries[closestIdx] = Math.round(calc.netFinalVal);
            } else {
                lineLabels.push('평단가', '목표가');
                valSeries.push(0, 0);
                costSeries.push(0, 0);
                highlightSeries.push(null, null);
            }

            if (!charts.profitLine) {
                charts.profitLine = new Chart(lineCanvas, {
                    type: 'line',
                    data: {
                        labels: lineLabels,
                        datasets: [
                            {
                                label: pointLabel,
                                data: highlightSeries,
                                borderColor: '#ffffff',
                                backgroundColor: highlightColor,
                                borderWidth: 2.5,
                                pointRadius: 7,
                                pointHoverRadius: 9,
                                showLine: false
                            },
                            {
                                label: lineValueLabel,
                                data: valSeries,
                                borderColor: '#10b981',
                                backgroundColor: 'rgba(16, 185, 129, 0.12)',
                                borderWidth: 2.5,
                                fill: true,
                                pointRadius: 2,
                                tension: 0.2
                            },
                            {
                                label: '매수 원금선',
                                data: costSeries,
                                borderColor: '#94a3b8',
                                borderDash: [5, 5],
                                borderWidth: 1.5,
                                pointRadius: 0,
                                fill: false
                            }
                        ]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        animation: { duration: 150 },
                        interaction: { mode: 'index', intersect: false },
                        plugins: {
                            legend: { display: false },
                            tooltip: {
                                callbacks: { label: (ctx) => ` ${ctx.dataset.label}: ${formatMoney(ctx.parsed.y)}` }
                            }
                        },
                        scales: {
                            y: {
                                min: idleMin,
                                suggestedMax: idleSuggestedMax,
                                grid: { color: '#f1f5f9' },
                                ticks: { callback: formatChartMoneyTick, font: { size: 10 } }
                            },
                            x: { grid: { display: false }, ticks: { font: { size: 10 }, maxTicksLimit: 6 } }
                        }
                    }
                });
            } else {
                charts.profitLine.data.labels = lineLabels;
                charts.profitLine.data.datasets[0].label = pointLabel;
                charts.profitLine.data.datasets[0].backgroundColor = highlightColor;
                charts.profitLine.data.datasets[0].data = highlightSeries;
                charts.profitLine.data.datasets[1].label = lineValueLabel;
                charts.profitLine.data.datasets[1].data = valSeries;
                charts.profitLine.data.datasets[2].data = costSeries;
                charts.profitLine.options.scales.y.min = idleMin;
                charts.profitLine.options.scales.y.suggestedMax = idleSuggestedMax;
                charts.profitLine.update('none');
            }
        }
    }

    /** 메인 손실복구 시뮬레이터의 보유 조건을 목표 주가 수익 탭으로 불러옵니다. */
    window.syncProfitFromMain = function () {
        const res = calculateCoreRecovery(state.capital, state.lossPct, false, 0);
        const hasMatchingUnitPrice = state.unitPrice > 0 && state.shareCount > 0 &&
            Math.abs(state.unitPrice * state.shareCount - res.capital) <= Math.max(1, res.capital * 0.001);

        if (hasMatchingUnitPrice) {
            document.getElementById('profitBuyPrice').value = formatInputAmountOrEmpty(state.unitPrice);
            document.getElementById('profitShares').value = formatCountOrEmpty(state.shareCount);
            const explicitCur = state.holdings.length === 1 ? (Number(state.holdings[0].curPrice) || 0) : 0;
            if (explicitCur > 0) {
                document.getElementById('profitCurPrice').value = formatInputAmountOrEmpty(explicitCur);
            } else if (res.lossPct > 0) {
                const curEst = state.currency === 'USD'
                    ? Number((state.unitPrice * (1 - res.lossPct / 100)).toFixed(2))
                    : Math.max(1, Math.round(state.unitPrice * (1 - res.lossPct / 100)));
                document.getElementById('profitCurPrice').value = formatInputAmountOrEmpty(curEst);
            } else {
                document.getElementById('profitCurPrice').value = '';
            }
        } else if (res.capital > 0) {
            const basePrice = state.currency === 'USD' ? 100 : 10000;
            const estShares = Math.max(1, Math.round(res.capital / basePrice));
            document.getElementById('profitBuyPrice').value = formatInputAmount(basePrice);
            document.getElementById('profitShares').value = formatCountOrEmpty(estShares);
            if (res.lossPct > 0) {
                const curEst = state.currency === 'USD'
                    ? Number((basePrice * (1 - res.lossPct / 100)).toFixed(2))
                    : Math.max(1, Math.round(basePrice * (1 - res.lossPct / 100)));
                document.getElementById('profitCurPrice').value = formatInputAmountOrEmpty(curEst);
            } else {
                document.getElementById('profitCurPrice').value = '';
            }
        }
        const singleNameForProfit = state.holdings.length === 1 ? (state.holdings[0]?.name || '') : '';
        applyAutoFeePresetForContext('profit', state.currency, singleNameForProfit);
        if (state.currency === 'USD' && state.simBuyFxRate > 0) {
            state.profitBuyFxRate = roundFxRate(state.simBuyFxRate);
            const profitBuyFxEl = document.getElementById('profitBuyFxInput');
            if (profitBuyFxEl) profitBuyFxEl.value = formatFxRateInput(state.simBuyFxRate);
        }
        updateProfitSimulator('syncFromMain');
    };

    window.jumpToProfitFromMain = function () {
        window.syncProfitFromMain();
        window.switchMainTab('profit');
    };

    // =========================================================================
    // 7-C. 내 보유 종목 암호화 금고 (CRUD · 다중 합산 불러오기 · 매매 도우미)
    // =========================================================================

    /** 추가 매수 또는 일부 매도 후 새 평단가와 보유 수량을 계산합니다. */
    function calcTradeAdjustedStock(buyPrice, shares, mode, tradePrice, tradeShares) {
        const curPrice = Math.max(0, Number(buyPrice) || 0);
        const curShares = Math.max(0, Number(shares) || 0);
        const qty = Math.max(0, Number(tradeShares) || 0);
        if (mode === 'add') {
            const addP = Math.max(0, Number(tradePrice) || 0);
            if (addP <= 0 || qty <= 0) return { buyPrice: curPrice, shares: curShares, soldOut: false };
            const totalShares = curShares + qty;
            const totalCost = curPrice * curShares + addP * qty;
            const nextAvg = totalShares > 0 ? totalCost / totalShares : curPrice;
            return { buyPrice: nextAvg, shares: totalShares, soldOut: false };
        }
        const nextShares = Math.max(0, curShares - qty);
        return {
            buyPrice: curPrice,
            shares: nextShares,
            soldOut: nextShares <= 0
        };
    }

    /** 선택된 보유 종목 목록으로부터 손실복구 STEP 1 합산 데이터와 가중 손실률을 계산합니다. */
    function buildMultiStockLoadPayload(stocksList, targetCurrency) {
        const filtered = stocksList.filter(s => s.currency === targetCurrency && s.buyPrice > 0 && s.shares > 0);
        const holdings = filtered.map((s, idx) => ({
            id: idx + 1,
            name: String(s.name || ''),
            unitPrice: Number(s.buyPrice) || 0,
            shares: Number(s.shares) || 0,
            curPrice: Math.max(0, Number(s.curPrice) || 0)
        }));
        const totalCapital = holdings.reduce((sum, h) => sum + (h.unitPrice * h.shares), 0);

        const hasAnyCurPrice = filtered.some(s => Number(s.curPrice) > 0);
        let lossPct = 0;
        if (hasAnyCurPrice && totalCapital > 0) {
            const totalCurVal = filtered.reduce((sum, s) => {
                const effCur = Number(s.curPrice) > 0 ? Number(s.curPrice) : Number(s.buyPrice);
                return sum + (effCur * Number(s.shares));
            }, 0);
            lossPct = totalCurVal < totalCapital
                ? clamp(((totalCapital - totalCurVal) / totalCapital) * 100, 0, 99.9)
                : 0;
        }
        return { holdings, totalCapital, lossPct, hasAnyCurPrice, count: filtered.length };
    }

    /** 종목 등록·수정 폼에서 USD 매입 환율 힌트(원화 매입 원금 & 오늘 환율 대비 환차율)를 갱신합니다. */
    function updateStockBuyFxHint() {
        const hintEl = document.getElementById('stockBuyFxHint');
        if (!hintEl) return;
        if (state.stockFormCurrency !== 'USD') {
            hintEl.innerHTML = '';
            return;
        }
        const buyPrice = Math.max(0, parseCleanNumber(document.getElementById('stockBuyPriceInput')?.value, 0));
        const shares = Math.max(0, parseCleanNumber(document.getElementById('stockSharesInput')?.value, 0));
        const buyFx = roundFxRate(parseCleanNumber(document.getElementById('stockBuyFxInput')?.value, 0));
        const todayFx = roundFxRate(getActiveFxRate());

        if (buyPrice > 0 && shares > 0) {
            hintEl.innerHTML = buildUsdCapitalFxHtml(buyPrice * shares, buyFx, todayFx, {
                theme: 'light',
                layout: 'inline',
                curLabel: '현재환율',
                showPromptWhenNoBuyFx: true
            });
            return;
        }
        if (buyFx <= 0) {
            hintEl.textContent = `미입력 시 오늘 환율(${formatFxRateLabel(todayFx)})을 적용합니다.`;
            return;
        }
        const fxDiffPct = ((todayFx - buyFx) / buyFx) * 100;
        const diffSign = fxDiffPct >= 0 ? '+' : '';
        hintEl.innerHTML = `<div class="fx-group"><span class="fx-chunk">매입 ${escapeHTML(formatFxRateLabel(buyFx))}</span><span class="fx-chunk">→ 오늘 ${escapeHTML(formatFxRateLabel(todayFx))}</span><span class="fx-chunk">(환차 ${diffSign}${fxDiffPct.toFixed(1)}%)</span></div>`;
    }

    /** 보유 종목 등록 폼 매입 환율 칸에 오늘 환율을 즉시 채웁니다. */
    window.fillTodayFxToStockForm = function () {
        const el = document.getElementById('stockBuyFxInput');
        if (!el) return;
        el.value = formatFxRateInput(getActiveFxRate());
        updateStockBuyFxHint();
    };

    /** 종목 등록·수정 폼의 통화 스위치 상태를 갱신합니다. */
    window.setStockFormCurrency = function (curr) {
        state.stockFormCurrency = curr === 'USD' ? 'USD' : 'KRW';
        const btnKrw = document.getElementById('stockCurrKRW');
        const btnUsd = document.getElementById('stockCurrUSD');
        if (btnKrw && btnUsd) {
            if (state.stockFormCurrency === 'USD') {
                btnUsd.className = 'py-1.5 rounded-lg text-[11px] font-extrabold bg-white text-slate-900 shadow-xs whitespace-nowrap shrink-0';
                btnKrw.className = 'py-1.5 rounded-lg text-[11px] font-semibold text-slate-600 whitespace-nowrap shrink-0';
            } else {
                btnKrw.className = 'py-1.5 rounded-lg text-[11px] font-extrabold bg-white text-slate-900 shadow-xs whitespace-nowrap shrink-0';
                btnUsd.className = 'py-1.5 rounded-lg text-[11px] font-semibold text-slate-600 whitespace-nowrap shrink-0';
            }
        }
        document.querySelectorAll('.stock-form-unit-suffix').forEach(el => {
            el.textContent = state.stockFormCurrency === 'USD' ? 'USD' : '원';
        });
        ['stockBuyPriceInput', 'stockCurPriceInput', 'stockTargetPriceInput', 'tradeAddPrice'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.dataset.readableCurrency = state.stockFormCurrency;
        });
        const buyInput = document.getElementById('stockBuyPriceInput');
        if (buyInput) buyInput.placeholder = state.stockFormCurrency === 'USD' ? '예: 120' : '예: 85,000';
        const buyFxWrap = document.getElementById('stockBuyFxWrap');
        if (buyFxWrap) buyFxWrap.classList.toggle('hidden', state.stockFormCurrency !== 'USD');
        updateStockBuyFxHint();
        refreshAllReadableHints();
    };

    /** 종목 추가 매수 / 일부 매도 도우미 탭 전환 */
    window.switchStockTradeTab = function (tab) {
        state.stockTradeTab = tab === 'sell' ? 'sell' : 'add';
        const btnAdd = document.getElementById('tradeTabAddBtn');
        const btnSell = document.getElementById('tradeTabSellBtn');
        const panelAdd = document.getElementById('tradePanelAdd');
        const panelSell = document.getElementById('tradePanelSell');
        if (!btnAdd || !btnSell || !panelAdd || !panelSell) return;

        if (state.stockTradeTab === 'sell') {
            btnSell.className = 'px-2 py-0.5 rounded-md text-[10px] font-bold bg-white text-rose-700 shadow-xs whitespace-nowrap shrink-0';
            btnAdd.className = 'px-2 py-0.5 rounded-md text-[10px] font-semibold text-slate-600 whitespace-nowrap shrink-0';
            panelSell.classList.remove('hidden');
            panelAdd.classList.add('hidden');
        } else {
            btnAdd.className = 'px-2 py-0.5 rounded-md text-[10px] font-bold bg-white text-indigo-700 shadow-xs whitespace-nowrap shrink-0';
            btnSell.className = 'px-2 py-0.5 rounded-md text-[10px] font-semibold text-slate-600 whitespace-nowrap shrink-0';
            panelAdd.classList.remove('hidden');
            panelSell.classList.add('hidden');
        }
    };

    /** 수정 도우미에서 추가 매수 / 일부 매도 계산 결과를 폼 입력란에 즉시 적용합니다. */
    window.applyTradeAdjust = function (mode) {
        const curBuy = Math.max(0, parseCleanNumber(document.getElementById('stockBuyPriceInput')?.value, 0));
        const curShares = Math.max(0, parseCleanNumber(document.getElementById('stockSharesInput')?.value, 0));
        const curr = state.stockFormCurrency;
        const fmtPrice = (v) => curr === 'USD'
            ? (v > 0 ? Number(v.toFixed(2)).toLocaleString('en-US', { maximumFractionDigits: 2 }) : '')
            : (v > 0 ? Math.round(v).toLocaleString('ko-KR') : '');

        if (mode === 'add') {
            const addP = Math.max(0, parseCleanNumber(document.getElementById('tradeAddPrice')?.value, 0));
            const addQ = Math.max(0, parseCleanNumber(document.getElementById('tradeAddShares')?.value, 0));
            if (addP <= 0 || addQ <= 0) {
                alert('추가 매수가와 추가 수량을 모두 입력해 주세요.');
                return;
            }
            const next = calcTradeAdjustedStock(curBuy, curShares, 'add', addP, addQ);
            document.getElementById('stockBuyPriceInput').value = fmtPrice(next.buyPrice);
            document.getElementById('stockSharesInput').value = formatCountOrEmpty(next.shares, 4);
            document.getElementById('tradeAddPrice').value = '';
            document.getElementById('tradeAddShares').value = '';
            refreshAllReadableHints();
            return;
        }

        const sellQ = Math.max(0, parseCleanNumber(document.getElementById('tradeSellShares')?.value, 0));
        if (sellQ <= 0) {
            alert('매도할 주식 수를 입력해 주세요.');
            return;
        }
        const next = calcTradeAdjustedStock(curBuy, curShares, 'sell', 0, sellQ);
        if (next.soldOut) {
            if (state.editingStockId && confirm('보유 수량이 0주가 되어 전량 매도 상태입니다. 이 종목을 목록에서 삭제할까요?')) {
                window.deleteStockItem(state.editingStockId, true);
                window.resetStockForm();
            } else {
                document.getElementById('stockSharesInput').value = '';
                document.getElementById('tradeSellShares').value = '';
                refreshAllReadableHints();
            }
            return;
        }
        document.getElementById('stockSharesInput').value = formatCountOrEmpty(next.shares, 4);
        document.getElementById('tradeSellShares').value = '';
        refreshAllReadableHints();
    };

    /** 종목 등록·수정 폼을 초기 신규 등록 상태로 리셋합니다. */
    window.resetStockForm = function () {
        state.editingStockId = null;
        const titleEl = document.getElementById('stockFormTitle');
        const submitEl = document.getElementById('btnStockFormSubmit');
        const cancelEl = document.getElementById('btnStockFormCancel');
        const helperEl = document.getElementById('stockTradeHelper');
        if (titleEl) titleEl.textContent = '새 보유 종목 등록';
        if (submitEl) submitEl.textContent = '보유 종목 암호화 저장';
        if (cancelEl) cancelEl.classList.add('hidden');
        if (helperEl) helperEl.classList.add('hidden');

        ['stockNameInput', 'stockTickerInput', 'stockBuyPriceInput', 'stockSharesInput', 'stockCurPriceInput', 'stockTargetPriceInput', 'stockBuyFxInput', 'stockMemoInput', 'tradeAddPrice', 'tradeAddShares', 'tradeSellShares'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.value = '';
        });
        window.setStockFormCurrency(state.currency);
        updateStockBuyFxHint();
        refreshAllReadableHints();
    };

    /** 종목 등록·수정을 제출해 암호화 금고에 저장합니다. */
    window.submitStockForm = function () {
        const name = (document.getElementById('stockNameInput')?.value || '').trim();
        const ticker = (document.getElementById('stockTickerInput')?.value || '').trim().toUpperCase();
        const buyPrice = Math.max(0, parseCleanNumber(document.getElementById('stockBuyPriceInput')?.value, 0));
        const shares = Math.max(0, parseCleanNumber(document.getElementById('stockSharesInput')?.value, 0));
        const curPrice = Math.max(0, parseCleanNumber(document.getElementById('stockCurPriceInput')?.value, 0));
        const targetPrice = Math.max(0, parseCleanNumber(document.getElementById('stockTargetPriceInput')?.value, 0));
        const buyFxRate = state.stockFormCurrency === 'USD'
            ? roundFxRate(parseCleanNumber(document.getElementById('stockBuyFxInput')?.value, 0))
            : 0;
        const memo = (document.getElementById('stockMemoInput')?.value || '').trim();

        if (!name) {
            alert('종목명을 입력해 주세요. (예: 삼성전자, NVDA)');
            document.getElementById('stockNameInput')?.focus();
            return;
        }
        if (buyPrice <= 0 || shares <= 0) {
            alert('매수 평단가와 보유 주식 수는 0보다 커야 합니다.');
            return;
        }

        const nowTs = Date.now();
        const nowLabel = new Date(nowTs).toLocaleDateString('ko-KR');
        const roundedBuy = state.stockFormCurrency === 'USD' ? Number(buyPrice.toFixed(4)) : Math.round(buyPrice * 100) / 100;

        if (state.editingStockId) {
            const idx = state.stocks.findIndex(s => s.id === state.editingStockId);
            if (idx >= 0) {
                state.stocks[idx] = {
                    ...state.stocks[idx],
                    name,
                    ticker,
                    currency: state.stockFormCurrency,
                    buyPrice: roundedBuy,
                    shares,
                    curPrice,
                    targetPrice,
                    buyFxRate,
                    memo,
                    updatedAt: nowLabel,
                    updatedTs: nowTs
                };
                if (state.deletedStockIds) delete state.deletedStockIds[String(state.editingStockId)];
            }
        } else {
            const newId = `stk_${nowTs}_${Math.random().toString(36).slice(2, 6)}`;
            state.stocks.unshift({
                id: newId,
                name,
                ticker,
                currency: state.stockFormCurrency,
                buyPrice: roundedBuy,
                shares,
                curPrice,
                targetPrice,
                buyFxRate,
                memo,
                updatedAt: nowLabel,
                updatedTs: nowTs
            });
            if (state.deletedStockIds) delete state.deletedStockIds[newId];
        }

        persistVault(true);
        window.resetStockForm();
        renderStocksUI();
    };

    /** 특정 종목을 좌측 수정 폼으로 불러옵니다. */
    window.editStockItem = function (stockId) {
        const item = state.stocks.find(s => s.id === stockId);
        if (!item) return;
        state.editingStockId = item.id;
        window.setStockFormCurrency(item.currency || 'KRW');

        const fmtP = (v) => {
            if (!(v > 0)) return '';
            return item.currency === 'USD'
                ? Number(v.toFixed(2)).toLocaleString('en-US', { maximumFractionDigits: 2 })
                : Math.round(v).toLocaleString('ko-KR');
        };

        document.getElementById('stockNameInput').value = item.name || '';
        const tickerEl = document.getElementById('stockTickerInput');
        if (tickerEl) tickerEl.value = item.ticker || '';
        document.getElementById('stockBuyPriceInput').value = fmtP(item.buyPrice);
        document.getElementById('stockSharesInput').value = formatCountOrEmpty(item.shares, 4);
        document.getElementById('stockCurPriceInput').value = fmtP(item.curPrice);
        document.getElementById('stockTargetPriceInput').value = fmtP(item.targetPrice);
        const buyFxEl = document.getElementById('stockBuyFxInput');
        if (buyFxEl) {
            buyFxEl.value = (item.currency === 'USD' && Number(item.buyFxRate) > 0)
                ? formatFxRateInput(item.buyFxRate)
                : '';
        }
        document.getElementById('stockMemoInput').value = item.memo || '';

        document.getElementById('stockFormTitle').textContent = `'${item.name}' 정보 수정`;
        document.getElementById('btnStockFormSubmit').textContent = '수정 내용 암호화 저장';
        document.getElementById('btnStockFormCancel').classList.remove('hidden');
        document.getElementById('stockTradeHelper').classList.remove('hidden');
        window.switchStockTradeTab('add');
        updateStockBuyFxHint();
        refreshAllReadableHints();
        document.getElementById('stockNameInput').focus();
    };

    /** 보유 종목 삭제 (전량 매도 정리) */
    window.deleteStockItem = function (stockId, skipConfirm = false) {
        const target = state.stocks.find(s => s.id === stockId);
        if (!target) return;
        if (!skipConfirm && !confirm(`'${target.name}' 종목을 내 보유 종목에서 삭제할까요? (전량 매도 등)`)) {
            return;
        }
        state.stocks = state.stocks.filter(s => s.id !== stockId);
        state.selectedStockIds = state.selectedStockIds.filter(id => id !== stockId);
        // 다른 기기에서 부활하지 않도록 삭제 시각 Tombstone 기록
        if (!state.deletedStockIds || typeof state.deletedStockIds !== 'object') state.deletedStockIds = {};
        state.deletedStockIds[String(stockId)] = Date.now();
        if (state.editingStockId === stockId) window.resetStockForm();
        if (state.activeLoadedStockId === stockId) state.activeLoadedStockId = null;
        persistVault(true);
        renderStocksUI();
    };

    /** 보유 종목 모달 열기 / 닫기 */
    window.openStocksModal = function (context = 'manage', options = {}) {
        state.stocksReturnContext = context || 'manage';
        const sortSelectEl = document.getElementById('stockSortSelect');
        if (sortSelectEl) sortSelectEl.value = state.stockSortMode || 'custom';
        if (context === 'simulator' || context === 'profit') {
            const targetFilter = ['ALL', 'KRW', 'USD'].includes(state.quickStockFilter) ? state.quickStockFilter : 'ALL';
            if (window.setStockFilter) window.setStockFilter(targetFilter);
            if (!options.preserveFormCurrency && !state.editingStockId && (targetFilter === 'KRW' || targetFilter === 'USD')) {
                if (window.setStockFormCurrency) window.setStockFormCurrency(targetFilter);
            }
        }
        syncPrivacyUI();
        renderStocksUI();
        document.getElementById('stocksModal')?.classList.remove('hidden');
        if (window.__notifyModalOpened) window.__notifyModalOpened('stocks');
    };

    window.closeStocksModal = function () {
        document.getElementById('stocksModal')?.classList.add('hidden');
        if (window.__notifyModalClosed) window.__notifyModalClosed();
    };

    /** 선택한 정렬 기준에 따라 종목 배열 사본을 정렬합니다. */
    function sortStocksList(list, sortMode = 'custom', fxRate = 1400) {
        const arr = [...list];
        if (sortMode === 'custom') return arr;
        const safeFx = fxRate > 0 ? fxRate : 1400;
        const krwCostOf = (s) => {
            const factor = (s.currency || 'KRW') === 'USD'
                ? (Number(s.buyFxRate) > 0 ? Number(s.buyFxRate) : safeFx)
                : 1;
            return (Number(s.buyPrice) || 0) * (Number(s.shares) || 0) * factor;
        };

        if (sortMode === 'costDesc') {
            return arr.sort((a, b) => krwCostOf(b) - krwCostOf(a));
        }
        if (sortMode === 'costAsc') {
            return arr.sort((a, b) => krwCostOf(a) - krwCostOf(b));
        }
        if (sortMode === 'nameAsc') {
            return arr.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ko-KR'));
        }
        if (sortMode === 'currency') {
            return arr.sort((a, b) => {
                const ca = (a.currency || 'KRW') === 'USD' ? 1 : 0;
                const cb = (b.currency || 'KRW') === 'USD' ? 1 : 0;
                if (ca !== cb) return ca - cb;
                return krwCostOf(b) - krwCostOf(a);
            });
        }
        if (sortMode === 'recent') {
            return arr.sort((a, b) => (Number(b.updatedTs) || 0) - (Number(a.updatedTs) || 0));
        }
        return arr;
    }

    /** 정렬 기준 드롭다운 변경 */
    window.setStockSortMode = function (mode) {
        state.stockSortMode = mode || 'custom';
        const sortSelectEl = document.getElementById('stockSortSelect');
        if (sortSelectEl) sortSelectEl.value = state.stockSortMode;
        renderStocksUI();
        if (state.vaultLoaded) persistVault(true);
    };

    /** 위/아래 화살표 버튼으로 종목 순서를 1칸 이동합니다 (직접 정렬 모드로 전환 후 저장). */
    window.moveStockOrder = function (stockId, direction) {
        if (!stockId || (direction !== -1 && direction !== 1)) return;
        const visible = getFilteredStocks();
        const visIdx = visible.findIndex(s => s.id === stockId);
        const targetVisIdx = visIdx + direction;
        if (visIdx < 0 || targetVisIdx < 0 || targetVisIdx >= visible.length) return;

        if (state.stockSortMode !== 'custom') {
            state.stocks = sortStocksList(state.stocks, state.stockSortMode, getActiveFxRate());
            state.stockSortMode = 'custom';
            const sortSelectEl = document.getElementById('stockSortSelect');
            if (sortSelectEl) sortSelectEl.value = 'custom';
        }

        const idxA = state.stocks.findIndex(s => s.id === visible[visIdx].id);
        const idxB = state.stocks.findIndex(s => s.id === visible[targetVisIdx].id);
        if (idxA < 0 || idxB < 0) return;

        const temp = state.stocks[idxA];
        state.stocks[idxA] = state.stocks[idxB];
        state.stocks[idxB] = temp;

        renderStocksUI();
        if (state.vaultLoaded) persistVault(true);
    };

    /** 드래그 앤 드롭으로 fromId 종목을 toId 위치로 재배치합니다. */
    window.reorderStockByDrag = function (fromId, toId) {
        if (!fromId || !toId || fromId === toId) return;
        if (state.stockSortMode !== 'custom') {
            state.stocks = sortStocksList(state.stocks, state.stockSortMode, getActiveFxRate());
            state.stockSortMode = 'custom';
            const sortSelectEl = document.getElementById('stockSortSelect');
            if (sortSelectEl) sortSelectEl.value = 'custom';
        }
        const origFrom = state.stocks.findIndex(s => s.id === fromId);
        const origTo = state.stocks.findIndex(s => s.id === toId);
        if (origFrom < 0 || origTo < 0 || origFrom === origTo) return;

        const [moved] = state.stocks.splice(origFrom, 1);
        state.stocks.splice(origTo, 0, moved);

        renderStocksUI();
        if (state.vaultLoaded) persistVault(true);
    };

    /** 통화 필터 및 다중 선택 제어 */
    window.setStockFilter = function (curr) {
        state.stockFilterCurr = curr;
        ['ALL', 'KRW', 'USD'].forEach(key => {
            const btn = document.getElementById(`stockFilter-${key}`);
            if (!btn) return;
            btn.className = key === curr
                ? 'px-2.5 py-1 rounded-md text-xs font-bold bg-white text-slate-900 shadow-xs whitespace-nowrap shrink-0'
                : 'px-2.5 py-1 rounded-md text-xs font-semibold text-slate-600 whitespace-nowrap shrink-0';
        });
        renderStocksList();
    };

    /** Npay 증권 종목 시세(또는 네이버 검색) URL을 생성합니다. */
    function buildNpayStockUrl({ ticker = '', name = '', currency = 'KRW' } = {}) {
        const cleanTicker = String(ticker || '').trim().toUpperCase();
        const cleanName = String(name || '').trim();
        if (/^\d{6}$/.test(cleanTicker)) {
            return `https://m.stock.naver.com/domestic/stock/${cleanTicker}/total`;
        }
        if (/^[A-Z0-9-]{1,8}\.[A-Z]{1,3}$/.test(cleanTicker)) {
            return `https://m.stock.naver.com/worldstock/stock/${cleanTicker}/total`;
        }
        if (cleanTicker) {
            return `https://search.naver.com/search.naver?query=${encodeURIComponent(`${cleanTicker} 주가`)}`;
        }
        if (cleanName) {
            return `https://search.naver.com/search.naver?query=${encodeURIComponent(`${cleanName} 주가`)}`;
        }
        return 'https://m.stock.naver.com/';
    }

    /** Npay 증권 및 네이버 검색 화이트리스트 HTTPS URL인지 검증합니다. */
    function isAllowedNpayUrl(rawUrl) {
        try {
            const parsed = new URL(String(rawUrl || ''));
            return parsed.protocol === 'https:' &&
                ['m.stock.naver.com', 'finance.naver.com', 'search.naver.com'].includes(parsed.hostname.toLowerCase());
        } catch (_err) {
            return false;
        }
    }

    /** 화이트리스트 검증 후 플랫폼별 안전 경로로 Npay 증권 페이지를 엽니다. */
    function openNpayUrl(url) {
        if (!isAllowedNpayUrl(url)) return;
        const macBridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.scenarioStore;
        if (macBridge) {
            macBridge.postMessage({ action: 'openExternal', url });
            return;
        }
        if (window.desktopScenarioStore && typeof window.desktopScenarioStore.openExternal === 'function') {
            window.desktopScenarioStore.openExternal(url);
            return;
        }
        window.open(url, '_blank', 'noopener,noreferrer');
    }

    window.openNpayForStock = function (stockId) {
        const item = state.stocks.find(s => s.id === stockId);
        if (!item) return;
        openNpayUrl(buildNpayStockUrl(item));
    };

    window.openNpayForFormStock = function () {
        const ticker = document.getElementById('stockTickerInput')?.value || '';
        const name = document.getElementById('stockNameInput')?.value || '';
        openNpayUrl(buildNpayStockUrl({ ticker, name, currency: state.stockFormCurrency }));
    };

    window.openNpayForContext = function (_ctx) {
        const activeStock = state.stocks.find(s => s.id === state.activeLoadedStockId);
        if (activeStock) {
            openNpayUrl(buildNpayStockUrl(activeStock));
            return;
        }
        const singleNamedHolding = state.holdings.find(h => (h.name || '').trim());
        if (singleNamedHolding) {
            openNpayUrl(buildNpayStockUrl({ name: singleNamedHolding.name, currency: state.currency }));
            return;
        }
        openNpayUrl('https://m.stock.naver.com/');
    };

    /** STEP 1 다중 종목 개별 행의 종목명/통화로 Npay 증권 시세를 바로 엽니다. */
    window.openNpayForHoldingRow = function (holdingId) {
        const row = state.holdings.find(h => h.id === Number(holdingId));
        if (row && (row.name || '').trim()) {
            const matchedStock = state.stocks.find(s => (s.name || '').trim() === row.name.trim());
            if (matchedStock) {
                openNpayUrl(buildNpayStockUrl(matchedStock));
                return;
            }
            openNpayUrl(buildNpayStockUrl({ name: row.name, currency: state.currency }));
            return;
        }
        openNpayUrl('https://m.stock.naver.com/');
    };

    /** 실전 손실복구·목표수익 화면에서 확인한 현재 주가와 매입 환율을 불러온 종목 금고에 원클릭 저장합니다. */
    window.syncActiveStockCurPrice = function (source = 'simulator') {
        const target = state.stocks.find(s => s.id === state.activeLoadedStockId);
        if (!target) return;

        let newCurPrice = 0;
        if (source === 'profit') {
            newCurPrice = Math.max(0, parseCleanNumber(document.getElementById('profitCurPrice')?.value, 0));
            if (target.currency === 'USD' && state.currency === 'USD' && state.profitBuyFxRate > 0) {
                target.buyFxRate = roundFxRate(state.profitBuyFxRate);
            }
        } else {
            const simElVal = parseCleanNumber(document.getElementById('simCurPriceInput')?.value, 0);
            const hCur = state.holdings.length === 1 ? (Number(state.holdings[0]?.curPrice) || 0) : 0;
            newCurPrice = Math.max(0, simElVal > 0 ? simElVal : hCur);
            if (target.currency === 'USD' && state.currency === 'USD' && state.simBuyFxRate > 0) {
                target.buyFxRate = roundFxRate(state.simBuyFxRate);
            }
        }

        if (newCurPrice > 0) {
            target.curPrice = target.currency === 'USD' ? Number(newCurPrice.toFixed(2)) : Math.round(newCurPrice);
        }
        const nowTs = Date.now();
        target.updatedAt = new Date(nowTs).toLocaleDateString('ko-KR');
        target.updatedTs = nowTs;

        persistVault(true);
        renderStocksUI();

        const btnId = source === 'profit' ? 'btnSyncProfitCurPriceToStock' : 'btnSyncSimCurPriceToStock';
        const btn = document.getElementById(btnId);
        if (btn) {
            btn.textContent = '저장됨 ✓';
            setTimeout(() => {
                btn.textContent = '현재가 저장';
            }, 1800);
        }
    };

    function getFilteredStocks() {
        const q = (state.stockSearchQuery || '').trim().toLowerCase();
        const filtered = state.stocks.filter(s => {
            if (state.stockFilterCurr !== 'ALL' && s.currency !== state.stockFilterCurr) return false;
            if (!q) return true;
            return (s.name || '').toLowerCase().includes(q) ||
                (s.ticker || '').toLowerCase().includes(q) ||
                (s.memo || '').toLowerCase().includes(q);
        });
        return sortStocksList(filtered, state.stockSortMode, getActiveFxRate());
    }

    window.toggleStockSelection = function (stockId) {
        if (state.selectedStockIds.includes(stockId)) {
            state.selectedStockIds = state.selectedStockIds.filter(id => id !== stockId);
        } else {
            state.selectedStockIds = [...state.selectedStockIds, stockId];
        }
        updateStockMultiSelectionBar();
    };

    window.selectAllVisibleStocks = function () {
        const visibleIds = getFilteredStocks().map(s => s.id);
        state.selectedStockIds = Array.from(new Set([...state.selectedStockIds, ...visibleIds]));
        renderStocksList();
    };

    window.clearSelectedStocks = function () {
        state.selectedStockIds = [];
        renderStocksList();
    };

    function updateStockMultiSelectionBar() {
        const countEl = document.getElementById('selectedStockCountText');
        const btnLoad = document.getElementById('btnLoadSelectedStocks');
        const validSet = new Set(state.stocks.map(s => s.id));
        state.selectedStockIds = state.selectedStockIds.filter(id => validSet.has(id));
        const cnt = state.selectedStockIds.length;
        if (countEl) countEl.textContent = `${cnt}개 선택됨`;
        if (btnLoad) btnLoad.disabled = cnt === 0;
    }

    /** 포트폴리오 요약 바 렌더링 */
    function renderPortfolioSummary() {
        const el = document.getElementById('stocksPortfolioSummary');
        if (!el) return;
        if (state.stocks.length === 0) {
            el.innerHTML = '<div class="text-xs text-slate-300">아직 등록된 종목이 없습니다. 아래에서 보유 종목을 등록하면 총 투자 원금과 손익·목표 수익을 한눈에 요약해 드립니다.</div>';
            return;
        }

        const fx = getActiveFxRate();
        const groups = ['KRW', 'USD'].map(curr => {
            const list = state.stocks.filter(s => (s.currency || 'KRW') === curr);
            if (list.length === 0) return null;
            const totalCost = list.reduce((sum, s) => sum + (s.buyPrice * s.shares), 0);
            const hasCustomBuyFx = curr === 'USD' && list.some(s => Number(s.buyFxRate) > 0);
            const krwBuyCostTotal = curr === 'USD'
                ? list.reduce((sum, s) => sum + Math.round(s.buyPrice * s.shares * (Number(s.buyFxRate) > 0 ? Number(s.buyFxRate) : fx)), 0)
                : 0;
            const krwCurCostTotal = curr === 'USD'
                ? list.reduce((sum, s) => sum + Math.round(s.buyPrice * s.shares * fx), 0)
                : 0;
            const usdFxDiff = krwCurCostTotal - krwBuyCostTotal;
            const usdFxDiffPct = krwBuyCostTotal > 0 ? (usdFxDiff / krwBuyCostTotal) * 100 : 0;

            const curKnown = list.filter(s => s.curPrice > 0);
            const curKnownCost = curKnown.reduce((sum, s) => sum + (s.buyPrice * s.shares), 0);
            const curKnownVal = curKnown.reduce((sum, s) => sum + (s.curPrice * s.shares), 0);
            const curPnl = curKnownVal - curKnownCost;
            const curPct = curKnownCost > 0 ? (curPnl / curKnownCost) * 100 : null;
            const targetKnown = list.filter(s => s.targetPrice > 0);
            const targetProfit = targetKnown.reduce((sum, s) => sum + ((s.targetPrice - s.buyPrice) * s.shares), 0);

            let krwRealBadge = '';
            if (hasCustomBuyFx && curKnown.length > 0) {
                const krwCostKnown = curKnown.reduce((sum, s) => sum + Math.round(s.buyPrice * s.shares * (Number(s.buyFxRate) > 0 ? Number(s.buyFxRate) : fx)), 0);
                const krwValKnown = curKnown.reduce((sum, s) => sum + Math.round(s.curPrice * s.shares * fx), 0);
                const krwRealPnl = krwValKnown - krwCostKnown;
                const krwRealPct = krwCostKnown > 0 ? (krwRealPnl / krwCostKnown) * 100 : 0;
                krwRealBadge = `<span class="fx-chunk">원화 실질(오늘 환율): <strong class="${krwRealPnl >= 0 ? 'text-sky-300' : 'text-rose-400'}">${krwRealPct >= 0 ? '+' : ''}${krwRealPct.toFixed(1)}%</strong><strong class="${krwRealPnl >= 0 ? 'text-sky-300' : 'text-rose-400'}">(${krwRealPnl >= 0 ? '+' : '-'}${escapeHTML(formatPreciseKrw(Math.abs(krwRealPnl)))})</strong></span>`;
            }

            const curBadge = curPct !== null
                ? `<span class="font-bold ${curPct >= 0 ? 'text-emerald-400' : 'text-rose-400'} whitespace-nowrap">${curPct >= 0 ? '+' : ''}${curPct.toFixed(1)}% (${curPnl >= 0 ? '+' : '-'}${escapeHTML(formatMoney(Math.abs(curPnl), curr))})</span>`
                : '<span class="text-slate-400 whitespace-nowrap">현재가 미입력</span>';
            const tgtBadge = targetKnown.length > 0
                ? `<span class="font-bold text-amber-300 whitespace-nowrap">${targetProfit >= 0 ? '+' : '-'}${escapeHTML(formatMoney(Math.abs(targetProfit), curr))}</span>`
                : '<span class="text-slate-400 whitespace-nowrap">목표가 미입력</span>';

            let usdCostDetailHtml = '';
            if (curr === 'USD') {
                if (hasCustomBuyFx) {
                    const diffSign = usdFxDiff > 0 ? '+' : (usdFxDiff < 0 ? '-' : '');
                    const pctSign = usdFxDiffPct > 0 ? '+' : '';
                    const diffCls = usdFxDiff > 0 ? 'text-emerald-300' : (usdFxDiff < 0 ? 'text-rose-300' : 'text-slate-300');
                    usdCostDetailHtml = `<span class="fx-chunk text-[11px] text-sky-300">(매입 ${escapeHTML(formatPreciseKrw(krwBuyCostTotal))}</span><span class="fx-chunk text-[11px] text-sky-300">→ 현재환율 ${escapeHTML(formatPreciseKrw(krwCurCostTotal))}</span><span class="fx-chunk text-[11px] text-sky-300">· <strong class="${diffCls}">환차 ${diffSign}${escapeHTML(formatPreciseKrw(Math.abs(usdFxDiff)))}</strong><strong class="${diffCls}">(${pctSign}${usdFxDiffPct.toFixed(1)}%)</strong>)</span>`;
                } else {
                    usdCostDetailHtml = `<span class="fx-chunk text-[11px] text-sky-300">(현재환율 ${escapeHTML(formatPreciseKrw(krwCurCostTotal))})</span>`;
                }
            }

            return `
                <div class="flex flex-wrap items-center justify-between gap-2 bg-slate-800/80 rounded-xl px-3.5 py-2 border border-slate-700/80">
                    <div class="fx-group items-center gap-y-1">
                        <span class="px-2 py-0.5 rounded-md bg-amber-500/20 text-amber-300 text-[11px] font-extrabold whitespace-nowrap shrink-0">${curr} (${list.length}종목)</span>
                        <span class="fx-chunk text-xs text-slate-300">총 원금 <strong class="text-white">${escapeHTML(formatMoney(totalCost, curr))}</strong></span>
                        ${usdCostDetailHtml}
                    </div>
                    <div class="fx-group gap-x-3 text-[11px]">
                        <span class="fx-chunk">현재 평가손익: ${curBadge}</span>
                        ${krwRealBadge}
                        <span class="fx-chunk">목표 도달 시 예상 수익: ${tgtBadge}</span>
                    </div>
                </div>
            `;
        }).filter(Boolean);

        // KRW + USD 혼합 보유 시 한·미 통합 포트폴리오 총합 줄 자동 추가 (매입 환율 입력 종목은 매입 당시 원화 원금 반영)
        const hasKrw = state.stocks.some(s => (s.currency || 'KRW') === 'KRW');
        const hasUsd = state.stocks.some(s => (s.currency || 'KRW') === 'USD');
        if (hasKrw && hasUsd) {
            const buyFactorOf = (s) => (s.currency || 'KRW') === 'USD'
                ? (Number(s.buyFxRate) > 0 ? Number(s.buyFxRate) : fx)
                : 1;
            const curFactorOf = (s) => (s.currency || 'KRW') === 'USD' ? fx : 1;
            const combinedCost = state.stocks.reduce((sum, s) => sum + Math.round(s.buyPrice * s.shares * buyFactorOf(s)), 0);
            const combinedCurFxCost = state.stocks.reduce((sum, s) => sum + Math.round(s.buyPrice * s.shares * curFactorOf(s)), 0);
            const combinedFxDiff = combinedCurFxCost - combinedCost;
            const curKnown = state.stocks.filter(s => s.curPrice > 0);
            const curKnownCost = curKnown.reduce((sum, s) => sum + Math.round(s.buyPrice * s.shares * buyFactorOf(s)), 0);
            const curKnownVal = curKnown.reduce((sum, s) => sum + Math.round(s.curPrice * s.shares * curFactorOf(s)), 0);
            const curPnl = curKnownVal - curKnownCost;
            const curPct = curKnownCost > 0 ? (curPnl / curKnownCost) * 100 : null;
            const curText = curPct !== null
                ? `<span class="font-bold ${curPct >= 0 ? 'text-emerald-300' : 'text-rose-300'} whitespace-nowrap">${curPct >= 0 ? '+' : ''}${curPct.toFixed(1)}% (${curPnl >= 0 ? '+' : '-'}${escapeHTML(formatPreciseKrw(Math.abs(curPnl)))})</span>`
                : '<span class="text-slate-400 whitespace-nowrap">현재가 일부 미입력</span>';
            const fxDiffSpan = combinedFxDiff !== 0
                ? `<span class="fx-chunk">현재환율 원금 <strong class="text-sky-200">${escapeHTML(formatPreciseKrw(combinedCurFxCost))}</strong><strong class="${combinedFxDiff > 0 ? 'text-emerald-300' : 'text-rose-300'}">(${combinedFxDiff > 0 ? '+' : '-'}${escapeHTML(formatPreciseKrw(Math.abs(combinedFxDiff)))})</strong></span>`
                : '';
            groups.push(`
                <div class="flex flex-wrap items-center justify-between gap-2 bg-indigo-950/70 rounded-xl px-3.5 py-2 border border-indigo-500/40 text-[11px]">
                    <div class="fx-group items-center gap-y-1">
                        <span class="px-2 py-0.5 rounded-md bg-indigo-500/30 text-indigo-200 font-extrabold whitespace-nowrap shrink-0">한·미 통합 원화 총합</span>
                        <span class="fx-chunk text-slate-300">오늘 ${escapeHTML(formatFxRateLabel(fx))}</span>
                    </div>
                    <div class="fx-group gap-x-3">
                        <span class="fx-chunk">합산 매입원금 <strong class="text-white">${escapeHTML(formatPreciseKrw(combinedCost))}</strong></span>
                        ${fxDiffSpan}
                        <span class="fx-chunk">원화 실질 손익: ${curText}</span>
                    </div>
                </div>
            `);
        }

        el.innerHTML = `<div class="space-y-2">${groups.join('')}</div>`;
    }

    /** 보유 종목 카드 리스트 렌더링 */
    function renderStocksList() {
        const container = document.getElementById('stocksListContainer');
        if (!container) return;

        updateStockMultiSelectionBar();
        const filtered = getFilteredStocks();

        if (filtered.length === 0) {
            container.innerHTML = `
                <div class="rounded-2xl border border-dashed border-slate-300 bg-slate-50 p-8 text-center text-xs text-slate-500">
                    ${state.stocks.length === 0 ? '저장된 보유 종목이 없습니다. 왼쪽 폼에서 첫 종목을 저장해 보세요.' : '조건에 맞는 종목이 없습니다.'}
                </div>`;
            return;
        }

        const todayFx = getActiveFxRate();
        container.innerHTML = filtered.map((item, idx) => {
            const curr = item.currency || 'KRW';
            const cost = item.buyPrice * item.shares;
            const itemBuyFx = (curr === 'USD' && Number(item.buyFxRate) > 0) ? Number(item.buyFxRate) : 0;
            const isChecked = state.selectedStockIds.includes(item.id);
            const isFirst = idx === 0;
            const isLast = idx === filtered.length - 1;
            let curBadge = '';
            if (item.curPrice > 0) {
                const pnlPct = ((item.curPrice - item.buyPrice) / item.buyPrice) * 100;
                const recoverPct = item.curPrice < item.buyPrice ? ((item.buyPrice - item.curPrice) / item.curPrice) * 100 : 0;
                curBadge = pnlPct < 0
                    ? `<span class="px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200 text-[10px] font-bold whitespace-nowrap">${pnlPct.toFixed(1)}% · 본전 +${recoverPct.toFixed(1)}%</span>`
                    : `<span class="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold whitespace-nowrap">+${pnlPct.toFixed(1)}% 수익 중</span>`;
            }
            let fxBadge = '';
            let krwRealBadge = '';
            if (itemBuyFx > 0) {
                fxBadge = `<span class="px-1.5 py-0.2 rounded bg-sky-50 text-sky-800 border border-sky-200 text-[10px] font-bold whitespace-nowrap">매입 ${escapeHTML(formatFxRateLabel(itemBuyFx))}</span>`;
                if (item.curPrice > 0) {
                    const krwCost = Math.round(cost * itemBuyFx);
                    const krwVal = Math.round(item.curPrice * item.shares * todayFx);
                    const krwPnl = krwVal - krwCost;
                    const krwPct = krwCost > 0 ? (krwPnl / krwCost) * 100 : 0;
                    krwRealBadge = krwPnl >= 0
                        ? `<span class="px-2 py-0.5 rounded-full bg-sky-50 text-sky-800 border border-sky-200 text-[10px] font-bold whitespace-nowrap">원화 +${krwPct.toFixed(1)}% (+${escapeHTML(formatPreciseKrw(krwPnl))})</span>`
                        : `<span class="px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200 text-[10px] font-bold whitespace-nowrap">원화 ${krwPct.toFixed(1)}% (-${escapeHTML(formatPreciseKrw(Math.abs(krwPnl)))})</span>`;
                }
            }
            const usdCardKrwLine = curr === 'USD'
                ? `<div class="text-[11px] mt-1 leading-snug">${buildUsdCapitalFxHtml(cost, itemBuyFx, todayFx, { theme: 'light', layout: 'inline', curLabel: '현재환율' })}</div>`
                : '';
            let targetBadge = '';
            if (item.targetPrice > 0) {
                const tgtPct = ((item.targetPrice - item.buyPrice) / item.buyPrice) * 100;
                targetBadge = `<span class="px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 text-[10px] font-bold whitespace-nowrap">목표 ${tgtPct >= 0 ? '+' : ''}${tgtPct.toFixed(1)}%</span>`;
            }

            return `
                <div draggable="true" data-stock-id="${escapeHTML(item.id)}"
                    class="stock-card-item rounded-2xl border ${isChecked ? 'border-indigo-400 bg-indigo-50/30' : 'border-slate-200 bg-white'} p-3.5 shadow-xs space-y-2.5 transition-all">
                    <div class="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2">
                        <div class="flex items-start gap-2 min-w-0 flex-1">
                            <span title="드래그해 순서 변경" class="mt-1 text-slate-300 hover:text-slate-500 cursor-grab active:cursor-grabbing shrink-0 select-none">
                                <svg class="w-3.5 h-3.5" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                                    <circle cx="5" cy="3.5" r="1.2"/><circle cx="11" cy="3.5" r="1.2"/>
                                    <circle cx="5" cy="8" r="1.2"/><circle cx="11" cy="8" r="1.2"/>
                                    <circle cx="5" cy="12.5" r="1.2"/><circle cx="11" cy="12.5" r="1.2"/>
                                </svg>
                            </span>
                            <label class="flex items-start gap-2.5 cursor-pointer min-w-0 flex-1">
                                <input type="checkbox" ${isChecked ? 'checked' : ''} onchange="window.toggleStockSelection('${escapeHTML(item.id)}')"
                                    class="mt-1 w-4 h-4 accent-indigo-600 rounded cursor-pointer shrink-0">
                                <div class="min-w-0">
                                    <div class="flex flex-wrap items-center gap-1.5">
                                        <span class="text-sm font-extrabold text-slate-900">${escapeHTML(item.name)}</span>
                                        ${item.ticker ? `<span class="px-1.5 py-0.2 rounded bg-indigo-50 text-indigo-700 border border-indigo-200/80 text-[10px] font-extrabold">${escapeHTML(item.ticker)}</span>` : ''}
                                        <span class="px-1.5 py-0.2 rounded bg-slate-100 text-slate-600 text-[10px] font-bold">${curr}</span>
                                        ${fxBadge}
                                        ${curBadge}
                                        ${krwRealBadge}
                                        ${targetBadge}
                                    </div>
                                    <div class="fx-group text-xs text-slate-600 mt-0.5">
                                        <span class="fx-chunk">원금 <strong class="text-slate-900">${escapeHTML(formatMoney(cost, curr))}</strong></span>
                                        <span class="fx-chunk text-slate-400">·</span>
                                        <span class="fx-chunk">${escapeHTML(formatUnitPrice(item.buyPrice, curr))} × ${escapeHTML(formatSharesText(item.shares, 4))}</span>
                                    </div>
                                    ${usdCardKrwLine}
                                    ${item.memo ? `<div class="text-[11px] text-slate-400 mt-0.5 truncate">${escapeHTML(item.memo)}</div>` : ''}
                                </div>
                            </label>
                        </div>
                        <div class="flex items-center gap-1 shrink-0 self-end sm:self-auto">
                            <button type="button" ${isFirst ? 'disabled' : ''} onclick="window.moveStockOrder('${escapeHTML(item.id)}', -1)" title="위로 이동" aria-label="위로 이동"
                                class="p-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-600 disabled:opacity-30 disabled:cursor-not-allowed">
                                <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 15l-6-6-6 6"/></svg>
                            </button>
                            <button type="button" ${isLast ? 'disabled' : ''} onclick="window.moveStockOrder('${escapeHTML(item.id)}', 1)" title="아래로 이동" aria-label="아래로 이동"
                                class="p-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-600 disabled:opacity-30 disabled:cursor-not-allowed">
                                <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>
                            </button>
                            <button type="button" onclick="window.editStockItem('${escapeHTML(item.id)}')"
                                class="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-[11px] font-bold text-slate-700 whitespace-nowrap">수정</button>
                            <button type="button" onclick="window.deleteStockItem('${escapeHTML(item.id)}')"
                                class="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-[11px] font-bold text-rose-700 whitespace-nowrap">삭제</button>
                        </div>
                    </div>
                    <div class="flex flex-wrap items-center justify-between gap-1.5 pt-2 border-t border-slate-100">
                        <span class="text-[10px] text-slate-400">최근 수정: ${escapeHTML(item.updatedAt || '-')}</span>
                        <div class="flex flex-wrap gap-1.5">
                            <button type="button" onclick="window.openNpayForStock('${escapeHTML(item.id)}')" title="Npay 증권에서 실시간 시세 보기"
                                class="px-2 py-1 rounded-lg bg-emerald-50/70 hover:bg-emerald-100 border border-emerald-200 text-emerald-800 text-[11px] font-bold transition-colors whitespace-nowrap">Npay ↗</button>
                            <button type="button" onclick="window.loadStockToSimulator('${escapeHTML(item.id)}')"
                                class="px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-[11px] font-bold transition-colors whitespace-nowrap">손실복구 불러오기</button>
                            <button type="button" onclick="window.loadStockToProfit('${escapeHTML(item.id)}')"
                                class="px-2.5 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 text-[11px] font-bold transition-colors whitespace-nowrap">목표수익 불러오기</button>
                            <button type="button" onclick="window.loadStockToLab('${escapeHTML(item.id)}', 'dca')"
                                class="px-2.5 py-1 rounded-lg bg-sky-50 hover:bg-sky-100 text-sky-700 text-[11px] font-bold transition-colors whitespace-nowrap">물타기</button>
                        </div>
                    </div>
                </div>
            `;
        }).join('');

        // 카드 드래그 앤 드롭 순서 변경 이벤트 연결
        let draggedStockId = null;
        container.querySelectorAll('.stock-card-item').forEach((card) => {
            const id = card.dataset.stockId;
            card.addEventListener('dragstart', (e) => {
                draggedStockId = id;
                card.classList.add('stock-card-dragging');
                if (e.dataTransfer) {
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', id);
                }
            });
            card.addEventListener('dragover', (e) => {
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                if (draggedStockId && draggedStockId !== id) {
                    card.classList.add('stock-card-dragover');
                }
            });
            card.addEventListener('dragleave', () => {
                card.classList.remove('stock-card-dragover');
            });
            card.addEventListener('drop', (e) => {
                e.preventDefault();
                card.classList.remove('stock-card-dragover');
                const fromId = draggedStockId || (e.dataTransfer ? e.dataTransfer.getData('text/plain') : '');
                if (fromId && id && fromId !== id) {
                    window.reorderStockByDrag(fromId, id);
                }
            });
            card.addEventListener('dragend', () => {
                draggedStockId = null;
                container.querySelectorAll('.stock-card-item').forEach(el => {
                    el.classList.remove('stock-card-dragging', 'stock-card-dragover');
                });
            });
        });
    }

    /** 빠른 선택 바(손실복구·목표수익 공통) 시장 필터 전환 */
    window.setQuickStockFilter = function (market) {
        if (!['ALL', 'KRW', 'USD'].includes(market)) return;
        state.quickStockFilter = market;
        renderQuickStockBars();
    };

    /** 메인·목표수익 탭 상단 빠른 선택 칩 바 및 배지 동기화 (국내주식/미국주식 분리 지원) */
    function renderQuickStockBars() {
        const hBadge = document.getElementById('headerStockCountBadge');
        const mBadge = document.getElementById('stocksModalCountBadge');
        if (hBadge) hBadge.textContent = String(state.stocks.length);
        if (mBadge) mBadge.textContent = `${state.stocks.length}개`;

        const simChips = document.getElementById('simStockQuickChips');
        const profitChips = document.getElementById('profitStockQuickChips');

        const orderedStocks = sortStocksList(state.stocks, state.stockSortMode, getActiveFxRate());
        const krwStocks = orderedStocks.filter(s => (s.currency || 'KRW') === 'KRW');
        const usdStocks = orderedStocks.filter(s => (s.currency || 'KRW') === 'USD');
        const filter = ['ALL', 'KRW', 'USD'].includes(state.quickStockFilter) ? state.quickStockFilter : 'ALL';

        // 시장 탭 카운트 배지 및 활성 스타일 동기화
        document.querySelectorAll('.quick-count-all').forEach(el => { el.textContent = String(orderedStocks.length); });
        document.querySelectorAll('.quick-count-krw').forEach(el => { el.textContent = String(krwStocks.length); });
        document.querySelectorAll('.quick-count-usd').forEach(el => { el.textContent = String(usdStocks.length); });
        document.querySelectorAll('.quick-market-tab').forEach(btn => {
            const isActive = btn.dataset.quickMarket === filter;
            const isSim = btn.dataset.quickBar === 'sim';
            if (isSim) {
                btn.className = isActive
                    ? 'quick-market-tab px-2 py-0.5 rounded-md text-[11px] font-bold bg-amber-600 text-white transition-colors whitespace-nowrap'
                    : 'quick-market-tab px-2 py-0.5 rounded-md text-[11px] font-semibold bg-white/90 border border-amber-200 text-amber-900 hover:bg-amber-100 transition-colors whitespace-nowrap';
            } else {
                btn.className = isActive
                    ? 'quick-market-tab px-2 py-0.5 rounded-md text-[11px] font-bold bg-emerald-600 text-white transition-colors whitespace-nowrap'
                    : 'quick-market-tab px-2 py-0.5 rounded-md text-[11px] font-semibold bg-white/90 border border-emerald-200 text-emerald-900 hover:bg-emerald-100 transition-colors whitespace-nowrap';
            }
        });

        if (state.stocks.length === 0) {
            const emptyHtml = '<span class="text-[11px] text-slate-500">아직 저장된 종목이 없습니다. 평단가와 보유 주식 수를 입력하고 <strong>+ 종목 추가</strong>를 눌러 두면 다음부터 클릭 한 번으로 불러옵니다.</span>';
            if (simChips) simChips.innerHTML = emptyHtml;
            if (profitChips) profitChips.innerHTML = emptyHtml;
            return;
        }

        const renderQuickChipRow = (list, mode) => {
            const chipsHtml = list.map(s => {
                if (mode === 'sim') {
                    const costText = formatMoney(s.buyPrice * s.shares, s.currency);
                    return `<button type="button" onclick="window.loadStockToSimulator('${escapeHTML(s.id)}')"
                        class="shrink-0 whitespace-nowrap px-2.5 py-1 rounded-lg bg-white hover:bg-amber-100 border border-amber-200 text-[11px] font-bold text-slate-800 shadow-2xs transition-colors">
                        ${escapeHTML(s.name)} <span class="text-amber-700 font-semibold">(${escapeHTML(costText)})</span>
                    </button>`;
                }
                const tgtText = s.targetPrice > 0 ? ` → ${formatUnitPrice(s.targetPrice, s.currency)}` : '';
                return `<button type="button" onclick="window.loadStockToProfit('${escapeHTML(s.id)}')"
                    class="shrink-0 whitespace-nowrap px-2.5 py-1 rounded-lg bg-white hover:bg-emerald-100 border border-emerald-200 text-[11px] font-bold text-slate-800 shadow-2xs transition-colors">
                    ${escapeHTML(s.name)} <span class="text-emerald-700 font-semibold">(${escapeHTML(formatUnitPrice(s.buyPrice, s.currency))}${escapeHTML(tgtText)})</span>
                </button>`;
            }).join('');
            return `<div class="flex flex-nowrap overflow-x-auto no-scrollbar sm:flex-wrap gap-1.5 pb-0.5 sm:pb-0">${chipsHtml}</div>`;
        };

        const buildQuickMarketHtml = (mode) => {
            const isSim = mode === 'sim';
            const dividerClass = isSim ? 'border-amber-200/70' : 'border-emerald-200/70';
            const krwLabelClass = isSim ? 'text-amber-900' : 'text-emerald-900';
            const krwBadgeClass = isSim ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-800';
            const usdLabelClass = 'text-sky-900';
            const usdBadgeClass = 'bg-sky-100 text-sky-800';

            if (filter === 'KRW') {
                return krwStocks.length > 0
                    ? renderQuickChipRow(krwStocks, mode)
                    : '<div class="text-[11px] text-slate-500 py-0.5">저장된 국내주식이 없습니다. <strong>+ 종목 추가</strong>로 등록해 보세요.</div>';
            }
            if (filter === 'USD') {
                return usdStocks.length > 0
                    ? renderQuickChipRow(usdStocks, mode)
                    : '<div class="text-[11px] text-slate-500 py-0.5">저장된 미국주식이 없습니다. <strong>+ 종목 추가</strong>로 등록해 보세요.</div>';
            }

            const sections = [];
            if (krwStocks.length > 0) {
                sections.push(`
                    <div class="space-y-1">
                        <div class="flex items-center gap-1.5">
                            <span class="text-[10px] font-extrabold ${krwLabelClass}">국내주식</span>
                            <span class="px-1.5 py-0.2 rounded ${krwBadgeClass} text-[10px] font-bold">KRW · ${krwStocks.length}</span>
                        </div>
                        ${renderQuickChipRow(krwStocks, mode)}
                    </div>
                `);
            }
            if (usdStocks.length > 0) {
                sections.push(`
                    <div class="space-y-1 ${krwStocks.length > 0 ? `pt-1.5 border-t ${dividerClass}` : ''}">
                        <div class="flex items-center gap-1.5">
                            <span class="text-[10px] font-extrabold ${usdLabelClass}">미국주식</span>
                            <span class="px-1.5 py-0.2 rounded ${usdBadgeClass} text-[10px] font-bold">USD · ${usdStocks.length}</span>
                        </div>
                        ${renderQuickChipRow(usdStocks, mode)}
                    </div>
                `);
            }
            return sections.join('');
        };

        if (simChips) simChips.innerHTML = buildQuickMarketHtml('sim');
        if (profitChips) profitChips.innerHTML = buildQuickMarketHtml('profit');
    }

    /** 보유 종목 금고 UI 전체(요약 + 리스트 + 빠른 바 + 배지)를 한 번에 갱신합니다. */
    function renderStocksUI() {
        renderPortfolioSummary();
        renderStocksList();
        renderQuickStockBars();
    }

    /** 단일 또는 복수 보유 종목을 손실복구 STEP 1에 반영합니다 (KRW+USD 혼합 선택 시 오늘 환율로 원화 통합 합산). */
    function applyStocksToSimulator(selectedList) {
        if (!selectedList || selectedList.length === 0) return;
        const hasKrw = selectedList.some(s => (s.currency || 'KRW') === 'KRW');
        const hasUsd = selectedList.some(s => (s.currency || 'KRW') === 'USD');
        const targetCurr = (hasKrw && hasUsd) ? 'KRW' : (selectedList[0].currency || 'KRW');
        const fx = getActiveFxRate();

        const normalizedList = selectedList.map(s => {
            const itemCurr = s.currency || 'KRW';
            if (targetCurr === 'KRW' && itemCurr === 'USD') {
                const itemBuyFx = Number(s.buyFxRate) > 0 ? Number(s.buyFxRate) : fx;
                return {
                    ...s,
                    currency: 'KRW',
                    name: `${s.name} [USD→KRW 환산]`,
                    buyPrice: Math.round(Number(s.buyPrice) * itemBuyFx),
                    curPrice: Number(s.curPrice) > 0 ? Math.round(Number(s.curPrice) * fx) : 0
                };
            }
            return { ...s, currency: itemCurr };
        });

        let nextBuyFx = 0;
        if (targetCurr === 'USD') {
            const hasAnyBuyFx = selectedList.some(s => Number(s.buyFxRate) > 0);
            if (hasAnyBuyFx) {
                const sumUsdCost = selectedList.reduce((sum, s) => sum + Math.max(0, (Number(s.buyPrice) || 0) * (Number(s.shares) || 0)), 0);
                const sumKrwCost = selectedList.reduce((sum, s) => {
                    const usdC = Math.max(0, (Number(s.buyPrice) || 0) * (Number(s.shares) || 0));
                    const bFx = Number(s.buyFxRate) > 0 ? Number(s.buyFxRate) : fx;
                    return sum + (usdC * bFx);
                }, 0);
                nextBuyFx = sumUsdCost > 0 ? roundFxRate(sumKrwCost / sumUsdCost) : 0;
            }
        }

        if (state.currency !== targetCurr) {
            window.setCurrency(targetCurr);
        }
        // 선택된 종목(단일 또는 다중)에 맞춰 매도 수수료·거래세율 자동 설정 (ON/OFF 토글은 사용자 설정 유지)
        if (selectedList.length === 1) {
            applyAutoFeePresetForContext('simulator', targetCurr, selectedList[0].name);
        } else {
            const allEtf = targetCurr === 'KRW' && selectedList.every(s => detectStockFeePreset(s.currency || 'KRW', s.name).kind === 'kr_etf');
            applyAutoFeePresetForContext('simulator', targetCurr, allEtf ? selectedList[0].name : '');
        }

        state.simBuyFxRate = nextBuyFx;
        const simBuyFxEl = document.getElementById('simBuyFxInput');
        if (simBuyFxEl) {
            simBuyFxEl.value = formatFxRateInput(nextBuyFx);
        }

        const payload = buildMultiStockLoadPayload(normalizedList, targetCurr);
        if (payload.holdings.length === 0) return;

        state.holdings = payload.holdings;
        state.nextHoldingId = payload.holdings.length + 1;
        state.lossPct = payload.hasAnyCurPrice ? Number(payload.lossPct.toFixed(2)) : 0;
        state.activeLoadedStockId = selectedList.length === 1 ? selectedList[0].id : null;

        renderHoldingsList();
        window.setCapitalMode('shares');
        updateSharesSummaryOnly();
        recalcCapitalFromHoldings('stockLoad');
        window.closeStocksModal();
        window.switchMainTab('simulator');
    }

    window.loadStockToSimulator = function (stockId) {
        const item = state.stocks.find(s => s.id === stockId);
        if (!item) return;
        applyStocksToSimulator([item]);
    };

    window.loadSelectedStocksToSimulator = function () {
        const list = state.stocks.filter(s => state.selectedStockIds.includes(s.id));
        if (list.length === 0) {
            alert('합산해 불러올 종목을 하나 이상 체크해 주세요.');
            return;
        }
        applyStocksToSimulator(list);
    };

    /** 선택한 종목을 목표 주가 수익 시뮬레이터에 즉시 반영합니다. */
    window.loadStockToProfit = function (stockId) {
        const item = state.stocks.find(s => s.id === stockId);
        if (!item) return;
        const curr = item.currency || 'KRW';
        if (state.currency !== curr) {
            window.setCurrency(curr);
        }
        state.activeLoadedStockId = item.id;
        const fmtP = (v) => {
            if (!(v > 0)) return '';
            return curr === 'USD'
                ? Number(v.toFixed(2)).toLocaleString('en-US', { maximumFractionDigits: 2 })
                : Math.round(v).toLocaleString('ko-KR');
        };
        document.getElementById('profitBuyPrice').value = fmtP(item.buyPrice);
        document.getElementById('profitShares').value = formatCountOrEmpty(item.shares, 4);
        document.getElementById('profitCurPrice').value = fmtP(item.curPrice);
        document.getElementById('profitTargetPrice').value = fmtP(item.targetPrice);

        const bFx = (curr === 'USD' && Number(item.buyFxRate) > 0) ? roundFxRate(item.buyFxRate) : 0;
        state.profitBuyFxRate = bFx;
        const profitBuyFxEl = document.getElementById('profitBuyFxInput');
        if (profitBuyFxEl) {
            profitBuyFxEl.value = formatFxRateInput(bFx);
        }

        applyAutoFeePresetForContext('profit', curr, item.name);
        updateProfitSimulator('stockLoad');
        window.closeStocksModal();
        window.switchMainTab('profit');
    };

    /** 선택한 종목을 전략 실험실(평단가 또는 물타기)에 즉시 반영합니다. */
    window.loadStockToLab = function (stockId, subTab = 'dca') {
        const item = state.stocks.find(s => s.id === stockId);
        if (!item) return;
        const curr = item.currency || 'KRW';
        if (state.currency !== curr) {
            window.setCurrency(curr);
        }
        state.activeLoadedStockId = item.id;
        const fmtP = (v) => {
            if (!(v > 0)) return '';
            return curr === 'USD'
                ? Number(v.toFixed(2)).toLocaleString('en-US', { maximumFractionDigits: 2 })
                : Math.round(v).toLocaleString('ko-KR');
        };

        if (subTab === 'avg') {
            state.labBuyFxRate = (curr === 'USD' && Number(item.buyFxRate) > 0) ? roundFxRate(item.buyFxRate) : 0;
            document.getElementById('avgBuyPrice').value = fmtP(item.buyPrice);
            document.getElementById('avgShares').value = formatCountOrEmpty(item.shares, 4);
            document.getElementById('avgCurPrice').value = fmtP(item.curPrice);
            updateAvgCalculator();
        } else {
            state.labBuyFxRate = (curr === 'USD' && Number(item.buyFxRate) > 0) ? roundFxRate(item.buyFxRate) : 0;
            document.getElementById('dcaOldPrice').value = fmtP(item.buyPrice);
            document.getElementById('dcaOldShares').value = formatCountOrEmpty(item.shares, 4);
            document.getElementById('dcaCurPrice').value = fmtP(item.curPrice);
            updateDcaCalculator();
        }

        window.closeStocksModal();
        window.switchMainTab('lab');
        window.switchLabSubTab(subTab);
    };

    /** 현재 손실복구 또는 목표 주가 화면의 입력값을 보유 종목 금고에 저장할 수 있게 폼으로 엽니다. */
    window.saveCurrentToStock = function (source = 'simulator') {
        window.resetStockForm();
        const targetMarketCurr = (state.quickStockFilter === 'KRW' || state.quickStockFilter === 'USD')
            ? state.quickStockFilter
            : state.currency;
        window.setStockFormCurrency(targetMarketCurr);
        const canCopyCurrentValues = targetMarketCurr === state.currency;
        const fmtP = (v) => {
            if (!(v > 0)) return '';
            return targetMarketCurr === 'USD'
                ? Number(v.toFixed(2)).toLocaleString('en-US', { maximumFractionDigits: 2 })
                : Math.round(v).toLocaleString('ko-KR');
        };

        if (source === 'profit') {
            if (canCopyCurrentValues) {
                const buyP = Math.max(0, parseCleanNumber(document.getElementById('profitBuyPrice')?.value, 0));
                const sh = Math.max(0, parseCleanNumber(document.getElementById('profitShares')?.value, 0));
                const curP = Math.max(0, parseCleanNumber(document.getElementById('profitCurPrice')?.value, 0));
                const tgtP = Math.max(0, parseCleanNumber(document.getElementById('profitTargetPrice')?.value, 0));
                document.getElementById('stockBuyPriceInput').value = fmtP(buyP);
                document.getElementById('stockSharesInput').value = formatCountOrEmpty(sh, 4);
                document.getElementById('stockCurPriceInput').value = fmtP(curP);
                document.getElementById('stockTargetPriceInput').value = fmtP(tgtP);
                const buyFxEl = document.getElementById('stockBuyFxInput');
                if (buyFxEl && targetMarketCurr === 'USD' && state.profitBuyFxRate > 0) {
                    buyFxEl.value = formatFxRateInput(state.profitBuyFxRate);
                }
            }
            updateStockBuyFxHint();
            window.openStocksModal('profit', { preserveFormCurrency: true });
            document.getElementById('stockNameInput')?.focus();
            return;
        }

        if (canCopyCurrentValues) {
            const validRows = state.holdings.filter(h => h.unitPrice > 0 && h.shares > 0);
            if (validRows.length > 1) {
                if (confirm(`현재 STEP 1에 입력된 ${validRows.length}개 종목을 내 보유 종목 금고에 한 번에 저장할까요?`)) {
                    const nowLabel = new Date().toLocaleDateString('ko-KR');
                    validRows.forEach((h, idx) => {
                        const explicitCur = Number(h.curPrice) || 0;
                        const estCur = explicitCur > 0
                            ? (state.currency === 'USD' ? Number(explicitCur.toFixed(2)) : Math.round(explicitCur))
                            : (state.lossPct > 0
                                ? (state.currency === 'USD'
                                    ? Number((h.unitPrice * (1 - state.lossPct / 100)).toFixed(2))
                                    : Math.round(h.unitPrice * (1 - state.lossPct / 100)))
                                : 0);
                        const batchTs = Date.now();
                        state.stocks.unshift({
                            id: `stk_${batchTs}_${idx}_${Math.random().toString(36).slice(2, 5)}`,
                            name: (h.name || '').trim() || `보유종목 ${idx + 1}`,
                            currency: state.currency,
                            buyPrice: h.unitPrice,
                            shares: h.shares,
                            curPrice: estCur,
                            targetPrice: 0,
                            buyFxRate: state.currency === 'USD' && state.simBuyFxRate > 0 ? roundFxRate(state.simBuyFxRate) : 0,
                            memo: '',
                            updatedAt: nowLabel,
                            updatedTs: batchTs
                        });
                    });
                    persistVault(true);
                    renderStocksUI();
                    window.openStocksModal('simulator', { preserveFormCurrency: true });
                    return;
                }
            }

            if (validRows.length >= 1) {
                const first = validRows[0];
                document.getElementById('stockNameInput').value = first.name || '';
                document.getElementById('stockBuyPriceInput').value = fmtP(first.unitPrice);
                document.getElementById('stockSharesInput').value = formatCountOrEmpty(first.shares, 4);
                const explicitCur = Number(first.curPrice) || 0;
                if (explicitCur > 0) {
                    document.getElementById('stockCurPriceInput').value = fmtP(explicitCur);
                } else if (state.lossPct > 0) {
                    const estCur = first.unitPrice * (1 - state.lossPct / 100);
                    document.getElementById('stockCurPriceInput').value = fmtP(estCur);
                }
                const buyFxEl = document.getElementById('stockBuyFxInput');
                if (buyFxEl && targetMarketCurr === 'USD' && state.simBuyFxRate > 0) {
                    buyFxEl.value = formatFxRateInput(state.simBuyFxRate);
                }
            }
        }
        updateStockBuyFxHint();
        window.openStocksModal('simulator', { preserveFormCurrency: true });
        document.getElementById('stockNameInput')?.focus();
    };

    /** 물타기 시뮬레이터에서 계산된 새 평단가·합산 수량을 보유 종목에 반영합니다. */
    window.applyDcaResultToStock = function () {
        const oldPrice = Math.max(0, parseCleanNumber(document.getElementById('dcaOldPrice')?.value, 0));
        const oldShares = Math.max(0, parseCleanNumber(document.getElementById('dcaOldShares')?.value, 0));
        const curPrice = Math.max(0, parseCleanNumber(document.getElementById('dcaCurPrice')?.value, 0));
        const rawAddAmount = Math.max(0, parseCleanNumber(document.getElementById('dcaAddAmount')?.value, 0));
        const rawAddShares = Math.max(0, parseCleanNumber(document.getElementById('dcaAddShares')?.value, 0));

        if (oldPrice <= 0 || oldShares <= 0 || curPrice <= 0) {
            alert('기존 평단가, 기존 수량, 현재 주가를 먼저 입력해 주세요.');
            return;
        }
        const addAmount = state.dcaMode === 'amount' ? rawAddAmount : rawAddShares * curPrice;
        const addShares = state.dcaMode === 'amount' ? rawAddAmount / curPrice : rawAddShares;
        if (addShares <= 0) {
            alert('추가 매수 금액 또는 수량을 입력해 주세요.');
            return;
        }
        const totalShares = Number((oldShares + addShares).toFixed(4));
        const rawNewAvg = (oldPrice * oldShares + addAmount) / totalShares;
        const newAvg = state.currency === 'USD' ? Number(rawNewAvg.toFixed(2)) : Math.round(rawNewAvg);

        const activeStock = state.stocks.find(s => s.id === state.activeLoadedStockId);
        if (activeStock && confirm(`'${activeStock.name}' 종목의 평단가·수량을 물타기 결과로 즉시 업데이트할까요?`)) {
            const nowTs = Date.now();
            activeStock.buyPrice = newAvg;
            activeStock.shares = totalShares;
            activeStock.curPrice = curPrice;
            activeStock.updatedAt = new Date(nowTs).toLocaleDateString('ko-KR');
            activeStock.updatedTs = nowTs;
            persistVault(true);
            renderStocksUI();
            alert(`'${activeStock.name}' 정보가 업데이트되었습니다.`);
            return;
        }

        window.resetStockForm();
        window.setStockFormCurrency(state.currency);
        const fmtP = (v) => state.currency === 'USD'
            ? Number(v.toFixed(2)).toLocaleString('en-US', { maximumFractionDigits: 2 })
            : Math.round(v).toLocaleString('ko-KR');
        document.getElementById('stockBuyPriceInput').value = fmtP(newAvg);
        document.getElementById('stockSharesInput').value = formatCountOrEmpty(totalShares, 4);
        document.getElementById('stockCurPriceInput').value = fmtP(curPrice);
        window.openStocksModal('dca');
        document.getElementById('stockNameInput')?.focus();
    };

    /** 물타기(추가 매수) 결과의 새 평단가와 총 보유 주식 수를 목표 주가 수익 탭으로 전달합니다. */
    window.copyDcaAfterToProfit = function () {
        const oldPrice = Math.max(0, parseCleanNumber(document.getElementById('dcaOldPrice').value, 0));
        const oldShares = Math.max(0, parseCleanNumber(document.getElementById('dcaOldShares').value, 0));
        const curPrice = Math.max(0, parseCleanNumber(document.getElementById('dcaCurPrice').value, 0));
        const rawAddAmount = Math.max(0, parseCleanNumber(document.getElementById('dcaAddAmount').value, 0));
        const rawAddShares = Math.max(0, parseCleanNumber(document.getElementById('dcaAddShares').value, 0));

        if (oldPrice > 0 && oldShares > 0 && curPrice > 0) {
            const addAmount = state.dcaMode === 'amount' ? rawAddAmount : rawAddShares * curPrice;
            const addShares = state.dcaMode === 'amount' ? rawAddAmount / curPrice : rawAddShares;
            const totalShares = oldShares + addShares;
            const newAvg = totalShares > 0 ? (oldPrice * oldShares + addAmount) / totalShares : oldPrice;

            const formattedAvg = state.currency === 'USD' ? Number(newAvg.toFixed(2)) : Math.round(newAvg);
            document.getElementById('profitBuyPrice').value = formatInputAmountOrEmpty(formattedAvg);
            document.getElementById('profitShares').value = formatCountOrEmpty(totalShares, 2);
            document.getElementById('profitCurPrice').value = formatInputAmountOrEmpty(curPrice);
            document.getElementById('profitTargetPrice').value = '';
            if (state.currency === 'USD' && state.labBuyFxRate > 0) {
                const todayFx = roundFxRate(getActiveFxRate());
                const beforeUsdCost = oldPrice * oldShares;
                const afterUsdCost = beforeUsdCost + addAmount;
                const weightedFx = afterUsdCost > 0
                    ? roundFxRate((beforeUsdCost * state.labBuyFxRate + addAmount * todayFx) / afterUsdCost)
                    : roundFxRate(state.labBuyFxRate);
                state.profitBuyFxRate = weightedFx;
                const profitBuyFxEl = document.getElementById('profitBuyFxInput');
                if (profitBuyFxEl) profitBuyFxEl.value = formatFxRateInput(weightedFx);
            }
            updateProfitSimulator('copyFromDca');
        }
        window.switchMainTab('profit');
    };

    /** 전략 실험실 각 탭의 입력란을 깨끗하게 비웁니다. */
    window.resetLabTab = function (tabName) {
        const fieldMap = {
            avg: ['avgBuyPrice', 'avgShares', 'avgCurPrice', 'avgTargetProfit'],
            dca: ['dcaOldPrice', 'dcaOldShares', 'dcaCurPrice', 'dcaAddAmount', 'dcaAddShares'],
            roadmap: ['roadInitial', 'roadCurrent', 'roadRate', 'roadMonthlyAdd'],
            compare: ['cmpInitial', 'cmpLossPct', 'cmpHoldRate', 'cmpSwitchRate', 'cmpSwitchFee']
        };
        (fieldMap[tabName] || []).forEach(id => {
            const el = document.getElementById(id);
            if (el) el.value = '';
        });
        if (tabName === 'avg' || tabName === 'dca') {
            state.labBuyFxRate = 0;
        }
        if (tabName === 'avg') updateAvgCalculator();
        if (tabName === 'dca') updateDcaCalculator();
        if (tabName === 'roadmap') updateRoadmapCalculator();
        if (tabName === 'compare') updateCompareCalculator();
    };

    window.setDcaMode = function (mode) {
        state.dcaMode = mode;
        const btnA = document.getElementById('dcaModeAmountBtn');
        const btnS = document.getElementById('dcaModeSharesBtn');
        const wrapA = document.getElementById('dcaAmountWrap');
        const wrapS = document.getElementById('dcaSharesWrap');

        if (mode === 'amount') {
            btnA.className = 'px-2.5 py-1 rounded-md text-xs font-bold bg-white text-slate-900 shadow-sm whitespace-nowrap shrink-0';
            btnS.className = 'px-2.5 py-1 rounded-md text-xs font-semibold text-slate-600 whitespace-nowrap shrink-0';
            wrapA.classList.remove('hidden');
            wrapS.classList.add('hidden');
        } else {
            btnS.className = 'px-2.5 py-1 rounded-md text-xs font-bold bg-white text-slate-900 shadow-sm whitespace-nowrap shrink-0';
            btnA.className = 'px-2.5 py-1 rounded-md text-xs font-semibold text-slate-600 whitespace-nowrap shrink-0';
            wrapS.classList.remove('hidden');
            wrapA.classList.add('hidden');
        }
        updateDcaCalculator();
    };

    window.setRoadmapPeriod = function (period) {
        state.roadmapPeriod = period;
        const btnY = document.getElementById('roadPeriodYear');
        const btnM = document.getElementById('roadPeriodMonth');
        if (period === 'year') {
            btnY.className = 'px-2.5 py-1 rounded-md text-xs font-bold bg-white text-slate-900 shadow-sm whitespace-nowrap shrink-0';
            btnM.className = 'px-2.5 py-1 rounded-md text-xs font-semibold text-slate-600 whitespace-nowrap shrink-0';
        } else {
            btnM.className = 'px-2.5 py-1 rounded-md text-xs font-bold bg-white text-slate-900 shadow-sm whitespace-nowrap shrink-0';
            btnY.className = 'px-2.5 py-1 rounded-md text-xs font-semibold text-slate-600 whitespace-nowrap shrink-0';
        }
        updateRoadmapCalculator();
    };

    // 모달 & 시나리오 관리 전역 함수
    window.openQuickSaveModal = function () {
        const res = calculateCoreRecovery(state.capital, state.lossPct, state.feeEnabled, state.feePct);
        document.getElementById('modalSummaryText').textContent =
            `원금 ${formatMoney(res.capital)} · 손실 -${res.lossPct.toFixed(1)}% · 복구 필요 상승률 +${res.requiredGainPct.toFixed(2)}%`;
        document.getElementById('modalScenarioName').value = '';
        document.getElementById('modalScenarioNote').value = '';
        document.getElementById('quickSaveModal').classList.remove('hidden');
        if (window.__notifyModalOpened) window.__notifyModalOpened('quickSave');
        document.getElementById('modalScenarioName').focus();
    };

    window.closeQuickSaveModal = function () {
        document.getElementById('quickSaveModal').classList.add('hidden');
        if (window.__notifyModalClosed) window.__notifyModalClosed();
    };

    window.confirmQuickSave = function () {
        const name = document.getElementById('modalScenarioName').value;
        const note = document.getElementById('modalScenarioNote').value;
        state.scenarios.unshift(createScenarioSnapshot(name, note));
        persistScenarios();
        renderScenarioTable();
        window.closeQuickSaveModal();
        window.switchMainTab('lab');
        window.switchLabSubTab('scenarios');
    };

    window.saveCurrentScenarioFromBoard = function () {
        const nameEl = document.getElementById('scenarioNameInput');
        const noteEl = document.getElementById('scenarioNoteInput');
        state.scenarios.unshift(createScenarioSnapshot(nameEl.value, noteEl.value));
        nameEl.value = '';
        noteEl.value = '';
        persistScenarios();
        renderScenarioTable();
    };

    window.loadScenarioItem = function (id) {
        const found = state.scenarios.find(item => item.id === id);
        if (!found) return;
        if (found.currency && found.currency !== state.currency) {
            window.setCurrency(found.currency);
        }
        state.capital = found.capital;
        state.lossPct = found.lossPct;
        state.feeEnabled = Boolean(found.feeEnabled);
        state.feePct = Number(found.feePct ?? 0.20);

        document.getElementById('toggleFee').checked = state.feeEnabled;
        document.getElementById('inputFeePct').value = state.feePct;
        document.getElementById('feeOptionsBox').classList.toggle('hidden', !state.feeEnabled);

        window.switchMainTab('simulator');
    };

    window.deleteScenarioItem = function (id) {
        if (!state.deletedScenarioIds || typeof state.deletedScenarioIds !== 'object') state.deletedScenarioIds = {};
        state.deletedScenarioIds[String(id)] = Date.now();
        state.scenarios = state.scenarios.filter(item => item.id !== id);
        persistScenarios();
        renderScenarioTable();
    };

    window.openSecurityModal = function () {
        const engineEl = document.getElementById('activeCryptoEngineText');
        if (engineEl) {
            engineEl.textContent = getActiveCryptoEngineName();
        }
        document.getElementById('securityModal').classList.remove('hidden');
        if (window.__notifyModalOpened) window.__notifyModalOpened('security');
    };

    window.closeSecurityModal = function () {
        document.getElementById('securityModal').classList.add('hidden');
        if (window.__notifyModalClosed) window.__notifyModalClosed();
    };

    window.openInstallModal = function () {
        document.getElementById('installModal').classList.remove('hidden');
        if (window.__notifyModalOpened) window.__notifyModalOpened('install');
    };

    window.closeInstallModal = function () {
        document.getElementById('installModal').classList.add('hidden');
        if (window.__notifyModalClosed) window.__notifyModalClosed();
    };

    window.clearAllScenarios = async function () {
        if (state.scenarios.length === 0) return;
        if (!confirm('저장된 시나리오 목록을 비울까요? (내 보유 종목 금고는 유지됩니다)')) return;
        const delTs = Date.now();
        if (!state.deletedScenarioIds || typeof state.deletedScenarioIds !== 'object') state.deletedScenarioIds = {};
        state.scenarios.forEach((item) => {
            if (item && item.id) state.deletedScenarioIds[String(item.id)] = delTs;
        });
        state.scenarios = [];
        await persistVault(true);
        renderScenarioTable();
    };

    /** 금액 숨김(프라이버시) 모드 버튼 · 클래스 상태를 동기화합니다. */
    function syncPrivacyUI() {
        const masked = Boolean(state.privacyMode);
        document.body.classList.toggle('privacy-masked', masked);

        const btn = document.getElementById('btnPrivacyToggle');
        const label = document.getElementById('labelPrivacyToggle');
        const eye = document.getElementById('iconPrivacyEye');
        const modalBtn = document.getElementById('btnModalPrivacyToggle');
        const modalLabel = document.getElementById('labelModalPrivacyToggle');

        if (btn) {
            btn.setAttribute('aria-pressed', masked ? 'true' : 'false');
            btn.className = masked
                ? 'inline-flex shrink-0 whitespace-nowrap h-8 leading-none items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-900 text-white text-xs font-bold transition-colors'
                : 'inline-flex shrink-0 whitespace-nowrap h-8 leading-none items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-200 text-slate-700 text-xs font-bold transition-colors';
        }
        if (label) label.textContent = masked ? '숨김중' : '금액숨김';
        if (eye) {
            eye.innerHTML = masked
                ? '<path d="M2 12C4.5 7.5 8 5.5 12 5.5C16 5.5 19.5 7.5 22 12C19.5 16.5 16 18.5 12 18.5C8 18.5 4.5 16.5 2 12Z" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M4 4L20 20" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>'
                : '<path d="M2 12C4.5 7.5 8 5.5 12 5.5C16 5.5 19.5 7.5 22 12C19.5 16.5 16 18.5 12 18.5C8 18.5 4.5 16.5 2 12Z" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.7" stroke="currentColor" stroke-width="1.8"/>';
        }
        if (modalBtn) {
            modalBtn.className = masked
                ? 'inline-flex shrink-0 whitespace-nowrap items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-900 text-white border border-slate-900 text-xs font-bold transition-colors'
                : 'inline-flex shrink-0 whitespace-nowrap items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-xs font-bold text-slate-700 transition-colors';
        }
        if (modalLabel) modalLabel.textContent = masked ? '숨김중' : '금액숨김';
    }

    /** 금액 숨김(프라이버시) 모드를 켜거나 끕니다 (단축키 Alt+H). */
    window.togglePrivacyMode = function (forceState) {
        state.privacyMode = typeof forceState === 'boolean' ? forceState : !state.privacyMode;
        syncPrivacyUI();

        updateSharesSummaryOnly();
        renderHoldingsList();
        updateSimulatorUI('privacy');
        updateProfitSimulator('privacy');
        updateAvgCalculator();
        updateDcaCalculator();
        updateRoadmapCalculator();
        updateCompareCalculator();
        renderScenarioTable();
        if (typeof renderStocksUI === 'function') renderStocksUI();
        if (state.vaultLoaded) persistVault(true);
    };

    // =========================================================================
    // 8. 이벤트 리스너 바인딩 & 초기화
    // =========================================================================

    /** 스마트폰·태블릿 등 터치 우선 기기인지 판별합니다. */
    function isTouchPrimaryDevice() {
        try {
            if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return true;
        } catch (_e) { /* ignore */ }
        return (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0);
    }

    /** 단일 입력란 클릭·포커스 시 기존 값을 자동 전체 선택해 백스페이스 없이 바로 덮어쓸 수 있게 합니다 (터치 기기에서는 네이티브 커서·키패드 보호를 위해 생략). */
    function bindAutoSelectToInput(inputEl) {
        if (!inputEl || inputEl.dataset.autoSelectBound === '1') return;
        if (isTouchPrimaryDevice()) return;
        inputEl.dataset.autoSelectBound = '1';
        let justFocused = false;
        inputEl.addEventListener('focus', () => {
            justFocused = true;
            if (typeof inputEl.select === 'function') {
                inputEl.select();
            }
        });
        inputEl.addEventListener('mouseup', (e) => {
            if (justFocused) {
                e.preventDefault();
                justFocused = false;
            }
        });
        inputEl.addEventListener('blur', () => {
            justFocused = false;
        });
    }

    /** 모든 숫자/금액 입력란 클릭·포커스 시 기존 값을 자동 전체 선택해 백스페이스 없이 바로 덮어쓸 수 있게 합니다. */
    function enableAutoSelectOnFocus() {
        document.querySelectorAll('input[type="text"], input[type="number"]').forEach((inputEl) => {
            bindAutoSelectToInput(inputEl);
        });
    }

    /** 단일 input[data-readable] 요소의 실시간 한글 단위 자동 읽기 힌트를 생성·갱신합니다. */
    function updateReadableHintForInput(inputEl) {
        if (!inputEl || !inputEl.dataset || !inputEl.dataset.readable) return;
        const kind = inputEl.dataset.readable;
        const targetId = inputEl.dataset.readableTarget;
        let hintEl = targetId ? document.getElementById(targetId) : null;

        if (!hintEl) {
            const anchor = inputEl.closest('.relative') || inputEl;
            const nextEl = anchor.nextElementSibling;
            if (nextEl && nextEl.classList && nextEl.classList.contains('auto-readable-hint')) {
                hintEl = nextEl;
            } else {
                hintEl = document.createElement('div');
                hintEl.className = 'auto-readable-hint hidden text-[11px] font-semibold text-indigo-600/90 mt-1 px-0.5 text-right leading-4';
                anchor.insertAdjacentElement('afterend', hintEl);
            }
        }

        const rawStr = String(inputEl.value ?? '').trim();
        if (!rawStr) {
            hintEl.textContent = '';
            hintEl.classList.add('hidden');
            return;
        }

        const val = parseCleanNumber(rawStr, 0);
        const customCurrency = inputEl.dataset.readableCurrency || null;
        const text = formatReadableInputValue(val, kind, customCurrency);
        if (text) {
            hintEl.textContent = text;
            hintEl.classList.remove('hidden');
        } else {
            hintEl.textContent = '';
            hintEl.classList.add('hidden');
        }
    }

    /** 단일 입력란에 실시간 한글 읽기 힌트 이벤트를 연결합니다 (중복 바인딩 방지). */
    function bindAutoReadableInput(inputEl) {
        if (!inputEl || !inputEl.dataset || !inputEl.dataset.readable) return;
        if (inputEl.dataset.readableBound !== '1') {
            inputEl.dataset.readableBound = '1';
            const handler = () => updateReadableHintForInput(inputEl);
            inputEl.addEventListener('input', handler);
            inputEl.addEventListener('blur', handler);
            inputEl.addEventListener('change', handler);
        }
        updateReadableHintForInput(inputEl);
    }

    /** HTML에 선언된 모든 input[data-readable] 요소에 자동 읽기 힌트를 초기화합니다. */
    function enableAutoReadableInputs() {
        document.querySelectorAll('input[data-readable]').forEach((inputEl) => {
            bindAutoReadableInput(inputEl);
        });
    }

    /** 현재 DOM에 존재하는 모든 자동 읽기 힌트를 일괄 동기화합니다. */
    function refreshAllReadableHints() {
        document.querySelectorAll('input[data-readable]').forEach((inputEl) => {
            updateReadableHintForInput(inputEl);
        });
    }

    // =========================================================================
    // 7-D. 미국주식(USD) 기준 환율 자동 조회 & 환차익/환차손 시뮬레이션 UI
    // =========================================================================

    function applyFetchedFxRate(rate, dateStr, source, silent) {
        if (!Number.isFinite(rate) || rate < 800 || rate > 3000) return false;
        const todayKst = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
        state.fxRate = roundFxRate(rate);
        state.fxDate = dateStr || todayKst;
        state.fxSource = 'live';
        state.fxProvider = (source === 'npay-hana' || source === 'er-api' || source === 'frankfurter') ? source : (state.fxProvider || '');
        syncFxPanelsUI();
        updateSharesSummaryOnly();
        updateSimulatorUI('fxUpdate');
        updateProfitSimulator('fxUpdate');
        updateAvgCalculator();
        updateDcaCalculator();
        renderStocksUI();
        if (state.vaultLoaded) persistVault(true, { skipCloudSync: true });
        if (!silent) {
            const badgeEl = document.getElementById('simFxDateBadge');
            if (badgeEl) {
                badgeEl.textContent = state.fxProvider === 'npay-hana'
                    ? 'Npay(하나은행) 최신'
                    : `${state.fxDate} 최신`;
            }
        }
        return true;
    }

    /** 네이티브 Swift 또는 웹 fetch 응답으로 수신한 USD/KRW 환율을 적용합니다. */
    window.__onNativeFxLoaded = function (payload) {
        const btnSim = document.getElementById('btnRefreshFxSim');
        const btnProfit = document.getElementById('btnRefreshFxProfit');
        if (btnSim) btnSim.textContent = '오늘 환율';
        if (btnProfit) btnProfit.textContent = '오늘 환율';
        if (payload && payload.ok && payload.rate) {
            applyFetchedFxRate(Number(payload.rate), payload.date, payload.source || 'live', false);
        }
    };

    /** Npay 증권(하나은행) 1순위 + 글로벌/ECB 폴백 공개 환율 API에서 오늘의 USD/KRW 환율을 조회합니다 (오프라인 시 캐시/기본 환율 유지). */
    window.refreshLiveFxRate = async function (silent = false) {
        const btnSim = document.getElementById('btnRefreshFxSim');
        const btnProfit = document.getElementById('btnRefreshFxProfit');
        if (!silent) {
            if (btnSim) btnSim.textContent = '조회 중...';
            if (btnProfit) btnProfit.textContent = '조회 중...';
        }

        const macBridge = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.scenarioStore;
        if (macBridge) {
            macBridge.postMessage({ action: 'fetchFx' });
            return;
        }

        if (window.desktopScenarioStore && typeof window.desktopScenarioStore.fetchFx === 'function') {
            try {
                const res = await window.desktopScenarioStore.fetchFx();
                if (res && res.ok) {
                    applyFetchedFxRate(Number(res.rate), res.date, res.source || 'live', silent);
                }
            } catch (_err) {
                // 오프라인/실패 시 기존 환율 유지
            } finally {
                if (btnSim) btnSim.textContent = '오늘 환율';
                if (btnProfit) btnProfit.textContent = '오늘 환율';
            }
            return;
        }

        // 웹 / PWA 직접 fetch (1순위: Npay 증권 하나은행 Edge 프록시 -> 2순위: er-api -> 3순위: frankfurter)
        const todayStr = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const endpoints = [
            { url: 'https://mzrhakyebffvxvqwuwhf.supabase.co/functions/v1/fx-usdkrw', kind: 'edge-npay' },
            { url: 'https://open.er-api.com/v6/latest/USD', kind: 'er-api' },
            { url: 'https://api.frankfurter.app/latest?from=USD&to=KRW', kind: 'frankfurter' }
        ];
        for (const ep of endpoints) {
            try {
                const resp = await fetch(ep.url, { cache: 'no-store' });
                if (!resp.ok) continue;
                const data = await resp.json();
                let rate = NaN;
                let dateStr = todayStr;
                let source = ep.kind;
                if (ep.kind === 'edge-npay') {
                    if (!data || !data.ok) continue;
                    rate = Number(data.rate);
                    dateStr = data.date ? String(data.date) : todayStr;
                    source = data.source || 'npay-hana';
                } else {
                    rate = Number(data && data.rates && data.rates.KRW);
                    dateStr = ep.kind === 'frankfurter' && data && data.date ? String(data.date) : todayStr;
                }
                if (Number.isFinite(rate) && rate >= 800 && rate <= 3000) {
                    applyFetchedFxRate(rate, dateStr, source, silent);
                    break;
                }
            } catch (_err) {
                // 백업 API 시도
            }
        }
        if (btnSim) btnSim.textContent = '오늘 환율';
        if (btnProfit) btnProfit.textContent = '오늘 환율';
    };

    /** USD 모드 전환 및 기준 환율·접이식 패널 표시 상태를 동기화합니다. */
    function syncFxPanelsUI() {
        const isUsd = state.currency === 'USD';
        const fx = getActiveFxRate();
        const fxFormatted = formatFxRateInput(fx);
        const providerPrefix = state.fxProvider === 'npay-hana' ? 'Npay(하나은행) ' : '';
        const badgeText = state.fxSource === 'live' && state.fxDate
            ? `${providerPrefix}${state.fxDate} 기준`
            : (state.fxSource === 'manual' ? '직접 설정' : `기본 ${fxFormatted}원`);

        const simPanel = document.getElementById('simFxPanel');
        const profitPanel = document.getElementById('profitFxPanel');
        if (simPanel) simPanel.classList.toggle('hidden', !isUsd);
        if (profitPanel) profitPanel.classList.toggle('hidden', !isUsd);

        const simBadge = document.getElementById('simFxDateBadge');
        const profitBadge = document.getElementById('profitFxDateBadge');
        if (simBadge) simBadge.textContent = badgeText;
        if (profitBadge) profitBadge.textContent = `${fxFormatted}원 (${badgeText})`;

        const globalFxEl = document.getElementById('globalFxRateInput');
        if (globalFxEl && document.activeElement !== globalFxEl) {
            globalFxEl.value = fxFormatted;
        }
        const profitTaxFxEl = document.getElementById('profitFxRate');
        if (profitTaxFxEl) {
            profitTaxFxEl.placeholder = fxFormatted;
        }
        const simCurFxEl = document.getElementById('simCurFxInput');
        if (simCurFxEl) simCurFxEl.placeholder = `${fxFormatted}`;
        const profitSellFxEl = document.getElementById('profitSellFxInput');
        if (profitSellFxEl) profitSellFxEl.placeholder = `${fxFormatted}`;

        document.getElementById('simFxSimBox')?.classList.toggle('hidden', !state.fxSimOpen);
        document.getElementById('profitFxSimBox')?.classList.toggle('hidden', !state.profitFxSimOpen);
    }

    window.toggleSimFxSim = function () {
        state.fxSimOpen = !state.fxSimOpen;
        syncFxPanelsUI();
        const btn = document.getElementById('btnToggleSimFxSim');
        if (btn) btn.textContent = state.fxSimOpen ? '환율 변동 시뮬레이션 ▴' : '환율 변동 시뮬레이션 ▾';
        updateSimulatorUI('fxToggle');
    };

    window.toggleProfitFxSim = function () {
        state.profitFxSimOpen = !state.profitFxSimOpen;
        syncFxPanelsUI();
        const btn = document.getElementById('btnToggleProfitFxSim');
        if (btn) btn.textContent = state.profitFxSimOpen ? '매도 환율 시뮬 ▴' : '매도 환율 시뮬 ▾';
        updateProfitSimulator('fxToggle');
    };

    /** 손실복구 탭의 원화 체감 요약 줄 & 환율 변동 시뮬레이션 비교 카드를 렌더링합니다. */
    function renderSimFxComparison(res, liveVal = null) {
        const krwLine = document.getElementById('resKrwSummaryLine');
        const reqAmtKrwEl = document.getElementById('resRequiredAmountKrw');
        const remKrwEl = document.getElementById('resRemainingKrw');
        const lostKrwEl = document.getElementById('resLostKrw');
        const compCard = document.getElementById('simFxComparisonCard');
        const isUsd = state.currency === 'USD';
        if (!isUsd) {
            if (krwLine) krwLine.classList.add('hidden');
            [reqAmtKrwEl, remKrwEl, lostKrwEl].forEach(el => {
                if (el) {
                    el.innerHTML = '';
                    el.classList.add('hidden');
                }
            });
            return;
        }
        if (krwLine) krwLine.classList.remove('hidden');

        let fxAdj;
        if (liveVal && liveVal.isProfitState) {
            const activeFx = getActiveFxRate();
            const effectiveBuyFx = state.simBuyFxRate > 0 ? state.simBuyFxRate : activeFx;
            const effectiveCurFx = state.simCurFxRate > 0 ? state.simCurFxRate : activeFx;
            const krwCapital = res.capital * effectiveBuyFx;
            const usdRemain = liveVal.totalCurVal;
            const krwRemain = usdRemain * effectiveCurFx;
            const krwNetProfit = krwRemain - krwCapital;
            const krwReturnPct = krwCapital > 0 ? (krwNetProfit / krwCapital) * 100 : 0;
            const f = state.feeEnabled ? clamp(Number(state.feePct) || 0, 0, 20) / 100 : 0;
            const denom = krwRemain * (1 - f);
            const krwRequiredGainPct = (krwRemain > 0 && denom < krwCapital)
                ? Math.max(0, (krwCapital / denom - 1) * 100)
                : 0;
            const krwRequiredAmount = Math.max(0, (f < 1 ? krwCapital / (1 - f) : krwCapital) - krwRemain);
            fxAdj = {
                effectiveBuyFx,
                effectiveCurFx,
                krwCapital,
                krwRemain,
                krwNetProfit,
                krwLostAmount: Math.max(0, krwCapital - krwRemain),
                krwReturnPct,
                krwLossPct: krwReturnPct < 0 ? Math.min(99.9, -krwReturnPct) : 0,
                krwRequiredGainPct,
                krwRequiredAmount,
                fxChangePct: effectiveBuyFx > 0 ? ((effectiveCurFx - effectiveBuyFx) / effectiveBuyFx) * 100 : 0,
                fxImpactKrw: usdRemain * (effectiveCurFx - effectiveBuyFx)
            };
        } else {
            fxAdj = calculateFxAdjustedRecovery(
                res.capital,
                res.lossPct,
                state.simBuyFxRate,
                state.simCurFxRate,
                state.feeEnabled,
                state.feePct
            );
        }

        const curFxTag = state.simCurFxRate > 0 ? '비교환율' : '현재환율';
        const curShortTag = state.simCurFxRate > 0 ? '비교' : '오늘';
        const bridge = calcUsdCapitalFxBridge(res.capital, state.simBuyFxRate, fxAdj.effectiveCurFx);

        if (reqAmtKrwEl) {
            if (res.capital > 0) {
                if (liveVal && liveVal.isProfitState) {
                    const pSign = fxAdj.krwNetProfit >= 0 ? '+' : '-';
                    reqAmtKrwEl.innerHTML = `<span class="fx-chunk">원화 실질</span><span class="fx-chunk">${pSign}${escapeHTML(formatPreciseKrw(Math.abs(fxAdj.krwNetProfit)))}</span>`;
                    reqAmtKrwEl.className = `metric-sub-line sm:justify-end text-[11px] font-bold mt-0.5 ${fxAdj.krwNetProfit >= 0 ? 'text-sky-300' : 'text-rose-300'}`;
                } else {
                    reqAmtKrwEl.innerHTML = `<span class="fx-chunk">원화 복구</span><span class="fx-chunk">+${escapeHTML(formatPreciseKrw(fxAdj.krwRequiredAmount))}</span>`;
                    reqAmtKrwEl.className = 'metric-sub-line sm:justify-end text-[11px] font-bold text-sky-300 mt-0.5';
                }
                reqAmtKrwEl.classList.remove('hidden');
            } else {
                reqAmtKrwEl.innerHTML = '';
                reqAmtKrwEl.classList.add('hidden');
            }
        }
        if (remKrwEl) {
            if (res.capital > 0) {
                remKrwEl.innerHTML = `<span class="fx-chunk">원화 ${escapeHTML(formatPreciseKrw(fxAdj.krwRemain))}</span><span class="fx-chunk text-slate-400">(${curShortTag} ${escapeHTML(formatFxRateLabel(fxAdj.effectiveCurFx))})</span>`;
                remKrwEl.classList.remove('hidden');
            } else {
                remKrwEl.innerHTML = '';
                remKrwEl.classList.add('hidden');
            }
        }
        if (lostKrwEl) {
            if (res.capital > 0) {
                const pnlSign = fxAdj.krwNetProfit >= 0 ? '+' : '-';
                lostKrwEl.innerHTML = `<span class="fx-chunk">원화 ${pnlSign}${escapeHTML(formatPreciseKrw(Math.abs(fxAdj.krwNetProfit)))}</span><span class="fx-chunk">(${fxAdj.krwReturnPct >= 0 ? '+' : ''}${fxAdj.krwReturnPct.toFixed(1)}%)</span>`;
                lostKrwEl.className = `metric-sub-line text-[10px] font-semibold mt-1 ${fxAdj.krwNetProfit >= 0 ? 'text-emerald-300' : 'text-rose-300'}`;
                lostKrwEl.classList.remove('hidden');
            } else {
                lostKrwEl.innerHTML = '';
                lostKrwEl.classList.add('hidden');
            }
        }

        if (krwLine) {
            const capitalFxRowHtml = res.capital > 0
                ? `<div class="pb-1.5 border-b border-sky-400/25">${buildUsdCapitalFxHtml(res.capital, state.simBuyFxRate, fxAdj.effectiveCurFx, { theme: 'dark', layout: 'inline', curLabel: curFxTag })}</div>`
                : '';
            const effBuyText = formatFxRateLabel(fxAdj.effectiveBuyFx);
            const effCurText = formatFxRateLabel(fxAdj.effectiveCurFx);
            const hasBuyFx = state.simBuyFxRate > 0;
            const leftHtml = hasBuyFx
                ? `<div class="fx-group"><span class="fx-chunk">원화 실질</span><span class="fx-chunk">(매입 ${escapeHTML(effBuyText)} → ${curShortTag} ${escapeHTML(effCurText)})</span></div>`
                : `<div class="fx-group"><span class="fx-chunk">원화 체감</span><span class="fx-chunk">(1 USD = ${escapeHTML(effCurText)})</span></div>`;
            const rightHtml = fxAdj.krwNetProfit >= 0
                ? `<div class="fx-group"><span class="fx-chunk">남은 평가 <strong>${escapeHTML(formatPreciseKrw(fxAdj.krwRemain))}</strong></span><span class="fx-chunk text-slate-400">·</span><span class="fx-chunk">원화 이익 <strong class="text-emerald-300">+${escapeHTML(formatPreciseKrw(fxAdj.krwNetProfit))}</strong><strong class="text-emerald-300">(+${fxAdj.krwReturnPct.toFixed(1)}%)</strong></span></div>`
                : `<div class="fx-group"><span class="fx-chunk">남은 평가 <strong>${escapeHTML(formatPreciseKrw(fxAdj.krwRemain))}</strong></span><span class="fx-chunk text-slate-400">·</span><span class="fx-chunk">원화 손실 <strong class="text-rose-300">-${escapeHTML(formatPreciseKrw(Math.abs(fxAdj.krwNetProfit)))}</strong><strong class="text-rose-300">(${fxAdj.krwReturnPct.toFixed(1)}%)</strong></span><span class="fx-chunk text-slate-400">·</span><span class="fx-chunk">복구 <strong class="text-emerald-300">+${escapeHTML(formatPreciseKrw(fxAdj.krwRequiredAmount))}</strong></span></div>`;
            krwLine.innerHTML = `
                ${capitalFxRowHtml}
                <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    ${leftHtml}
                    ${rightHtml}
                </div>
            `;
        }

        if (compCard && state.fxSimOpen) {
            const krwSign = fxAdj.krwReturnPct >= 0 ? '+' : '';
            const fxSign = fxAdj.fxChangePct >= 0 ? '+' : '';
            const impactSign = fxAdj.fxImpactKrw >= 0 ? '+' : '-';
            const impactLabel = fxAdj.fxImpactKrw >= 0 ? '환차익 방어 효과' : '환차손 추가 부담';
            const impactColor = fxAdj.fxImpactKrw >= 0 ? 'text-emerald-700' : 'text-rose-600';
            const usdLabel = (liveVal && liveVal.isProfitState)
                ? `+${liveVal.returnPct.toFixed(1)}%`
                : `-${res.lossPct.toFixed(1)}%`;
            const capDiffSign = bridge.krwFxDiff >= 0 ? '+' : '-';
            const capDiffColor = bridge.krwFxDiff >= 0 ? 'text-emerald-700' : 'text-rose-600';
            compCard.innerHTML = `
                <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0.5 sm:gap-2">
                    <span class="text-slate-500 whitespace-nowrap">초기 원금 원화 (매입 → ${curShortTag})</span>
                    <div class="fx-group sm:justify-end"><span class="fx-chunk"><strong>${escapeHTML(formatPreciseKrw(bridge.krwBuyCapital))}</strong></span><span class="fx-chunk">→ <strong>${escapeHTML(formatPreciseKrw(bridge.krwCurCapital))}</strong></span><span class="fx-chunk"><strong class="${capDiffColor}">(${capDiffSign}${escapeHTML(formatPreciseKrw(Math.abs(bridge.krwFxDiff)))})</strong></span></div>
                </div>
                <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0.5 sm:gap-2">
                    <span class="text-slate-500 whitespace-nowrap">매수 환율 → 비교 환율</span>
                    <div class="fx-group sm:justify-end"><span class="fx-chunk"><strong class="text-slate-800">${escapeHTML(formatFxRateLabel(fxAdj.effectiveBuyFx))} → ${escapeHTML(formatFxRateLabel(fxAdj.effectiveCurFx))}</strong></span><span class="fx-chunk"><strong class="text-slate-800">(${fxSign}${fxAdj.fxChangePct.toFixed(1)}%)</strong></span></div>
                </div>
                <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0.5 sm:gap-2">
                    <span class="text-slate-500 whitespace-nowrap">달러 기준 vs 원화 실질 손익</span>
                    <div class="fx-group sm:justify-end"><span class="fx-chunk">달러 <strong>${usdLabel}</strong></span><span class="fx-chunk text-slate-400">/</span><span class="fx-chunk">원화 <strong class="${fxAdj.krwReturnPct >= 0 ? 'text-emerald-700' : 'text-rose-600'}">${krwSign}${fxAdj.krwReturnPct.toFixed(1)}%</strong></span></div>
                </div>
                <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0.5 sm:gap-2">
                    <span class="text-slate-500 whitespace-nowrap">원화 본전 복구 필요 주가 상승</span>
                    <strong class="text-indigo-700 whitespace-nowrap">+${fxAdj.krwRequiredGainPct.toFixed(2)}%</strong>
                </div>
                <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0.5 sm:gap-2 pt-1 border-t border-slate-100">
                    <span class="text-slate-500 whitespace-nowrap">${impactLabel}</span>
                    <strong class="${impactColor} whitespace-nowrap">${impactSign}${escapeHTML(formatPreciseKrw(Math.abs(fxAdj.fxImpactKrw)))}</strong>
                </div>
            `;
        }
    }

    /** 목표 주가 수익 탭의 USD 원화 체감 & 매도 환율 시뮬레이션 비교 카드를 렌더링합니다. */
    function renderProfitFxPanel(buyPrice, shares, targetPrice, calc, options = {}) {
        const krwHintEl = document.getElementById('profitKrwHint');
        const barKrwEl = document.getElementById('profitFxBarKrwText');
        const compCard = document.getElementById('profitFxComparisonCard');
        const isUsd = state.currency === 'USD';
        const isCurrentOnlyMode = Boolean(options.isCurrentOnlyMode);
        const taxEnabled = typeof options.taxEnabled === 'boolean'
            ? options.taxEnabled
            : document.getElementById('toggleProfitTax').checked;

        if (!isUsd) {
            if (krwHintEl) krwHintEl.classList.add('hidden');
            return;
        }

        const totalCostNow = Math.max(0, buyPrice * shares);
        const effSellFxNow = state.profitSellFxRate > 0 ? state.profitSellFxRate : getActiveFxRate();
        const sellTagNow = state.profitSellFxRate > 0 ? '매도환율' : '현재환율';

        if (!calc || buyPrice <= 0 || shares <= 0 || targetPrice <= 0) {
            if (krwHintEl) krwHintEl.classList.add('hidden');
            if (barKrwEl) {
                if (totalCostNow > 0) {
                    barKrwEl.innerHTML = buildUsdCapitalFxHtml(totalCostNow, state.profitBuyFxRate, effSellFxNow, {
                        theme: 'light',
                        layout: 'inline',
                        curLabel: sellTagNow,
                        showPromptWhenNoBuyFx: true
                    });
                    barKrwEl.className = 'text-[11px] font-bold pt-1 border-t border-sky-200/70 text-sky-900';
                } else {
                    barKrwEl.textContent = '평단가·수량·현재가(또는 목표가)를 입력하면 원화 실질 손익이 자동 계산됩니다.';
                    barKrwEl.className = 'text-[11px] font-bold pt-1 border-t border-sky-200/70 text-sky-900';
                }
            }
            if (compCard && state.profitFxSimOpen) {
                compCard.innerHTML = '<div class="text-slate-400">평단가·수량·현재가(또는 목표 주가)를 먼저 입력하세요.</div>';
            }
            return;
        }

        const feePctInput = document.getElementById('profitFeePct').value;
        const feePct = feePctInput === '' ? 0.20 : Math.max(0, parseCleanNumber(feePctInput, 0.20));
        const usTaxEnabled = document.getElementById('toggleUsTax').checked;

        const fxAdj = calculateFxAdjustedProfit({
            buyPrice,
            shares,
            targetPrice,
            buyFx: state.profitBuyFxRate,
            sellFx: state.profitSellFxRate,
            taxEnabled,
            feePct,
            usTaxEnabled
        });

        const krwSign = fxAdj.krwNetProfit >= 0 ? '+' : '-';
        const taxLabel = taxEnabled ? '세후 ' : '세전 ';
        const hasBuyFx = state.profitBuyFxRate > 0;
        const sellTag = state.profitSellFxRate > 0 ? '매도' : '오늘';
        const fxPairLabel = hasBuyFx
            ? `매입 ${formatFxRateLabel(fxAdj.effectiveBuyFx)} → ${sellTag} ${formatFxRateLabel(fxAdj.effectiveSellFx)}`
            : `1 USD = ${formatFxRateLabel(fxAdj.effectiveSellFx)} 기준`;
        if (krwHintEl) {
            const labelPrefix = isCurrentOnlyMode ? '원화 현재 실질' : '원화 실질';
            krwHintEl.innerHTML = `
                <span class="fx-chunk">${labelPrefix} ${krwSign}${escapeHTML(formatPreciseKrw(Math.abs(fxAdj.krwNetProfit)))}</span>
                <span class="fx-chunk text-slate-300">(${escapeHTML(fxPairLabel)})</span>
                <span class="fx-chunk">${escapeHTML(taxLabel)}원화 ${fxAdj.krwNetReturnPct >= 0 ? '+' : ''}${fxAdj.krwNetReturnPct.toFixed(1)}%</span>
            `;
            krwHintEl.className = `fx-group text-xs font-bold mt-1.5 ${fxAdj.krwNetProfit >= 0 ? 'text-sky-300' : 'text-rose-300'}`;
            krwHintEl.classList.remove('hidden');
        }
        if (barKrwEl) {
            const bridge = calcUsdCapitalFxBridge(calc.totalCost, state.profitBuyFxRate, fxAdj.effectiveSellFx);
            const capBridgeLine = hasBuyFx
                ? `<div class="fx-group text-[11px] font-semibold text-slate-600 mb-0.5"><span class="fx-chunk">초기 원금</span><span class="fx-chunk">매입 <strong>${escapeHTML(formatPreciseKrw(bridge.krwBuyCapital))}</strong></span><span class="fx-chunk">→ ${sellTag}환율 <strong>${escapeHTML(formatPreciseKrw(bridge.krwCurCapital))}</strong></span><span class="fx-chunk"><strong class="${bridge.krwFxDiff >= 0 ? 'text-emerald-700' : 'text-rose-600'}">(${bridge.krwFxDiff >= 0 ? '+' : '-'}${escapeHTML(formatPreciseKrw(Math.abs(bridge.krwFxDiff)))} · ${bridge.krwFxDiffPct >= 0 ? '+' : ''}${bridge.krwFxDiffPct.toFixed(1)}%)</strong></span></div>`
                : '';
            const profitLead = isCurrentOnlyMode
                ? `원화 현재 ${taxEnabled ? '세후 순손익' : '실질 손익'} ≈ ${krwSign}${formatPreciseKrw(Math.abs(fxAdj.krwNetProfit))}`
                : `원화 예상 ${taxEnabled ? '세후 순수익' : '실질 수익'} ≈ ${krwSign}${formatPreciseKrw(Math.abs(fxAdj.krwNetProfit))}`;
            const fxGapChunk = hasBuyFx
                ? `<span class="fx-chunk">· ${fxAdj.fxImpactKrw >= 0 ? '환차익 +' : '환차손 -'}${escapeHTML(formatPreciseKrw(Math.abs(fxAdj.fxImpactKrw)))}</span>`
                : '';
            barKrwEl.innerHTML = `${capBridgeLine}<div class="fx-group ${fxAdj.krwNetProfit >= 0 ? 'text-sky-900' : 'text-rose-700'}"><span class="fx-chunk">${escapeHTML(profitLead)}</span><span class="fx-chunk">(${fxAdj.krwNetReturnPct >= 0 ? '+' : ''}${fxAdj.krwNetReturnPct.toFixed(1)}%)</span>${fxGapChunk}</div>`;
            barKrwEl.className = 'text-[11px] font-bold pt-1.5 border-t border-sky-200/70 space-y-0.5';
        }

        if (compCard && state.profitFxSimOpen) {
            const bridge = calcUsdCapitalFxBridge(calc.totalCost, state.profitBuyFxRate, fxAdj.effectiveSellFx);
            const fxSign = fxAdj.fxChangePct >= 0 ? '+' : '';
            const impactSign = fxAdj.fxImpactKrw >= 0 ? '+' : '-';
            const capDiffSign = bridge.krwFxDiff >= 0 ? '+' : '-';
            compCard.innerHTML = `
                <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0.5 sm:gap-2">
                    <span class="text-slate-500 whitespace-nowrap">초기 원금 원화 (매입 → ${sellTag})</span>
                    <div class="fx-group sm:justify-end"><span class="fx-chunk"><strong>${escapeHTML(formatPreciseKrw(bridge.krwBuyCapital))}</strong></span><span class="fx-chunk">→ <strong>${escapeHTML(formatPreciseKrw(bridge.krwCurCapital))}</strong></span><span class="fx-chunk"><strong class="${bridge.krwFxDiff >= 0 ? 'text-emerald-700' : 'text-rose-600'}">(${capDiffSign}${escapeHTML(formatPreciseKrw(Math.abs(bridge.krwFxDiff)))})</strong></span></div>
                </div>
                <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0.5 sm:gap-2">
                    <span class="text-slate-500 whitespace-nowrap">매수 환율 → 매도 예상 환율</span>
                    <div class="fx-group sm:justify-end"><span class="fx-chunk"><strong>${escapeHTML(formatFxRateLabel(fxAdj.effectiveBuyFx))} → ${escapeHTML(formatFxRateLabel(fxAdj.effectiveSellFx))}</strong></span><span class="fx-chunk"><strong>(${fxSign}${fxAdj.fxChangePct.toFixed(1)}%)</strong></span></div>
                </div>
                <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0.5 sm:gap-2">
                    <span class="text-slate-500 whitespace-nowrap">달러 ${taxEnabled ? '세후 ' : '세전 '}수익률 vs 원화 실질 수익률</span>
                    <div class="fx-group sm:justify-end"><span class="fx-chunk">달러 <strong>${calc.netReturnPct >= 0 ? '+' : ''}${calc.netReturnPct.toFixed(1)}%</strong></span><span class="fx-chunk text-slate-400">/</span><span class="fx-chunk">원화 <strong class="${fxAdj.krwNetReturnPct >= 0 ? 'text-emerald-700' : 'text-rose-600'}">${fxAdj.krwNetReturnPct >= 0 ? '+' : ''}${fxAdj.krwNetReturnPct.toFixed(1)}%</strong></span></div>
                </div>
                <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-0.5 sm:gap-2 pt-1 border-t border-slate-100">
                    <span class="text-slate-500 whitespace-nowrap">환율 변동 영향(환차손익)</span>
                    <strong class="${fxAdj.fxImpactKrw >= 0 ? 'text-emerald-700' : 'text-rose-600'} whitespace-nowrap">${impactSign}${escapeHTML(formatPreciseKrw(Math.abs(fxAdj.fxImpactKrw)))}</strong>
                </div>
            `;
        }
    }

    function bindEvents() {
        enableAutoSelectOnFocus();
        enableAutoReadableInputs();

        // 모든 금액·주가·수량 입력란에 실시간 천 단위 쉼표(,) 자동 포맷 연결
        // (다른 계산 리스너보다 먼저 실행되어 입력 즉시 콤마가 표시됩니다.)
        document.querySelectorAll('.comma-num-input').forEach((el) => {
            el.addEventListener('input', () => {
                formatLiveCommaInput(el);
            });
        });

        // 원금 직접 입력 (콤마 포함 자유 입력)
        const elCap = document.getElementById('inputCapital');
        elCap.addEventListener('input', () => {
            state.capital = Math.max(0, parseCleanNumber(elCap.value, 0));
            updateSimulatorUI('inputCapital');
        });
        elCap.addEventListener('blur', () => {
            elCap.value = formatInputAmountOrEmpty(state.capital);
        });

        // 예시 값 한 번에 채우기 버튼 (통화별 1종목 대표 예시)
        document.getElementById('btnFillExample').addEventListener('click', () => {
            const firstId = state.holdings[0] ? state.holdings[0].id : 1;
            state.activeLoadedStockId = null;
            if (state.currency === 'USD') {
                state.holdings = [{ id: firstId, name: '', unitPrice: 100, shares: 500, curPrice: 70 }];
                state.unitPrice = 100;
                state.shareCount = 500;
                state.capital = 50000;
            } else {
                state.holdings = [{ id: firstId, name: '', unitPrice: 100000, shares: 1000, curPrice: 70000 }];
                state.unitPrice = 100000;
                state.shareCount = 1000;
                state.capital = 100000000;
            }
            state.lossPct = 30;
            renderHoldingsList();
            updateSharesSummaryOnly();
            updateSimulatorUI('fillExample');
        });

        // 원금 초기화 버튼 (깨끗한 1종목 빈 행으로 초기화 + 자동 세션 반영)
        document.getElementById('btnResetCapital').addEventListener('click', () => {
            const firstId = state.holdings[0] ? state.holdings[0].id : 1;
            state.holdings = [{ id: firstId, name: '', unitPrice: 0, shares: 0, curPrice: 0 }];
            state.activeLoadedStockId = null;
            state.unitPrice = 0;
            state.shareCount = 0;
            state.capital = 0;
            state.lossPct = 0;
            state.simBuyFxRate = 0;
            const simBuyFxEl = document.getElementById('simBuyFxInput');
            if (simBuyFxEl) simBuyFxEl.value = '';
            const simCurPriceEl = document.getElementById('simCurPriceInput');
            if (simCurPriceEl) simCurPriceEl.value = '';
            renderHoldingsList();
            updateSharesSummaryOnly();
            updateSimulatorUI('reset');
            if (state.vaultLoaded) persistVault(true, { skipCloudSync: true });
        });

        // STEP 1 단일 종목 현재 주가 입력 -> 손실률 · RECOVERY TARGET 실시간 자동 연동
        const elSimCurPrice = document.getElementById('simCurPriceInput');
        if (elSimCurPrice) {
            elSimCurPrice.addEventListener('input', () => {
                formatLiveCommaInput(elSimCurPrice);
                const curVal = Math.max(0, parseCleanNumber(elSimCurPrice.value, 0));
                if (state.holdings.length === 1 && state.holdings[0]) {
                    state.holdings[0].curPrice = curVal;
                }
                applyHoldingsCurPriceToLossPct();
                updateSimulatorUI('simCurPrice');
            });
            elSimCurPrice.addEventListener('blur', () => {
                if (state.holdings.length === 1 && state.holdings[0]) {
                    const c = Number(state.holdings[0].curPrice) || 0;
                    if (c > 0) elSimCurPrice.value = formatInputAmountOrEmpty(c);
                }
            });
        }

        // 손실률(%) 직접 입력
        const elLossPct = document.getElementById('inputLossPct');
        elLossPct.addEventListener('input', () => {
            state.lossPct = clamp(parseCleanNumber(elLossPct.value, 0), 0, 99.9);
            updateSimulatorUI('inputLossPct');
        });

        // 손실률 슬라이더
        const elSlider = document.getElementById('lossRangeSlider');
        elSlider.addEventListener('input', () => {
            state.lossPct = clamp(parseCleanNumber(elSlider.value, 0), 0, 95);
            updateSimulatorUI('lossRangeSlider');
        });

        // 빠른 손실률 칩
        document.querySelectorAll('.quick-loss-chip').forEach(chip => {
            chip.addEventListener('click', () => {
                state.lossPct = clamp(parseFloat(chip.dataset.loss || '0'), 0, 99.9);
                updateSimulatorUI('quickChip');
            });
        });

        // 손실 금액 직접 입력 -> 손실률 자동 역산
        const elLossAmt = document.getElementById('inputLossAmount');
        elLossAmt.addEventListener('input', () => {
            const lossAmt = Math.max(0, parseCleanNumber(elLossAmt.value, 0));
            if (state.capital > 0) {
                state.lossPct = clamp((lossAmt / state.capital) * 100, 0, 99.9);
            }
            updateSimulatorUI('inputLossAmount');
        });
        elLossAmt.addEventListener('blur', () => {
            updateSimulatorUI('blur');
        });

        // 남은 평가 금액 직접 입력 -> 손실률 자동 역산
        const elCurVal = document.getElementById('inputCurrentValue');
        elCurVal.addEventListener('input', () => {
            const curVal = Math.max(0, parseCleanNumber(elCurVal.value, 0));
            if (state.capital > 0) {
                const lossAmt = Math.max(0, state.capital - curVal);
                state.lossPct = clamp((lossAmt / state.capital) * 100, 0, 99.9);
            }
            updateSimulatorUI('inputCurrentValue');
        });
        elCurVal.addEventListener('blur', () => {
            updateSimulatorUI('blur');
        });

        // 거래비용 토글 및 비용률 입력
        const toggleFee = document.getElementById('toggleFee');
        const feeBox = document.getElementById('feeOptionsBox');
        const inputFeePct = document.getElementById('inputFeePct');

        toggleFee.addEventListener('change', () => {
            state.feeEnabled = toggleFee.checked;
            feeBox.classList.toggle('hidden', !state.feeEnabled);
            updateSimulatorUI('feeToggle');
        });

        inputFeePct.addEventListener('input', () => {
            state.feePct = clamp(parseCleanNumber(inputFeePct.value, 0), 0, 20);
            updateSimulatorUI('feeInput');
        });

        document.querySelectorAll('.fee-preset-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                state.feePct = parseFloat(btn.dataset.fee || '0.20');
                inputFeePct.value = state.feePct;
                updateSimulatorUI('feePreset');
            });
        });

        // 전략 실험실 입력 리스너 바인딩
        ['avgBuyPrice', 'avgShares', 'avgCurPrice', 'avgTargetProfit'].forEach(id => {
            document.getElementById(id).addEventListener('input', updateAvgCalculator);
        });
        ['dcaOldPrice', 'dcaOldShares', 'dcaCurPrice', 'dcaAddAmount', 'dcaAddShares'].forEach(id => {
            document.getElementById(id).addEventListener('input', updateDcaCalculator);
        });
        ['roadInitial', 'roadCurrent', 'roadRate', 'roadMonthlyAdd'].forEach(id => {
            document.getElementById(id).addEventListener('input', updateRoadmapCalculator);
        });
        ['cmpInitial', 'cmpLossPct', 'cmpHoldRate', 'cmpSwitchRate', 'cmpSwitchFee', 'cmpHorizon'].forEach(id => {
            document.getElementById(id).addEventListener('input', updateCompareCalculator);
        });

        // 목표 주가 수익 시뮬레이터 입력 리스너 바인딩
        ['profitBuyPrice', 'profitShares', 'profitCurPrice', 'profitTargetPrice'].forEach(id => {
            document.getElementById(id).addEventListener('input', () => updateProfitSimulator(id));
        });

        document.getElementById('profitTargetSlider').addEventListener('input', () => {
            const buyPrice = Math.max(0, parseCleanNumber(document.getElementById('profitBuyPrice').value, 0));
            const pct = parseCleanNumber(document.getElementById('profitTargetSlider').value, 0);
            if (buyPrice > 0) {
                const nextTarget = state.currency === 'USD'
                    ? Number((buyPrice * (1 + pct / 100)).toFixed(2))
                    : Math.max(1, Math.round(buyPrice * (1 + pct / 100)));
                document.getElementById('profitTargetPrice').value = formatInputAmountOrEmpty(nextTarget);
            }
            updateProfitSimulator('slider');
        });

        document.querySelectorAll('.profit-quick-chip').forEach(chip => {
            chip.addEventListener('click', () => {
                const buyPrice = Math.max(0, parseCleanNumber(document.getElementById('profitBuyPrice').value, 0));
                const gain = parseFloat(chip.dataset.gain || '0');
                if (buyPrice > 0) {
                    const nextTarget = state.currency === 'USD'
                        ? Number((buyPrice * (1 + gain / 100)).toFixed(2))
                        : Math.round(buyPrice * (1 + gain / 100));
                    document.getElementById('profitTargetPrice').value = formatInputAmountOrEmpty(nextTarget);
                }
                updateProfitSimulator('quickChip');
            });
        });

        document.getElementById('toggleProfitTax').addEventListener('change', (e) => {
            const curChecked = Boolean(document.getElementById('toggleProfitCurTax')?.checked);
            document.getElementById('profitTaxBox').classList.toggle('hidden', !(e.target.checked || curChecked));
            updateProfitSimulator('taxToggle');
        });
        const curTaxToggleEl = document.getElementById('toggleProfitCurTax');
        if (curTaxToggleEl) {
            curTaxToggleEl.addEventListener('change', (e) => {
                const tgtChecked = Boolean(document.getElementById('toggleProfitTax')?.checked);
                document.getElementById('profitTaxBox').classList.toggle('hidden', !(e.target.checked || tgtChecked));
                updateProfitSimulator('curTaxToggle');
            });
        }
        document.getElementById('profitFeePct').addEventListener('input', () => updateProfitSimulator('fee'));
        document.querySelectorAll('.profit-fee-preset').forEach(btn => {
            btn.addEventListener('click', () => {
                document.getElementById('profitFeePct').value = btn.dataset.fee || '0.20';
                updateProfitSimulator('feePreset');
            });
        });
        document.getElementById('toggleUsTax').addEventListener('change', (e) => {
            document.getElementById('usTaxFxRow').classList.toggle('hidden', !e.target.checked);
            updateProfitSimulator('usTaxToggle');
        });
        document.getElementById('profitFxRate').addEventListener('input', () => updateProfitSimulator('fx'));
        document.getElementById('profitSellRatioSlider').addEventListener('input', () => updateProfitSimulator('sellRatio'));

        document.getElementById('btnProfitExample').addEventListener('click', () => {
            if (state.currency === 'USD') {
                document.getElementById('profitBuyPrice').value = '100';
                document.getElementById('profitShares').value = '300';
                document.getElementById('profitCurPrice').value = '120';
                document.getElementById('profitTargetPrice').value = '250';
            } else {
                document.getElementById('profitBuyPrice').value = '50,000';
                document.getElementById('profitShares').value = '600';
                document.getElementById('profitCurPrice').value = '58,000';
                document.getElementById('profitTargetPrice').value = '125,000';
            }
            updateProfitSimulator('example');
        });

        document.getElementById('btnProfitReset').addEventListener('click', () => {
            ['profitBuyPrice', 'profitShares', 'profitCurPrice', 'profitTargetPrice', 'profitFeePct', 'profitFxRate', 'profitBuyFxInput', 'profitSellFxInput'].forEach(id => {
                const el = document.getElementById(id);
                if (el) el.value = '';
            });
            state.profitBuyFxRate = 0;
            state.profitSellFxRate = 0;
            const curTaxEl = document.getElementById('toggleProfitCurTax');
            if (curTaxEl) curTaxEl.checked = false;
            const tgtChecked = Boolean(document.getElementById('toggleProfitTax')?.checked);
            document.getElementById('profitTaxBox')?.classList.toggle('hidden', !tgtChecked);
            document.getElementById('profitTargetSlider').value = 0;
            updateProfitSimulator('reset');
            if (state.vaultLoaded) persistVault(true);
        });

        // 전역 기준 환율 직접 수정 & 환율 시뮬레이터 이벤트 연결
        const globalFxInput = document.getElementById('globalFxRateInput');
        if (globalFxInput) {
            globalFxInput.addEventListener('input', () => {
                const val = roundFxRate(parseCleanNumber(globalFxInput.value, 0));
                if (val >= 500 && val <= 5000) {
                    state.fxRate = val;
                    state.fxSource = 'manual';
                    state.fxProvider = 'manual';
                    state.fxDate = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
                    syncFxPanelsUI();
                    updateSharesSummaryOnly();
                    updateSimulatorUI('fxManual');
                    updateProfitSimulator('fxManual');
                    updateAvgCalculator();
                    updateDcaCalculator();
                    renderStocksUI();
                }
            });
            globalFxInput.addEventListener('blur', () => {
                globalFxInput.value = formatFxRateInput(getActiveFxRate());
            });
        }

        const simBuyFxEl = document.getElementById('simBuyFxInput');
        if (simBuyFxEl) {
            simBuyFxEl.addEventListener('input', () => {
                state.simBuyFxRate = roundFxRate(parseCleanNumber(simBuyFxEl.value, 0));
                updateSharesSummaryOnly();
                updateSimulatorUI('fxSimInput');
            });
            simBuyFxEl.addEventListener('blur', () => {
                simBuyFxEl.value = formatFxRateInput(state.simBuyFxRate);
            });
        }
        const simCurFxEl = document.getElementById('simCurFxInput');
        if (simCurFxEl) {
            simCurFxEl.addEventListener('input', () => {
                state.simCurFxRate = roundFxRate(parseCleanNumber(simCurFxEl.value, 0));
                updateSharesSummaryOnly();
                updateSimulatorUI('fxSimInput');
            });
            simCurFxEl.addEventListener('blur', () => {
                simCurFxEl.value = formatFxRateInput(state.simCurFxRate);
            });
        }
        document.querySelectorAll('.sim-buy-fx-chip').forEach(chip => {
            chip.addEventListener('click', () => {
                const v = roundFxRate(parseCleanNumber(chip.dataset.fx, 0));
                state.simBuyFxRate = v;
                if (simBuyFxEl) simBuyFxEl.value = formatFxRateInput(v);
                updateSharesSummaryOnly();
                updateSimulatorUI('fxSimChip');
            });
        });
        document.querySelectorAll('.sim-cur-fx-chip').forEach(chip => {
            chip.addEventListener('click', () => {
                const v = roundFxRate(parseCleanNumber(chip.dataset.fx, 0));
                state.simCurFxRate = v;
                if (simCurFxEl) simCurFxEl.value = formatFxRateInput(v);
                updateSharesSummaryOnly();
                updateSimulatorUI('fxSimChip');
            });
        });

        const profitBuyFxEl = document.getElementById('profitBuyFxInput');
        if (profitBuyFxEl) {
            profitBuyFxEl.addEventListener('input', () => {
                state.profitBuyFxRate = roundFxRate(parseCleanNumber(profitBuyFxEl.value, 0));
                updateProfitSimulator('fxSimInput');
            });
            profitBuyFxEl.addEventListener('blur', () => {
                profitBuyFxEl.value = formatFxRateInput(state.profitBuyFxRate);
            });
        }
        document.querySelectorAll('.profit-buy-fx-chip').forEach(chip => {
            chip.addEventListener('click', () => {
                const v = roundFxRate(parseCleanNumber(chip.dataset.fx, 0));
                state.profitBuyFxRate = v;
                if (profitBuyFxEl) profitBuyFxEl.value = formatFxRateInput(v);
                updateProfitSimulator('fxSimChip');
            });
        });
        const profitSellFxEl = document.getElementById('profitSellFxInput');
        if (profitSellFxEl) {
            profitSellFxEl.addEventListener('input', () => {
                state.profitSellFxRate = roundFxRate(parseCleanNumber(profitSellFxEl.value, 0));
                updateProfitSimulator('fxSimInput');
            });
            profitSellFxEl.addEventListener('blur', () => {
                profitSellFxEl.value = formatFxRateInput(state.profitSellFxRate);
            });
        }

        ['stockBuyFxInput', 'stockBuyPriceInput', 'stockSharesInput'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.addEventListener('input', () => updateStockBuyFxHint());
        });
        const stockBuyFxEl = document.getElementById('stockBuyFxInput');
        if (stockBuyFxEl) {
            stockBuyFxEl.addEventListener('blur', () => {
                const v = roundFxRate(parseCleanNumber(stockBuyFxEl.value, 0));
                stockBuyFxEl.value = v > 0 ? formatFxRateInput(v) : '';
                updateStockBuyFxHint();
            });
        }

        // 보유 종목 검색 실시간 필터링
        const stockSearchEl = document.getElementById('stockSearchInput');
        if (stockSearchEl) {
            stockSearchEl.addEventListener('input', () => {
                state.stockSearchQuery = stockSearchEl.value || '';
                renderStocksList();
            });
        }

        // 전역 단축키: Alt+H(금액 숨김 토글) · Escape(열린 모달 닫기)
        document.addEventListener('keydown', (e) => {
            if (e.altKey && (e.key === 'h' || e.key === 'H')) {
                e.preventDefault();
                window.togglePrivacyMode();
            } else if (e.key === 'Escape') {
                window.closeStocksModal();
                window.closeQuickSaveModal();
                window.closeSecurityModal();
                window.closeInstallModal();
                if (window.closeSyncModal) window.closeSyncModal();
            }
        });

        // 1) 브라우저/Android 하드웨어 뒤로가기 · iPhone Safari 스와이프 백 연동
        try {
            if (window.history && typeof window.history.replaceState === 'function' && window.location.protocol !== 'file:') {
                window.history.replaceState({ lrsNav: true, root: true }, '');
            }
        } catch (_e) { /* ignore */ }

        window.addEventListener('popstate', () => {
            if (closeTopOpenModal()) {
                updateBackButtonUI();
                return;
            }
            if (navHistory.length > 0) {
                window.goBackStep();
            }
        });

        // 2) 전체 모달 바깥 배경(백드롭) 터치/클릭 시 닫기
        [
            ['stocksModal', () => window.closeStocksModal()],
            ['syncModal', () => window.closeSyncModal && window.closeSyncModal()],
            ['quickSaveModal', () => window.closeQuickSaveModal()],
            ['securityModal', () => window.closeSecurityModal()],
            ['installModal', () => window.closeInstallModal()]
        ].forEach(([id, closeFn]) => {
            const modalEl = document.getElementById(id);
            if (!modalEl) return;
            modalEl.addEventListener('click', (e) => {
                if (e.target === modalEl) closeFn();
            });
        });

        // 3) iPhone 홈 화면(PWA) 전용: 화면 왼쪽 끝(<=28px)에서 오른쪽으로 70px 이상 스와이프 시 전단계 복귀
        let edgeSwipe = null;
        document.addEventListener('touchstart', (e) => {
            if (!e.touches || e.touches.length !== 1) {
                edgeSwipe = null;
                return;
            }
            const t = e.touches[0];
            if (t.clientX > 28) {
                edgeSwipe = null;
                return;
            }
            const target = e.target;
            if (target && target.closest && (target.closest('input[type="range"]') || target.closest('.overflow-x-auto'))) {
                edgeSwipe = null;
                return;
            }
            edgeSwipe = { x: t.clientX, y: t.clientY, time: Date.now() };
        }, { passive: true });

        document.addEventListener('touchend', (e) => {
            if (!edgeSwipe || !e.changedTouches || e.changedTouches.length !== 1) {
                edgeSwipe = null;
                return;
            }
            const t = e.changedTouches[0];
            const dx = t.clientX - edgeSwipe.x;
            const dy = Math.abs(t.clientY - edgeSwipe.y);
            const dt = Date.now() - edgeSwipe.time;
            edgeSwipe = null;

            if (dx >= 70 && dy <= 45 && dt <= 650) {
                if (getOpenModalName() || navHistory.length > 0) {
                    window.goBackStep();
                }
            }
        }, { passive: true });
    }

    document.addEventListener('DOMContentLoaded', () => {
        renderQuickCapitalButtons();
        renderHoldingsList();
        updateSharesSummaryOnly();
        window.resetStockForm();
        renderStocksUI();
        bindEvents();
        if (typeof syncFxPanelsUI === 'function') syncFxPanelsUI();
        updateSimulatorUI('init');
        updateProfitSimulator('init');
        updateAvgCalculator();
        updateDcaCalculator();
        updateRoadmapCalculator();
        updateCompareCalculator();
        loadScenarios();

        // HTTPS 또는 로컬호스트 PWA 배포 환경에서만 오프라인 서비스 워커 등록 및 즉시 최신화
        if ('serviceWorker' in navigator &&
            (window.location.protocol === 'https:' ||
             window.location.hostname === 'localhost' ||
             window.location.hostname === '127.0.0.1')) {
            let swRefreshing = false;
            navigator.serviceWorker.addEventListener('controllerchange', () => {
                if (swRefreshing) return;
                swRefreshing = true;
                window.location.reload();
            });

            navigator.serviceWorker.register('./service-worker.js', { updateViaCache: 'none' }).then((reg) => {
                if (reg.waiting) {
                    reg.waiting.postMessage({ type: 'SKIP_WAITING' });
                }
                reg.addEventListener('updatefound', () => {
                    const installing = reg.installing;
                    if (!installing) return;
                    installing.addEventListener('statechange', () => {
                        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                            installing.postMessage({ type: 'SKIP_WAITING' });
                        }
                    });
                });
                reg.update().catch(() => {});
            }).catch((err) => {
                console.warn('Service Worker 등록 건너뜀:', err);
            });
        }
    });
})();
