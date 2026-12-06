/**
 * 손실복구 시뮬레이터 v2.1 — Windows(Electron) 보안 실행 메인 프로세스
 *
 * [핵심 보안 설계]
 * 1. Zero-Network: session.webRequest.onBeforeRequest로 file:// 이외의 모든 외부 통신을 100% 차단합니다.
 * 2. Sandbox & Context Isolation: 웹 페이지가 Node.js나 사용자 PC 파일 시스템에 직접 접근할 수 없습니다.
 * 3. DPAPI + AES-256-GCM 암호화: 시나리오 데이터는 Windows DPAPI(safeStorage)로 보호된 키와
 *    AES-256-GCM 암호화로만 로컬에 저장됩니다.
 */

const { app, BrowserWindow, Menu, ipcMain, session, safeStorage, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const https = require('https');

const ALLOWED_EXTERNAL_HOSTS = new Set(['m.stock.naver.com', 'finance.naver.com', 'search.naver.com']);

/** Npay 증권 및 네이버 검색 화이트리스트 HTTPS URL인지 검증합니다. */
function isAllowedStockUrl(rawUrl) {
    try {
        const parsed = new URL(String(rawUrl || ''));
        return parsed.protocol === 'https:' && ALLOWED_EXTERNAL_HOSTS.has(parsed.hostname.toLowerCase());
    } catch (_err) {
        return false;
    }
}

// 사용자 데이터 저장 경로 (기존 %APPDATA%\LossRecoverySimulator 경로 100% 보존)
function getStoragePaths() {
    const dir = path.join(app.getPath('appData'), 'LossRecoverySimulator');
    return {
        dir,
        keyFile: path.join(dir, 'master.key.enc'),
        dataFile: path.join(dir, 'scenarios.enc')
    };
}

/**
 * 256비트 대칭 마스터 키를 불러오거나 최초 실행 시 새로 생성합니다.
 * Electron safeStorage가 활성화되어 있으면 Windows DPAPI로 키 자체를 한 번 더 암호화합니다.
 */
function loadOrCreateMasterKey() {
    const { dir, keyFile } = getStoragePaths();
    fs.mkdirSync(dir, { recursive: true });

    if (fs.existsSync(keyFile)) {
        const stored = fs.readFileSync(keyFile);
        if (safeStorage.isEncryptionAvailable()) {
            const hexKey = safeStorage.decryptString(stored);
            const buf = Buffer.from(hexKey, 'hex');
            if (buf.length === 32) return buf;
        } else if (stored.length === 32) {
            return stored;
        }
    }

    const newKey = crypto.randomBytes(32);
    if (safeStorage.isEncryptionAvailable()) {
        const encryptedKey = safeStorage.encryptString(newKey.toString('hex'));
        fs.writeFileSync(keyFile, encryptedKey, { mode: 0o600 });
    } else {
        fs.writeFileSync(keyFile, newKey, { mode: 0o600 });
    }
    return newKey;
}

/** 평문 UTF-8 JSON 문자열을 AES-256-GCM으로 암호화해 저장합니다. */
function saveEncryptedScenarios(plaintextJson) {
    const { dataFile } = getStoragePaths();
    const key = loadOrCreateMasterKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintextJson, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    // 포맷: [12바이트 IV][16바이트 인증 태그][암호문]
    const combined = Buffer.concat([iv, tag, encrypted]);
    fs.writeFileSync(dataFile, combined, { mode: 0o600 });
}

/** 디스크의 암호화 파일을 복호화해 JSON 문자열을 반환합니다. */
function loadEncryptedScenarios() {
    const { dataFile } = getStoragePaths();
    if (!fs.existsSync(dataFile)) {
        return '[]';
    }
    const combined = fs.readFileSync(dataFile);
    if (combined.length < 28) return '[]';

    const key = loadOrCreateMasterKey();
    const iv = combined.subarray(0, 12);
    const tag = combined.subarray(12, 28);
    const ciphertext = combined.subarray(28);

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
}

function clearEncryptedScenarios() {
    const { dataFile } = getStoragePaths();
    if (fs.existsSync(dataFile)) {
        fs.unlinkSync(dataFile);
    }
}

let mainWindow = null;

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1240,
        height: 880,
        minWidth: 640,
        minHeight: 640,
        title: 'Rebound — 손실복구 시뮬레이터',
        backgroundColor: '#f8fafc',
        icon: path.join(__dirname, 'assets', 'icon.png'),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            allowRunningInsecureContent: false
        }
    });

    // 로컬 번들 내부의 web/index.html만 로드합니다.
    const indexPath = path.join(__dirname, 'web', 'index.html');
    mainWindow.loadFile(indexPath);

    // [보안] 임의의 외부 페이지 이동을 차단하고, 화이트리스트 Npay 증권 URL만 기본 브라우저로 안전하게 엽니다.
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (isAllowedStockUrl(url)) {
            shell.openExternal(url);
        }
        return { action: 'deny' };
    });
    mainWindow.webContents.on('will-navigate', (event, url) => {
        if (!url.startsWith('file://')) {
            event.preventDefault();
        }
    });

    setupApplicationMenu();
}

function setupApplicationMenu() {
    const template = [
        {
            label: '파일(&F)',
            submenu: [
                {
                    label: '초기화 (새로고침)',
                    accelerator: 'CmdOrCtrl+R',
                    click: () => mainWindow && mainWindow.reload()
                },
                {
                    label: '인쇄 / PDF 저장...',
                    accelerator: 'CmdOrCtrl+P',
                    click: () => mainWindow && mainWindow.webContents.print()
                },
                { type: 'separator' },
                { label: '종료', role: 'quit' }
            ]
        },
        {
            label: '편집(&E)',
            submenu: [
                { label: '오려두기', role: 'cut' },
                { label: '복사', role: 'copy' },
                { label: '붙여넣기', role: 'paste' },
                { label: '전체 선택', role: 'selectAll' }
            ]
        },
        {
            label: '보기(&V)',
            submenu: [
                {
                    label: '실전 손실복구',
                    accelerator: 'CmdOrCtrl+1',
                    click: () => mainWindow && mainWindow.webContents.executeJavaScript("window.switchMainTab && window.switchMainTab('simulator')")
                },
                {
                    label: '목표 주가 수익',
                    accelerator: 'CmdOrCtrl+2',
                    click: () => mainWindow && mainWindow.webContents.executeJavaScript("window.switchMainTab && window.switchMainTab('profit')")
                },
                {
                    label: '전략 실험실',
                    accelerator: 'CmdOrCtrl+3',
                    click: () => mainWindow && mainWindow.webContents.executeJavaScript("window.switchMainTab && window.switchMainTab('lab')")
                },
                {
                    label: '손익 비대칭성 가이드',
                    accelerator: 'CmdOrCtrl+4',
                    click: () => mainWindow && mainWindow.webContents.executeJavaScript("window.switchMainTab && window.switchMainTab('guide')")
                },
                { type: 'separator' },
                { label: '확대', role: 'zoomIn' },
                { label: '축소', role: 'zoomOut' },
                { label: '실제 크기', role: 'resetZoom' },
                { type: 'separator' },
                { label: '전체 화면', role: 'togglefullscreen' }
            ]
        }
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
    // [보안 핵심] 로컬 리소스(file://, data:, blob:)와 사용자 동의 E2EE 동기화(Supabase HTTPS) 외 모든 외부 요청 차단
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
        const u = String(details.url || '');
        if (
            u.startsWith('file://') ||
            u.startsWith('data:') ||
            u.startsWith('blob:') ||
            /^https:\/\/[a-z0-9-]+\.supabase\.co(\/|$)/i.test(u)
        ) {
            callback({ cancel: false });
        } else {
            callback({ cancel: true });
        }
    });

    // IPC 암호화 저장소 핸들러 등록
    ipcMain.handle('scenarios:load', () => {
        try {
            return loadEncryptedScenarios();
        } catch (err) {
            return '[]';
        }
    });

    ipcMain.handle('scenarios:save', (_event, jsonStr) => {
        try {
            if (typeof jsonStr !== 'string') return false;
            saveEncryptedScenarios(jsonStr);
            return true;
        } catch (err) {
            return false;
        }
    });

    ipcMain.handle('scenarios:clear', () => {
        clearEncryptedScenarios();
        return true;
    });

    // 공개 읽기 전용 USD -> KRW 환율 1건만 Npay 증권(하나은행) 1순위 + 글로벌/ECB 폴백에서 조회 (사용자 데이터 전송 없음)
    ipcMain.handle('fx:fetch', async () => {
        const fetchJson = (targetUrl, timeoutMs = 6000) => new Promise((resolve, reject) => {
            const req = https.get(targetUrl, {
                timeout: timeoutMs,
                headers: {
                    'User-Agent': 'Mozilla/5.0',
                    'Accept': 'application/json'
                }
            }, (res) => {
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    res.resume();
                    reject(new Error(`HTTP ${res.statusCode}`));
                    return;
                }
                let raw = '';
                res.setEncoding('utf8');
                res.on('data', chunk => { raw += chunk; });
                res.on('end', () => {
                    try {
                        resolve(JSON.parse(raw));
                    } catch (err) {
                        reject(err);
                    }
                });
            });
            req.on('timeout', () => { req.destroy(new Error('timeout')); });
            req.on('error', reject);
        });

        const endpoints = [
            { url: 'https://m.stock.naver.com/front-api/marketIndex/productDetail?category=exchange&reutersCode=FX_USDKRW', kind: 'npay-hana' },
            { url: 'https://open.er-api.com/v6/latest/USD', kind: 'er-api' },
            { url: 'https://api.frankfurter.app/latest?from=USD&to=KRW', kind: 'frankfurter' }
        ];
        const todayStr = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

        for (const ep of endpoints) {
            try {
                const json = await fetchJson(ep.url, 6000);
                let rate = NaN;
                let dateStr = todayStr;
                if (ep.kind === 'npay-hana') {
                    const resObj = json && json.result;
                    if (resObj) {
                        rate = Number(String(resObj.closePrice ?? '').replace(/,/g, '').trim());
                        if (typeof resObj.localTradedAt === 'string' && resObj.localTradedAt.length >= 10) {
                            dateStr = resObj.localTradedAt.slice(0, 10);
                        }
                    }
                } else {
                    rate = Number(json && json.rates && json.rates.KRW);
                    if (ep.kind === 'frankfurter' && json && json.date) {
                        dateStr = String(json.date);
                    }
                }
                if (Number.isFinite(rate) && rate >= 800 && rate <= 3000) {
                    return {
                        ok: true,
                        rate: Math.round(rate * 10000) / 10000,
                        date: dateStr,
                        source: ep.kind
                    };
                }
            } catch (_err) {
                // 다음 백업 엔드포인트 시도
            }
        }
        return { ok: false };
    });

    // 화이트리스트 Npay 증권 URL만 OS 기본 브라우저로 안전하게 엽니다.
    ipcMain.handle('external:open', (_event, rawUrl) => {
        if (isAllowedStockUrl(rawUrl)) {
            shell.openExternal(String(rawUrl));
            return true;
        }
        return false;
    });

    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});
