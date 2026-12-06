import Cocoa
import CryptoKit
import LocalAuthentication
import WebKit

/// 내 Mac 로컬 디스크에 시나리오 데이터를 Apple CryptoKit(AES-256-GCM)으로
/// 암호화하여 안전하게 보관·복호화·삭제하는 전용 저장소 클래스입니다.
final class EncryptedScenarioStore {

    /// 저장 폴더: ~/Library/Application Support/LossRecoverySimulator
    private let baseDir: URL
    private let keyFileURL: URL
    private let dataFileURL: URL
    private let bioFileURL: URL

    init() {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        self.baseDir = appSupport.appendingPathComponent("LossRecoverySimulator", isDirectory: true)
        self.keyFileURL = baseDir.appendingPathComponent("master.key")
        self.dataFileURL = baseDir.appendingPathComponent("scenarios.enc")
        self.bioFileURL = baseDir.appendingPathComponent("auth_bio.enc")
    }

    /// 저장 디렉토리가 없으면 소유자 전용 권한(0700)으로 생성합니다.
    private func ensureDirectory() throws {
        if !FileManager.default.fileExists(atPath: baseDir.path) {
            try FileManager.default.createDirectory(
                at: baseDir,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
        }
    }

    /// 256비트 대칭 암호화 키를 불러오거나 최초 실행 시 새로 생성합니다 (권한 0600).
    private func loadOrCreateKey() throws -> SymmetricKey {
        try ensureDirectory()
        if FileManager.default.fileExists(atPath: keyFileURL.path) {
            let keyData = try Data(contentsOf: keyFileURL)
            if keyData.count == 32 {
                return SymmetricKey(data: keyData)
            }
        }
        let newKey = SymmetricKey(size: .bits256)
        let keyData = newKey.withUnsafeBytes { Data($0) }
        try keyData.write(to: keyFileURL, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: keyFileURL.path)
        return newKey
    }

    /// JSON 데이터를 AES-256-GCM으로 암호화하여 디스크에 저장합니다.
    func save(plaintextData: Data) throws {
        let key = try loadOrCreateKey()
        let sealedBox = try AES.GCM.seal(plaintextData, using: key)
        guard let combined = sealedBox.combined else {
            throw NSError(domain: "EncryptedScenarioStore", code: 1, userInfo: [NSLocalizedDescriptionKey: "암호화 데이터 생성 실패"])
        }
        try combined.write(to: dataFileURL, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: dataFileURL.path)
    }

    /// 암호화된 시나리오 파일을 읽어 복호화합니다. 파일이 없으면 빈 배열("[]")을 반환합니다.
    func load() throws -> Data {
        if !FileManager.default.fileExists(atPath: dataFileURL.path) {
            return Data("[]".utf8)
        }
        let key = try loadOrCreateKey()
        let combined = try Data(contentsOf: dataFileURL)
        let sealedBox = try AES.GCM.SealedBox(combined: combined)
        return try AES.GCM.open(sealedBox, using: key)
    }

    /// 저장된 암호화 시나리오 파일을 완전히 삭제합니다.
    func clear() {
        try? FileManager.default.removeItem(at: dataFileURL)
    }

    /// Touch ID / Mac 인증 보호용 금고 비밀번호를 분리 파일(auth_bio.enc, 0600)에 AES-256-GCM 암호화 저장합니다.
    func saveBioSecret(_ secret: String) throws {
        let key = try loadOrCreateKey()
        let sealedBox = try AES.GCM.seal(Data(secret.utf8), using: key)
        guard let combined = sealedBox.combined else {
            throw NSError(domain: "EncryptedScenarioStore", code: 2, userInfo: [NSLocalizedDescriptionKey: "생체인증 암호화 데이터 생성 실패"])
        }
        try combined.write(to: bioFileURL, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: bioFileURL.path)
    }

    /// 생체인증 통과 후 분리 저장된 금고 비밀번호를 복호화해 반환합니다.
    func loadBioSecret() throws -> String? {
        if !FileManager.default.fileExists(atPath: bioFileURL.path) {
            return nil
        }
        let key = try loadOrCreateKey()
        let combined = try Data(contentsOf: bioFileURL)
        let sealedBox = try AES.GCM.SealedBox(combined: combined)
        let plain = try AES.GCM.open(sealedBox, using: key)
        return String(data: plain, encoding: .utf8)
    }

    /// 생체인증 보호 데이터가 등록되어 있는지 여부를 반환합니다.
    func hasBioSecret() -> Bool {
        return FileManager.default.fileExists(atPath: bioFileURL.path)
    }

    /// 등록된 생체인증 보호 데이터를 안전하게 삭제합니다.
    func clearBioSecret() {
        try? FileManager.default.removeItem(at: bioFileURL)
    }
}

/// 손실복구 시뮬레이터 v2.0 macOS 네이티브 앱의 핵심 컨트롤러
/// - AppKit의 NSWindow 위에 WKWebView를 띄우고, JavaScript와 Swift CryptoKit 간
///   안전한 양방향 브리지(WKScriptMessageHandler) 및 네이티브 메뉴바/단축키를 제공합니다.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {

    private var window: NSWindow!
    private var webView: WKWebView!
    private var allowedResourceURL: URL?
    private let scenarioStore = EncryptedScenarioStore()

    // MARK: - 앱 생명주기

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMainMenu()

        let initialRect = NSRect(x: 0, y: 0, width: 1240, height: 880)
        window = NSWindow(
            contentRect: initialRect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "손실복구 시뮬레이터 — 주식 원금 복구 & 전략 계산기"
        window.minSize = NSSize(width: 640, height: 640)
        window.setFrameAutosaveName("LossRecoverySimulatorMainWindowV2")
        window.center()

        window.backgroundColor = NSColor(
            calibratedRed: 248.0 / 255.0,
            green: 250.0 / 255.0,
            blue: 252.0 / 255.0,
            alpha: 1.0
        )

        let config = WKWebViewConfiguration()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        // [보안] 디스크에 웹 캐시·쿠키·방문기록을 남기지 않는 비영구 저장소 사용
        // (오직 AES-256-GCM으로 암호화된 scenarios.enc만 로컬에 안전하게 보관됩니다.)
        config.websiteDataStore = .nonPersistent()
        // JavaScript에서 window.webkit.messageHandlers.scenarioStore 로 호출할 수 있도록 브리지 등록
        config.userContentController.add(self, name: "scenarioStore")

        webView = WKWebView(frame: window.contentView?.bounds ?? initialRect, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsMagnification = true

        window.contentView = webView

        loadLocalSimulator()

        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    // MARK: - 로컬 번들 로드 및 보안 정책

    private func loadLocalSimulator() {
        guard let resourceURL = Bundle.main.resourceURL else {
            showErrorAlert(message: "앱 리소스 폴더를 찾을 수 없습니다.")
            return
        }
        allowedResourceURL = resourceURL

        let indexURL = resourceURL.appendingPathComponent("index.html")
        guard FileManager.default.fileExists(atPath: indexURL.path) else {
            showErrorAlert(message: "시뮬레이터 HTML 파일(index.html)이 번들에 포함되어 있지 않습니다.")
            return
        }

        webView.loadFileURL(indexURL, allowingReadAccessTo: resourceURL)
    }

    /// 번들 내부 리소스(index.html, guide.html, app.js, vendor/)와 about:만 앱 내부 로드를 허용합니다.
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction
    ) async -> WKNavigationActionPolicy {
        guard let targetURL = navigationAction.request.url else {
            return .cancel
        }

        if targetURL.scheme == "about" {
            return .allow
        }

        if targetURL.isFileURL, let baseURL = allowedResourceURL {
            let resolvedTarget = targetURL.standardizedFileURL.path
            let resolvedBase = baseURL.standardizedFileURL.path
            if resolvedTarget == resolvedBase || resolvedTarget.hasPrefix(resolvedBase + "/") {
                return .allow
            }
            return .cancel
        }

        // 외부 링크는 사용자가 클릭한 경우에만 기본 웹 브라우저로 안전하게 분리 실행합니다.
        if (targetURL.scheme == "https" || targetURL.scheme == "http"),
           navigationAction.navigationType == .linkActivated {
            NSWorkspace.shared.open(targetURL)
        }
        return .cancel
    }

    /// Npay 증권 및 네이버 검색 화이트리스트 도메인인지 검증합니다.
    private func isAllowedExternalStockURL(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "https",
              let host = url.host?.lowercased() else {
            return false
        }
        return ["m.stock.naver.com", "finance.naver.com", "search.naver.com"].contains(host)
    }

    /// target="_blank" 등 새 창 열기 시 화이트리스트 증권 URL만 기본 브라우저로 안전하게 실행합니다.
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url, isAllowedExternalStockURL(url) {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    // MARK: - JavaScript <-> Swift CryptoKit 암호화 저장소 브리지

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "scenarioStore",
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else {
            return
        }

        switch action {
        case "load":
            let data = (try? scenarioStore.load()) ?? Data("[]".utf8)
            let b64 = data.base64EncodedString()
            webView.evaluateJavaScript("window.__onNativeScenariosLoaded && window.__onNativeScenariosLoaded('\(b64)')")

        case "save":
            guard let payloadBase64 = body["payloadBase64"] as? String,
                  let decoded = Data(base64Encoded: payloadBase64) else {
                webView.evaluateJavaScript("window.__onNativeScenarioSaved && window.__onNativeScenarioSaved(false)")
                return
            }
            do {
                try scenarioStore.save(plaintextData: decoded)
                webView.evaluateJavaScript("window.__onNativeScenarioSaved && window.__onNativeScenarioSaved(true)")
            } catch {
                webView.evaluateJavaScript("window.__onNativeScenarioSaved && window.__onNativeScenarioSaved(false)")
            }

        case "clear":
            scenarioStore.clear()

        case "fetchFx":
            fetchLiveUsdKrwRate()

        case "openExternal":
            if let urlStr = body["url"] as? String,
               let url = URL(string: urlStr),
               isAllowedExternalStockURL(url) {
                NSWorkspace.shared.open(url)
            }

        case "bioStatus":
            let reqId = body["reqId"] as? String ?? ""
            handleNativeBioStatus(reqId: reqId)

        case "bioSave":
            let reqId = body["reqId"] as? String ?? ""
            let secretB64 = body["secretBase64"] as? String ?? ""
            handleNativeBioSave(reqId: reqId, secretBase64: secretB64)

        case "bioUnlock":
            let reqId = body["reqId"] as? String ?? ""
            handleNativeBioUnlock(reqId: reqId)

        case "bioClear":
            let reqId = body["reqId"] as? String ?? ""
            scenarioStore.clearBioSecret()
            sendBioResult(["reqId": reqId, "ok": true, "enrolled": false])

        default:
            break
        }
    }

    // MARK: - Touch ID / Mac 기기 생체인증 브리지

    private func sendBioResult(_ payload: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let jsonStr = String(data: data, encoding: .utf8) else {
            return
        }
        webView?.evaluateJavaScript("window.__onNativeBioResult && window.__onNativeBioResult(\(jsonStr))")
    }

    private func detectBioAvailability() -> (available: Bool, label: String) {
        let bioCtx = LAContext()
        var bioErr: NSError?
        if bioCtx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &bioErr) {
            switch bioCtx.biometryType {
            case .touchID:
                return (true, "Touch ID")
            case .faceID:
                return (true, "Face ID")
            default:
                return (true, "생체인증")
            }
        }
        let ownerCtx = LAContext()
        var ownerErr: NSError?
        if ownerCtx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &ownerErr) {
            return (true, "Mac 기기 인증")
        }
        return (false, "미지원")
    }

    private func handleNativeBioStatus(reqId: String) {
        let info = detectBioAvailability()
        let enrolled = scenarioStore.hasBioSecret()
        sendBioResult([
            "reqId": reqId,
            "ok": true,
            "available": info.available,
            "biometryLabel": info.label,
            "enrolled": enrolled
        ])
    }

    private func handleNativeBioSave(reqId: String, secretBase64: String) {
        guard let decoded = Data(base64Encoded: secretBase64),
              let secret = String(data: decoded, encoding: .utf8),
              secret.count >= 4 else {
            sendBioResult(["reqId": reqId, "ok": false, "error": "유효한 금고 비밀번호가 아닙니다."])
            return
        }
        let info = detectBioAvailability()
        guard info.available else {
            sendBioResult(["reqId": reqId, "ok": false, "error": "이 Mac에서는 생체인증 또는 기기 암호 인증을 사용할 수 없습니다."])
            return
        }
        let ctx = LAContext()
        ctx.localizedCancelTitle = "취소"
        ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "클라우드 금고 간편 잠금 해제(\(info.label))를 등록합니다.") { [weak self] success, evalError in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if !success {
                    let errMsg = (evalError as NSError?)?.localizedDescription ?? "인증이 취소되었습니다."
                    self.sendBioResult(["reqId": reqId, "ok": false, "error": errMsg])
                    return
                }
                do {
                    try self.scenarioStore.saveBioSecret(secret)
                    self.sendBioResult(["reqId": reqId, "ok": true, "enrolled": true, "biometryLabel": info.label])
                } catch {
                    self.sendBioResult(["reqId": reqId, "ok": false, "error": "생체인증 금고 저장에 실패했습니다."])
                }
            }
        }
    }

    private func handleNativeBioUnlock(reqId: String) {
        guard scenarioStore.hasBioSecret() else {
            sendBioResult(["reqId": reqId, "ok": false, "error": "등록된 생체인증 정보가 없습니다."])
            return
        }
        let info = detectBioAvailability()
        let ctx = LAContext()
        ctx.localizedCancelTitle = "비밀번호 입력"
        ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "손실복구 시뮬레이터 클라우드 금고 잠금을 해제합니다.") { [weak self] success, evalError in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if !success {
                    let errMsg = (evalError as NSError?)?.localizedDescription ?? "생체인증이 취소되었습니다."
                    self.sendBioResult(["reqId": reqId, "ok": false, "error": errMsg])
                    return
                }
                do {
                    guard let secret = try self.scenarioStore.loadBioSecret(), !secret.isEmpty else {
                        self.sendBioResult(["reqId": reqId, "ok": false, "error": "저장된 생체인증 정보를 찾을 수 없습니다."])
                        return
                    }
                    let b64 = Data(secret.utf8).base64EncodedString()
                    self.sendBioResult(["reqId": reqId, "ok": true, "secretBase64": b64, "biometryLabel": info.label])
                } catch {
                    self.sendBioResult(["reqId": reqId, "ok": false, "error": "생체인증 금고 복호화에 실패했습니다."])
                }
            }
        }
    }

    /// 공개 읽기 전용 환율 API(Npay 증권 하나은행 1순위 + 글로벌/ECB 폴백)에서 오늘의 USD -> KRW 환율을 조회합니다.
    /// 사용자의 투자 입력 데이터는 외부로 일절 전송하지 않습니다.
    private func fetchLiveUsdKrwRate() {
        Self.requestFxEndpoints(index: 0) { [weak self] jsonResult in
            DispatchQueue.main.async {
                self?.webView?.evaluateJavaScript("window.__onNativeFxLoaded && window.__onNativeFxLoaded(\(jsonResult))")
            }
        }
    }

    nonisolated private static func requestFxEndpoints(index: Int, completion: @escaping @Sendable (String) -> Void) {
        let endpoints: [(url: String, kind: String)] = [
            ("https://m.stock.naver.com/front-api/marketIndex/productDetail?category=exchange&reutersCode=FX_USDKRW", "npay-hana"),
            ("https://open.er-api.com/v6/latest/USD", "er-api"),
            ("https://api.frankfurter.app/latest?from=USD&to=KRW", "frankfurter")
        ]
        if index >= endpoints.count {
            completion("{\"ok\":false}")
            return
        }
        let ep = endpoints[index]
        guard let url = URL(string: ep.url) else {
            requestFxEndpoints(index: index + 1, completion: completion)
            return
        }

        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 6.0
        config.timeoutIntervalForResource = 6.0
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        let session = URLSession(configuration: config)

        var request = URLRequest(url: url)
        request.setValue("Mozilla/5.0", forHTTPHeaderField: "User-Agent")
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        session.dataTask(with: request) { data, response, error in
            guard error == nil,
                  let http = response as? HTTPURLResponse,
                  (200...299).contains(http.statusCode),
                  let data = data,
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                requestFxEndpoints(index: index + 1, completion: completion)
                return
            }

            let df = DateFormatter()
            df.dateFormat = "yyyy-MM-dd"
            df.timeZone = TimeZone(identifier: "Asia/Seoul") ?? .current
            let todayKst = df.string(from: Date())

            let parsedRate: Double?
            let dateStr: String

            if ep.kind == "npay-hana" {
                if let result = obj["result"] as? [String: Any] {
                    if let priceStr = result["closePrice"] as? String {
                        let cleaned = priceStr.replacingOccurrences(of: ",", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
                        parsedRate = Double(cleaned)
                    } else if let numVal = result["closePrice"] as? NSNumber {
                        parsedRate = numVal.doubleValue
                    } else {
                        parsedRate = nil
                    }
                    if let tradedAt = result["localTradedAt"] as? String, tradedAt.count >= 10 {
                        dateStr = String(tradedAt.prefix(10))
                    } else {
                        dateStr = todayKst
                    }
                } else {
                    parsedRate = nil
                    dateStr = todayKst
                }
            } else {
                if let rates = obj["rates"] as? [String: Any],
                   let krwVal = rates["KRW"] as? NSNumber {
                    parsedRate = krwVal.doubleValue
                } else {
                    parsedRate = nil
                }
                if ep.kind == "frankfurter", let d = obj["date"] as? String, !d.isEmpty {
                    dateStr = d
                } else {
                    dateStr = todayKst
                }
            }

            guard let rate = parsedRate, rate >= 800 && rate <= 3000 else {
                requestFxEndpoints(index: index + 1, completion: completion)
                return
            }

            let payload: [String: Any] = [
                "ok": true,
                "rate": (rate * 10000).rounded() / 10000,
                "date": dateStr,
                "source": ep.kind
            ]
            guard let jsonData = try? JSONSerialization.data(withJSONObject: payload),
                  let jsonStr = String(data: jsonData, encoding: .utf8) else {
                requestFxEndpoints(index: index + 1, completion: completion)
                return
            }
            completion(jsonStr)
        }.resume()
    }

    // MARK: - JavaScript alert() / confirm() 네이티브 macOS 대화상자 지원

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo
    ) async {
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "손실복구 시뮬레이터"
        alert.informativeText = message
        alert.addButton(withTitle: "확인")
        alert.runModal()
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo
    ) async -> Bool {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "확인"
        alert.informativeText = message
        alert.addButton(withTitle: "삭제")
        alert.addButton(withTitle: "취소")
        return alert.runModal() == .alertFirstButtonReturn
    }

    // MARK: - 네이티브 메뉴바 및 단축키

    private func setupMainMenu() {
        let mainMenu = NSMenu()

        // 1) 앱 메뉴
        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        appMenuItem.submenu = appMenu

        appMenu.addItem(
            withTitle: "손실복구 시뮬레이터 정보",
            action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
            keyEquivalent: ""
        )
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(
            withTitle: "손실복구 시뮬레이터 가리기",
            action: #selector(NSApplication.hide(_:)),
            keyEquivalent: "h"
        )
        let hideOthersItem = appMenu.addItem(
            withTitle: "기타 가리기",
            action: #selector(NSApplication.hideOtherApplications(_:)),
            keyEquivalent: "h"
        )
        hideOthersItem.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "모두 보기", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "손실복구 시뮬레이터 종료", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        // 2) 파일 메뉴
        let fileMenuItem = NSMenuItem()
        mainMenu.addItem(fileMenuItem)
        let fileMenu = NSMenu(title: "파일")
        fileMenuItem.submenu = fileMenu

        let reloadItem = fileMenu.addItem(withTitle: "초기화 (새로고침)", action: #selector(reloadSimulator), keyEquivalent: "r")
        reloadItem.target = self

        let printItem = fileMenu.addItem(withTitle: "인쇄 / PDF로 저장...", action: #selector(printSimulator), keyEquivalent: "p")
        printItem.target = self

        fileMenu.addItem(NSMenuItem.separator())
        fileMenu.addItem(withTitle: "창 닫기", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")

        // 3) 편집 메뉴
        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "편집")
        editMenuItem.submenu = editMenu

        editMenu.addItem(withTitle: "오려두기", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "복사", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "붙여넣기", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "전체 선택", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")

        // 4) 보기 메뉴 (탭 빠른 이동 Cmd+1/2/3/4 포함)
        let viewMenuItem = NSMenuItem()
        mainMenu.addItem(viewMenuItem)
        let viewMenu = NSMenu(title: "보기")
        viewMenuItem.submenu = viewMenu

        let tab1Item = viewMenu.addItem(withTitle: "실전 손실복구", action: #selector(switchToSimulatorTab), keyEquivalent: "1")
        tab1Item.target = self
        let tab2Item = viewMenu.addItem(withTitle: "목표 주가 수익", action: #selector(switchToProfitTab), keyEquivalent: "2")
        tab2Item.target = self
        let tab3Item = viewMenu.addItem(withTitle: "전략 실험실", action: #selector(switchToLabTab), keyEquivalent: "3")
        tab3Item.target = self
        let tab4Item = viewMenu.addItem(withTitle: "손익 비대칭성 가이드", action: #selector(switchToGuideTab), keyEquivalent: "4")
        tab4Item.target = self

        viewMenu.addItem(NSMenuItem.separator())

        let zoomInItem = viewMenu.addItem(withTitle: "확대", action: #selector(zoomIn), keyEquivalent: "=")
        zoomInItem.target = self
        let zoomOutItem = viewMenu.addItem(withTitle: "축소", action: #selector(zoomOut), keyEquivalent: "-")
        zoomOutItem.target = self
        let resetZoomItem = viewMenu.addItem(withTitle: "실제 크기", action: #selector(resetZoom), keyEquivalent: "0")
        resetZoomItem.target = self

        viewMenu.addItem(NSMenuItem.separator())
        let fullScreenItem = viewMenu.addItem(withTitle: "전체 화면 전환", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fullScreenItem.keyEquivalentModifierMask = [.command, .control]

        // 5) 창 메뉴
        let windowMenuItem = NSMenuItem()
        mainMenu.addItem(windowMenuItem)
        let windowMenu = NSMenu(title: "창")
        windowMenuItem.submenu = windowMenu

        windowMenu.addItem(withTitle: "최소화", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "확대/축소", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = windowMenu
    }

    // MARK: - 메뉴 액션 핸들러

    @objc private func switchToSimulatorTab() {
        webView.evaluateJavaScript("window.switchMainTab && window.switchMainTab('simulator')")
    }

    @objc private func switchToProfitTab() {
        webView.evaluateJavaScript("window.switchMainTab && window.switchMainTab('profit')")
    }

    @objc private func switchToLabTab() {
        webView.evaluateJavaScript("window.switchMainTab && window.switchMainTab('lab')")
    }

    @objc private func switchToGuideTab() {
        webView.evaluateJavaScript("window.switchMainTab && window.switchMainTab('guide')")
    }

    @objc private func reloadSimulator() {
        loadLocalSimulator()
    }

    @objc private func printSimulator() {
        let printInfo = NSPrintInfo.shared
        printInfo.horizontalPagination = .fit
        printInfo.verticalPagination = .automatic
        printInfo.isHorizontallyCentered = true

        let printOperation = webView.printOperation(with: printInfo)
        printOperation.showsPrintPanel = true
        printOperation.showsProgressPanel = true
        printOperation.runModal(for: window, delegate: nil, didRun: nil, contextInfo: nil)
    }

    @objc private func zoomIn() {
        webView.pageZoom = min(2.0, webView.pageZoom + 0.1)
    }

    @objc private func zoomOut() {
        webView.pageZoom = max(0.6, webView.pageZoom - 0.1)
    }

    @objc private func resetZoom() {
        webView.pageZoom = 1.0
    }

    private func showErrorAlert(message: String) {
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = "시뮬레이터 실행 오류"
        alert.informativeText = message
        alert.addButton(withTitle: "확인")
        alert.runModal()
    }
}

// MARK: - 앱 진입점

MainActor.assumeIsolated {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    let delegate = AppDelegate()
    app.delegate = delegate
    app.run()
}
