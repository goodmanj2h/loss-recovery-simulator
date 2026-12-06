import Cocoa

/// 1024×1024 풀블리드(네모) 원본 아이콘 이미지를 받아
/// macOS Dock 규격에 맞는 둥근 사각형(Squircle 근사 + 미세 그림자 + 유리 테두리)으로
/// 변환해 투명 배경 PNG로 저장하는 스크립트입니다.
///
/// 사용법: swift apply_squircle.swift <원본_PNG> <출력_PNG>

guard CommandLine.arguments.count >= 3 else {
    fputs("사용법: swift apply_squircle.swift <원본_PNG> <출력_PNG>\n", stderr)
    exit(1)
}

let inputPath = CommandLine.arguments[1]
let outputPath = CommandLine.arguments[2]

guard let sourceImage = NSImage(contentsOfFile: inputPath),
      let cgSource = sourceImage.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    fputs("원본 아이콘 이미지를 불러올 수 없습니다: \(inputPath)\n", stderr)
    exit(1)
}

let size = 1024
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
    fputs("비트맵 생성 실패\n", stderr)
    exit(1)
}

guard let graphicsContext = NSGraphicsContext(bitmapImageRep: rep) else {
    fputs("그래픽 컨텍스트 생성 실패\n", stderr)
    exit(1)
}

NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = graphicsContext
let ctx = graphicsContext.cgContext

let canvasRect = CGRect(x: 0, y: 0, width: size, height: size)
ctx.clear(canvasRect)

// macOS Big Sur~최근 버전 표준 앱 아이콘 여백(약 9%) 및 모서리 곡률 적용
let inset: CGFloat = 92
let iconRect = canvasRect.insetBy(dx: inset, dy: inset)
let cornerRadius: CGFloat = iconRect.width * 0.2237
let squirclePath = CGPath(
    roundedRect: iconRect,
    cornerWidth: cornerRadius,
    cornerHeight: cornerRadius,
    transform: nil
)

// 1. 외곽 미세 드롭 섀도우 (Dock 위에서 입체감 부여)
ctx.saveGState()
ctx.setShadow(
    offset: CGSize(width: 0, height: -14),
    blur: 28,
    color: CGColor(red: 0.0, green: 0.0, blue: 0.0, alpha: 0.42)
)
ctx.setFillColor(CGColor(red: 11.0 / 255.0, green: 18.0 / 255.0, blue: 33.0 / 255.0, alpha: 1.0))
ctx.addPath(squirclePath)
ctx.fillPath()
ctx.restoreGState()

// 2. Squircle 영역 안에 고해상도 원본 이미지 그리기
ctx.saveGState()
ctx.addPath(squirclePath)
ctx.clip()
ctx.interpolationQuality = .high
ctx.draw(cgSource, in: iconRect)
ctx.restoreGState()

// 3. 상단/외곽 은은한 유리 테두리 하이라이트 (Apple 스타일 마감)
ctx.saveGState()
ctx.addPath(squirclePath)
ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.18))
ctx.setLineWidth(4.0)
ctx.strokePath()
ctx.restoreGState()

NSGraphicsContext.restoreGraphicsState()

guard let pngData = rep.representation(using: .png, properties: [:]) else {
    fputs("PNG 인코딩 실패\n", stderr)
    exit(1)
}

do {
    try pngData.write(to: URL(fileURLWithPath: outputPath))
} catch {
    fputs("PNG 저장 실패: \(error.localizedDescription)\n", stderr)
    exit(1)
}
