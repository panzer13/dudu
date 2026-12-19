import QuartzCore
import SwiftUI

/// Sample the page layers outside layout. The animation's target can already be 1 while the chat is offscreen.
struct PagePositionProbe: UIViewRepresentable {
    let metrics: PageTransitionMetrics
    let isChat: Bool

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        if isChat { metrics.chat = view } else { metrics.board = view }
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {}
}

/// Let the prepared page finish its layout before starting its horizontal animation.
@MainActor
final class PagePresentationFrame: NSObject {
    private var displayLink: CADisplayLink?
    private var action: (() -> Void)?

    func afterLayout(_ action: @escaping () -> Void) {
        cancel()
        self.action = action
        let link = CADisplayLink(target: self, selector: #selector(present))
        displayLink = link
        link.add(to: .main, forMode: .common)
    }

    func cancel() {
        displayLink?.invalidate()
        displayLink = nil
        action = nil
    }

    @objc private func present() {
        let callback = action
        cancel()
        callback?()
    }
}

/// Samples only an active page transition. Display-link gaps are diagnostics, not rendered-frame measurements.
@MainActor
final class PageTransitionMetrics: NSObject {
    fileprivate weak var board: UIView?
    fileprivate weak var chat: UIView?
    private var lastTouchSample: TimeInterval = 0

    func pageGeometry(onTouch: Bool) -> [String: Double]? {
        if onTouch {
            let now = CACurrentMediaTime()
            guard now - lastTouchSample >= 0.4 else { return nil }
            lastTouchSample = now
        }
        var values: [String: Double] = [:]
        for (name, page) in [("board", board), ("chat", chat)] {
            guard let page, let window = page.window else { continue }
            let frame: CGRect
            if let layer = page.layer.presentation(), let root = window.layer.presentation() {
                frame = layer.convert(layer.bounds, to: root)
            } else {
                frame = page.convert(page.bounds, to: window)
            }
            values[name + "X"] = frame.minX
            values[name + "Width"] = frame.width
        }
        return values
    }

    private var displayLink: CADisplayLink?
    private var direction = ""
    private var requestID: UUID?
    private var readProgress: (() -> CGFloat)?
    private var startedAt: TimeInterval = 0
    private var previousTimestamp: TimeInterval?
    private var firstInterval: TimeInterval = 0
    private var longestInterval: TimeInterval = 0
    private var longestAt: TimeInterval = 0
    private var previousProgress: CGFloat?
    private var maxReverseProgress: CGFloat = 0
    private var reverseFrameCount = 0
    private var finalProgress: CGFloat?
    private var frameCount = 0
    private var lateFrameCount = 0

    func start(direction: String, requestID: UUID? = nil, progress: (() -> CGFloat)? = nil) {
        finish()
        self.direction = direction
        self.requestID = requestID
        readProgress = progress
        startedAt = CACurrentMediaTime()
        previousTimestamp = nil
        firstInterval = 0
        longestInterval = 0
        longestAt = 0
        frameCount = 0
        lateFrameCount = 0
        previousProgress = progress?()
        maxReverseProgress = 0
        reverseFrameCount = 0
        finalProgress = previousProgress
        let link = CADisplayLink(target: self, selector: #selector(sample(_:)))
        displayLink = link
        link.add(to: .main, forMode: .common)
    }

    func finish() {
        guard displayLink != nil else { return }
        DuduLog.record(
            "board.transition.frames", requestId: requestID?.uuidString,
            elapsedMs: (CACurrentMediaTime() - startedAt) * 1_000,
            counts: ["frameCount": frameCount, "lateFrameCount": lateFrameCount, "reverseFrameCount": reverseFrameCount],
            geometry: ["firstFrameMs": firstInterval * 1_000, "longestFrameMs": longestInterval * 1_000,
                       "longestFrameAtMs": longestAt * 1_000, "maxReverseProgress": maxReverseProgress,
                       "finalProgress": finalProgress ?? 0],
            state: direction
        )
        cancel()
    }

    func cancel() {
        displayLink?.invalidate()
        displayLink = nil
        readProgress = nil
    }

    @objc private func sample(_ link: CADisplayLink) {
        frameCount += 1
        let interval = previousTimestamp.map { link.timestamp - $0 }
            ?? max(0, CACurrentMediaTime() - startedAt)
        if previousTimestamp == nil { firstInterval = interval }
        if interval > longestInterval {
            longestInterval = interval
            longestAt = CACurrentMediaTime() - startedAt
        }
        let expected = link.targetTimestamp - link.timestamp
        if expected > 0, interval > expected * 1.5 { lateFrameCount += 1 }
        previousTimestamp = link.timestamp
        if let progress = readProgress?() {
            let movement = (progress - (previousProgress ?? progress)) * (direction == "enter" ? 1 : -1)
            if movement < -0.0001 {
                reverseFrameCount += 1
                maxReverseProgress = max(maxReverseProgress, -movement)
            }
            previousProgress = progress
            finalProgress = progress
        }
    }
}
