import Cocoa

/// macOS 앱 번들용 고해상도(1024×1024) 앱 아이콘 PNG를 생성하는 스크립트입니다.
/// - 손익 비대칭성의 핵심 상징인 '1:1 대칭 점선'과 '급격히 치솟는 J-Curve 복구 곡선'을
///   다크 슬레이트(#0f172a) Squircle 배경 위에 벡터 그래픽으로 정교하게 그립니다.

guard CommandLine.arguments.count >= 2 else {
    fputs("사용법: swift generate_icon.swift <출력_PNG_경로>\n", stderr)
    exit(1)
}

let outputPath = CommandLine.arguments[1]
let size = 1024

// 1024×1024 투명 배경 비트맵 캔버스 생성
guard let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: size,
    pixelsHigh: size,
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
) else {
    fputs("비트맵 이미지 생성에 실패했습니다.\n", stderr)
    exit(1)
}

guard let graphicsContext = NSGraphicsContext(bitmapImageRep: rep) else {
    fputs("그래픽 컨텍스트 초기화에 실패했습니다.\n", stderr)
    exit(1)
}

NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = graphicsContext
let ctx = graphicsContext.cgContext

let canvasRect = CGRect(x: 0, y: 0, width: size, height: size)
ctx.clear(canvasRect)

// 1. macOS 스타일 둥근 사각형(Squircle 근사) 클리핑 영역 및 배경 그라데이션
let iconInset: CGFloat = 44
let iconRect = canvasRect.insetBy(dx: iconInset, dy: iconInset)
let cornerRadius: CGFloat = 216
let bgPath = CGPath(
    roundedRect: iconRect,
    cornerWidth: cornerRadius,
    cornerHeight: cornerRadius,
    transform: nil
)

ctx.saveGState()
ctx.addPath(bgPath)
ctx.clip()

let colorSpace = CGColorSpaceCreateDeviceRGB()
let bgColors = [
    CGColor(red: 15.0 / 255.0, green: 23.0 / 255.0, blue: 42.0 / 255.0, alpha: 1.0), // #0f172a
    CGColor(red: 30.0 / 255.0, green: 41.0 / 255.0, blue: 59.0 / 255.0, alpha: 1.0)  // #1e293b
] as CFArray
if let bgGradient = CGGradient(colorsSpace: colorSpace, colors: bgColors, locations: [0.0, 1.0]) {
    ctx.drawLinearGradient(
        bgGradient,
        start: CGPoint(x: iconRect.minX, y: iconRect.maxY),
        end: CGPoint(x: iconRect.maxX, y: iconRect.minY),
        options: []
    )
}

// 우상단 은은한 로즈 빛 장식 글로우
let glowColors = [
    CGColor(red: 225.0 / 255.0, green: 29.0 / 255.0, blue: 72.0 / 255.0, alpha: 0.28),
    CGColor(red: 225.0 / 255.0, green: 29.0 / 255.0, blue: 72.0 / 255.0, alpha: 0.0)
] as CFArray
if let glowGradient = CGGradient(colorsSpace: colorSpace, colors: glowColors, locations: [0.0, 1.0]) {
    ctx.drawRadialGradient(
        glowGradient,
        startCenter: CGPoint(x: 780, y: 760),
        startRadius: 20,
        endCenter: CGPoint(x: 780, y: 760),
        endRadius: 460,
        options: []
    )
}

// 2. 차트 기준 좌표 계산 (여백 안쪽에 그리드와 곡선 배치)
let chartLeft: CGFloat = 175
let chartRight: CGFloat = 845
let chartBottom: CGFloat = 210
let chartTop: CGFloat = 815

// 은은한 수평 가이드라인 3개
ctx.setStrokeColor(CGColor(red: 148.0 / 255.0, green: 163.0 / 255.0, blue: 184.0 / 255.0, alpha: 0.14))
ctx.setLineWidth(3)
for i in 0...2 {
    let y = chartBottom + CGFloat(i) * (chartTop - chartBottom) * 0.45
    ctx.move(to: CGPoint(x: chartLeft, y: y))
    ctx.addLine(to: CGPoint(x: chartRight, y: y))
}
ctx.strokePath()

// 3. 1:1 대칭 기준선 (점선)
ctx.saveGState()
ctx.setStrokeColor(CGColor(red: 148.0 / 255.0, green: 163.0 / 255.0, blue: 184.0 / 255.0, alpha: 0.55))
ctx.setLineWidth(10)
ctx.setLineCap(.round)
ctx.setLineDash(phase: 0, lengths: [18, 22])
ctx.move(to: CGPoint(x: chartLeft, y: chartBottom))
ctx.addLine(to: CGPoint(x: chartRight, y: chartBottom + 260))
ctx.strokePath()
ctx.restoreGState()

// 4. 손익 비대칭 J-Curve 곡선 좌표 생성
//    실제 수학 공식과 시각적 균형을 결합해 완만하다가 후반에 수직 상승하는 형태를 그립니다.
let curvePoints: [CGPoint] = stride(from: 0.0, through: 1.0, by: 0.025).map { t in
    let x = chartLeft + CGFloat(t) * (chartRight - chartLeft)
    // 지수/유리함수 혼합 곡선: 초반엔 낮고 후반(t > 0.5)에 급격히 치솟음
    let normalizedY = pow(t, 2.8)
    let y = chartBottom + CGFloat(normalizedY) * (chartTop - chartBottom)
    return CGPoint(x: x, y: y)
}

// 곡선 아래 반투명 그라데이션 채우기
let fillPath = CGMutablePath()
fillPath.move(to: CGPoint(x: chartLeft, y: chartBottom))
for pt in curvePoints {
    fillPath.addLine(to: pt)
}
fillPath.addLine(to: CGPoint(x: chartRight, y: chartBottom))
fillPath.closeSubpath()

ctx.saveGState()
ctx.addPath(fillPath)
ctx.clip()
let fillColors = [
    CGColor(red: 225.0 / 255.0, green: 29.0 / 255.0, blue: 72.0 / 255.0, alpha: 0.42),
    CGColor(red: 225.0 / 255.0, green: 29.0 / 255.0, blue: 72.0 / 255.0, alpha: 0.02)
] as CFArray
if let areaGradient = CGGradient(colorsSpace: colorSpace, colors: fillColors, locations: [0.0, 1.0]) {
    ctx.drawLinearGradient(
        areaGradient,
        start: CGPoint(x: 0, y: chartTop),
        end: CGPoint(x: 0, y: chartBottom),
        options: []
    )
}
ctx.restoreGState()

// 곡선 스트로크 (에메랄드 -> 앰버 -> 로즈 그라데이션을 strokePath 클리핑으로 적용)
let strokePath = CGMutablePath()
if let first = curvePoints.first {
    strokePath.move(to: first)
    for pt in curvePoints.dropFirst() {
        strokePath.addLine(to: pt)
    }
}

ctx.saveGState()
ctx.addPath(strokePath)
ctx.setLineWidth(30)
ctx.setLineCap(.round)
ctx.setLineJoin(.round)
ctx.replacePathWithStrokedPath()
ctx.clip()

let lineColors = [
    CGColor(red: 16.0 / 255.0, green: 185.0 / 255.0, blue: 129.0 / 255.0, alpha: 1.0), // #10b981 에메랄드
    CGColor(red: 245.0 / 255.0, green: 158.0 / 255.0, blue: 11.0 / 255.0, alpha: 1.0), // #f59e0b 앰버
    CGColor(red: 244.0 / 255.0, green: 63.0 / 255.0, blue: 94.0 / 255.0, alpha: 1.0)   // #f43f5e 로즈
] as CFArray
if let lineGradient = CGGradient(colorsSpace: colorSpace, colors: lineColors, locations: [0.0, 0.48, 1.0]) {
    ctx.drawLinearGradient(
        lineGradient,
        start: CGPoint(x: chartLeft, y: chartBottom),
        end: CGPoint(x: chartRight, y: chartTop),
        options: []
    )
}
ctx.restoreGState()

// 5. 임계점(-50% 부근)과 정점(-95% 부근)에 흰색 원형 마커 강조
let highlightPoints = [
    curvePoints[Int(Double(curvePoints.count - 1) * 0.55)],
    curvePoints.last!
]
for (index, pt) in highlightPoints.enumerated() {
    let radius: CGFloat = index == 1 ? 30 : 22
    let markerRect = CGRect(x: pt.x - radius, y: pt.y - radius, width: radius * 2, height: radius * 2)
    ctx.setFillColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0))
    ctx.fillEllipse(in: markerRect)
    ctx.setStrokeColor(
        index == 1
            ? CGColor(red: 244.0 / 255.0, green: 63.0 / 255.0, blue: 94.0 / 255.0, alpha: 1.0)
            : CGColor(red: 245.0 / 255.0, green: 158.0 / 255.0, blue: 11.0 / 255.0, alpha: 1.0)
    )
    ctx.setLineWidth(11)
    ctx.strokeEllipse(in: markerRect)
}

ctx.restoreGState()

// 6. 아이콘 외곽 테두리 하이라이트
ctx.addPath(bgPath)
ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.14))
ctx.setLineWidth(6)
ctx.strokePath()

NSGraphicsContext.restoreGraphicsState()

// PNG 파일로 디스크에 저장
guard let pngData = rep.representation(using: .png, properties: [:]) else {
    fputs("PNG 인코딩에 실패했습니다.\n", stderr)
    exit(1)
}

do {
    try pngData.write(to: URL(fileURLWithPath: outputPath))
} catch {
    fputs("PNG 저장 실패: \(error.localizedDescription)\n", stderr)
    exit(1)
}
