#!/bin/bash
# ==============================================================================
# 손실복구 시뮬레이터 v2.1 멀티플랫폼 공용 빌드 스크립트
# - 1) 프리미엄 1024px 아이콘 -> macOS Squircle .icns 변환
# - 2) arm64(Apple Silicon) + x86_64(Intel) Universal Binary 컴파일 (lipo)
# - 3) Zero-Network 오프라인 리소스 번들링 + PWA(dist/web/) + Windows(desktop-win/web/) 동기화
# - 4) 타 MacBook 배포용 .dmg 디스크 이미지 생성 (dist/macos/)
# ==============================================================================
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_NAME="Rebound"
VERSION="4.8"
EXECUTABLE_NAME="LossRecoverySimulator"
APP_BUNDLE="$PROJECT_DIR/${APP_NAME}.app"
CONTENTS_DIR="$APP_BUNDLE/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"

DIST_MACOS_DIR="$PROJECT_DIR/dist/macos"
DIST_WEB_DIR="$PROJECT_DIR/dist/web"
WIN_WEB_DIR="$PROJECT_DIR/desktop-win/web"
DMG_PATH="$DIST_MACOS_DIR/Rebound_v${VERSION}_macOS_Universal.dmg"

TMP_DIR="$(mktemp -d)"
cleanup() {
    rm -rf "$TMP_DIR"
}
trap cleanup EXIT

echo "1/6 프리미엄 앱 아이콘(.icns) 생성 중..."
SQUIRCLE_PNG="$TMP_DIR/icon_squircle_1024.png"
ICONSET_DIR="$TMP_DIR/AppIcon.iconset"
mkdir -p "$ICONSET_DIR"

swift "$PROJECT_DIR/src/apply_squircle.swift" \
    "$PROJECT_DIR/assets/AppIcon_1024.png" \
    "$SQUIRCLE_PNG"

sips -z 16 16     "$SQUIRCLE_PNG" --out "$ICONSET_DIR/icon_16x16.png" >/dev/null
sips -z 32 32     "$SQUIRCLE_PNG" --out "$ICONSET_DIR/icon_16x16@2x.png" >/dev/null
sips -z 32 32     "$SQUIRCLE_PNG" --out "$ICONSET_DIR/icon_32x32.png" >/dev/null
sips -z 64 64     "$SQUIRCLE_PNG" --out "$ICONSET_DIR/icon_32x32@2x.png" >/dev/null
sips -z 128 128   "$SQUIRCLE_PNG" --out "$ICONSET_DIR/icon_128x128.png" >/dev/null
sips -z 256 256   "$SQUIRCLE_PNG" --out "$ICONSET_DIR/icon_128x128@2x.png" >/dev/null
sips -z 256 256   "$SQUIRCLE_PNG" --out "$ICONSET_DIR/icon_256x256.png" >/dev/null
sips -z 512 512   "$SQUIRCLE_PNG" --out "$ICONSET_DIR/icon_256x256@2x.png" >/dev/null
sips -z 512 512   "$SQUIRCLE_PNG" --out "$ICONSET_DIR/icon_512x512.png" >/dev/null
cp "$SQUIRCLE_PNG" "$ICONSET_DIR/icon_512x512@2x.png"

ICNS_PATH="$TMP_DIR/AppIcon.icns"
iconutil -c icns "$ICONSET_DIR" -o "$ICNS_PATH"

echo "2/6 Universal Binary (Apple Silicon arm64 + Intel x86_64) 컴파일 중..."
# iCloud Desktop 동기화로 인한 FinderInfo/FileProvider 속성 오염을 막기 위해
# 임시 로컬 디렉토리(TMP_DIR) 안에서 .app 조립, 서명, 검증, .dmg 생성을 모두 수행합니다.
STAGE_APP="$TMP_DIR/${APP_NAME}.app"
STAGE_CONTENTS="$STAGE_APP/Contents"
STAGE_MACOS="$STAGE_CONTENTS/MacOS"
STAGE_RESOURCES="$STAGE_CONTENTS/Resources"
mkdir -p "$STAGE_MACOS" "$STAGE_RESOURCES"

BIN_ARM64="$TMP_DIR/${EXECUTABLE_NAME}_arm64"
BIN_X86_64="$TMP_DIR/${EXECUTABLE_NAME}_x86_64"

swiftc -O \
    -target arm64-apple-macosx13.0 \
    -framework Cocoa \
    -framework WebKit \
    -framework CryptoKit \
    -framework LocalAuthentication \
    "$PROJECT_DIR/src/main.swift" \
    -o "$BIN_ARM64"

swiftc -O \
    -target x86_64-apple-macosx13.0 \
    -framework Cocoa \
    -framework WebKit \
    -framework CryptoKit \
    -framework LocalAuthentication \
    "$PROJECT_DIR/src/main.swift" \
    -o "$BIN_X86_64"

lipo -create "$BIN_ARM64" "$BIN_X86_64" -output "$STAGE_MACOS/$EXECUTABLE_NAME"

echo "3/6 macOS 번들 리소스 복사 중..."
cp -X "$PROJECT_DIR/src/Info.plist" "$STAGE_CONTENTS/Info.plist"
cp -X "$ICNS_PATH" "$STAGE_RESOURCES/AppIcon.icns"
cp -X "$PROJECT_DIR/resources/index.html" "$STAGE_RESOURCES/index.html"
cp -X "$PROJECT_DIR/resources/app.js" "$STAGE_RESOURCES/app.js"
cp -X "$PROJECT_DIR/resources/sync.js" "$STAGE_RESOURCES/sync.js"
cp -X "$PROJECT_DIR/resources/guide.html" "$STAGE_RESOURCES/guide.html"
cp -X "$PROJECT_DIR/resources/manifest.json" "$STAGE_RESOURCES/manifest.json"
cp -X "$PROJECT_DIR/resources/service-worker.js" "$STAGE_RESOURCES/service-worker.js"
cp -XR "$PROJECT_DIR/resources/icons" "$STAGE_RESOURCES/icons"
cp -XR "$PROJECT_DIR/resources/vendor" "$STAGE_RESOURCES/vendor"
find "$STAGE_APP" -name ".DS_Store" -delete

echo "4/6 확장 속성 정리 및 코드 서명(ad-hoc) 검증 중..."
xattr -cr "$STAGE_APP"
codesign --force --deep --sign - "$STAGE_APP"
codesign --verify --deep --strict "$STAGE_APP"

echo "5/6 공용 PWA(dist/web/) 및 Windows 웹 리소스(desktop-win/web/) 동기화 중..."
rm -rf "$DIST_WEB_DIR" "$WIN_WEB_DIR"
mkdir -p "$DIST_WEB_DIR" "$WIN_WEB_DIR"
cp -XR "$PROJECT_DIR/resources/." "$DIST_WEB_DIR/"
cp -XR "$PROJECT_DIR/resources/." "$WIN_WEB_DIR/"
find "$DIST_WEB_DIR" "$WIN_WEB_DIR" -name ".DS_Store" -delete

echo "6/6 타 MacBook 배포용 Universal .dmg 이미지 및 로컬 .app 생성 중..."
mkdir -p "$DIST_MACOS_DIR"
DMG_STAGE="$TMP_DIR/dmg_stage"
mkdir -p "$DMG_STAGE"
cp -a "$STAGE_APP" "$DMG_STAGE/"
ln -s /Applications "$DMG_STAGE/Applications"

cat <<'EOF' > "$DMG_STAGE/처음_실행_및_보안안내.txt"
[Rebound v4.8 설치 및 보안 안내]

1. 설치 방법
   - 'Rebound.app'을 'Applications' 폴더로 끌어다 놓으세요.

2. 다른 MacBook에서 처음 실행할 때 경고가 뜨는 경우
   - Apple 유료 공증 인증서 없이 개인 배포된 앱은 macOS Gatekeeper가 최초 1회 확인을 요청할 수 있습니다.
   - 방법 A: 앱 아이콘을 우클릭(Control+클릭) -> [열기] 선택 -> [열기] 클릭
   - 방법 B: [시스템 설정] -> [개인정보 보호 및 보안] -> 하단 '확인 없이 열기' 클릭

3. 안심 보안 설계 (Zero-Knowledge E2EE)
   - 보유 종목과 시나리오는 Apple CryptoKit AES-256-GCM으로 내 Mac에만 암호화 보관되며,
     클라우드 동기화 시에도 기기 내 PBKDF2 + AES-256-GCM 암호문만 전송됩니다.
EOF

rm -f "$DMG_PATH"
hdiutil create \
    -volname "Rebound v${VERSION}" \
    -srcfolder "$DMG_STAGE" \
    -ov -format UDZO \
    "$DMG_PATH" >/dev/null

rm -rf "$APP_BUNDLE"
cp -a "$STAGE_APP" "$APP_BUNDLE"
xattr -d com.apple.FinderInfo "$APP_BUNDLE" 2>/dev/null || true

echo ""
echo "✅ macOS Universal .app: $APP_BUNDLE"
echo "✅ macOS Universal .dmg: $DMG_PATH"
echo "✅ 4대 플랫폼 공용 PWA: $DIST_WEB_DIR"
