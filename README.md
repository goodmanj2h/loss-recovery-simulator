# 손실복구 시뮬레이터 (Loss Recovery Simulator)

주식 투자 시 **초기 원금과 손실률(또는 손실금액)**을 입력하면 본전 회복에 필요한 상승률·금액과 물타기·적립식 로드맵·손절 vs 존버 전략을 직관적으로 계산해 주는 **100% 오프라인·무통신 보안 시뮬레이터**입니다.

- **모바일/웹 무료 접속 주소 (PWA)**: `https://goodmanj2h.github.io/loss-recovery-simulator/`

---

## 📱 아이폰 · 안드로이드 무료 앱 설치 방법

### iPhone / iPad (Safari)
1. Safari로 위 배포 주소(`https://goodmanj2h.github.io/loss-recovery-simulator/`)에 접속합니다.
2. 하단 **공유(□↑)** 버튼을 누른 뒤 **'홈 화면에 추가'**를 선택합니다.
3. 홈 화면에 생성된 아이콘으로 실행하면 인터넷 없이(오프라인)도 일반 앱처럼 바로 작동합니다.

### Android (Chrome / 삼성 인터넷)
1. Chrome으로 위 배포 주소에 접속합니다.
2. 오른쪽 위 메뉴(⋮) → **'앱 설치'** 또는 **'홈 화면에 추가'**를 선택합니다.
3. 앱 서랍에 정식 PWA 앱으로 설치되어 오프라인에서도 실행됩니다.

---

## 🛡️ 안심 보안 설계 (Zero-Network & AES-256-GCM)

- **외부 서버 통신 0건**: 엄격한 `Content-Security-Policy (connect-src 'none')` 적용으로 입력한 원금·손실률·종목 데이터가 외부로 전송될 수 없습니다.
- **로컬 암호화 보관**: 저장하는 시나리오는 각 기기의 표준 암호화 엔진(**Web Crypto API AES-256-GCM** / macOS **Apple CryptoKit** / Windows **DPAPI + AES-256-GCM**)으로 사용자 기기 내부에만 안전하게 저장됩니다.
- **개인정보·트래커 일체 없음**: 회원가입, 광고 SDK, 방문 통계, 쿠키 추적이 전혀 없습니다.
