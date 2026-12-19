import SwiftUI
import UIKit

// iOS 17 support (owner, 2026-12-09: 「ios17 兼容」). iOS 18 introduced `onScrollGeometryChange`, `onScrollPhaseChange`, `onScrollVisibilityChange`, `UIGestureRecognizerRepresentable`,
// `Tab`, `defaultScrollAnchor(_:for:)` and `presentationSizing`. This file holds what iOS 17 uses in their place. iOS 18 and later keep calling SwiftUI's own modifiers exactly as before: every
// helper here chooses between the two and the iOS 18 side is the original call. The glass is not part of it: it is gated on iOS 26 and iOS 17 takes the same fallback as iOS 18 to 25.

enum DuduCompat {
    /// True on iOS 17. A DEBUG simulator build launched with `-dudu-legacy-paths` makes a newer system take the same paths, which is how they are looked at without an iOS 17 runtime.
    static let usesLegacyPaths: Bool = {
        if #unavailable(iOS 18.0) { return true }
        #if DEBUG && targetEnvironment(simulator)
        return ProcessInfo.processInfo.arguments.contains("-dudu-legacy-paths")
        #else
        return false
        #endif
    }()
}

// MARK: - Plain values for what SwiftUI's scroll types say

/// `ScrollPhase` of iOS 18, as a value of our own.
enum ChatScrollPhase: Equatable {
    case idle, tracking, interacting, decelerating, animating
}

/// `ScrollGeometry` of iOS 18, as a value of our own: the same fields the history reads, measured the same way (offset and insets as `UIScrollView` has them, the frame whole).
struct ChatScrollMetrics: Equatable {
    var contentSize: CGSize
    var contentOffset: CGPoint
    var containerSize: CGSize
    var contentInsets: UIEdgeInsets
    var visibleRect: CGRect

    @available(iOS 18.0, *)
    init(_ geometry: ScrollGeometry) {
        contentSize = geometry.contentSize
        contentOffset = geometry.contentOffset
        containerSize = geometry.containerSize
        contentInsets = UIEdgeInsets(
            top: geometry.contentInsets.top, left: geometry.contentInsets.leading,
            bottom: geometry.contentInsets.bottom, right: geometry.contentInsets.trailing
        )
        visibleRect = geometry.visibleRect
    }

    init(_ scroll: UIScrollView) {
        let inset = scroll.adjustedContentInset
        let offset = scroll.contentOffset
        let size = scroll.bounds.size
        contentSize = scroll.contentSize
        contentOffset = offset
        containerSize = size
        contentInsets = inset
        visibleRect = CGRect(
            x: offset.x + inset.left, y: offset.y + inset.top,
            width: size.width - inset.left - inset.right, height: size.height - inset.top - inset.bottom
        )
    }
}

@available(iOS 18.0, *)
extension ChatScrollPhase {
    init(_ phase: ScrollPhase) {
        switch phase {
        case .idle: self = .idle
        case .tracking: self = .tracking
        case .interacting: self = .interacting
        case .decelerating: self = .decelerating
        case .animating: self = .animating
        // A phase a later system adds: neither the end of a drag nor the start of one.
        @unknown default: self = .tracking
        }
    }
}

// MARK: - The modifiers the history, the older-page trigger and the board call

extension View {
    /// `onScrollGeometryChange` on iOS 18; on iOS 17 the same values read from the scroll view by `hub`.
    func onChatScrollGeometryChange<T: Equatable>(
        hub: LegacyScrollHub, key: String, for type: T.Type,
        of transform: @escaping (ChatScrollMetrics) -> T, action: @escaping (T, T) -> Void
    ) -> some View {
        modifier(ChatScrollGeometryModifier(hub: hub, key: key, transform: transform, action: action))
    }

    /// `onScrollPhaseChange` on iOS 18; on iOS 17 the phases of the scroll view's own pan gesture, told by `hub`.
    func onChatScrollPhaseChange(
        hub: LegacyScrollHub, key: String,
        _ action: @escaping (ChatScrollPhase, ChatScrollPhase, ChatScrollMetrics) -> Void
    ) -> some View {
        modifier(ChatScrollPhaseModifier(hub: hub, key: key, action: action))
    }

    /// Inside a scroll view's content: tells `hub` which scroll view to read (iOS 17 only). The history needs none, its collection view is found by `ChatReadingPosition`.
    @ViewBuilder
    func chatLegacyScrollProbe(_ hub: LegacyScrollHub) -> some View {
        if DuduCompat.usesLegacyPaths {
            background(LegacyScrollProbe(hub: hub))
        } else {
            self
        }
    }

    /// The row that asks for more when it comes into view (iOS 18: 10 % of it visible; iOS 17: when its lazy container builds it).
    @ViewBuilder
    func onChatSentinelVisible(perform action: @escaping () -> Void) -> some View {
        if #available(iOS 18.0, *), !DuduCompat.usesLegacyPaths {
            onScrollVisibilityChange(threshold: 0.1) { visible in
                if visible { action() }
            }
        } else {
            onAppear(perform: action)
        }
    }
}

private struct ChatScrollGeometryModifier<T: Equatable>: ViewModifier {
    let hub: LegacyScrollHub
    let key: String
    let transform: (ChatScrollMetrics) -> T
    let action: (T, T) -> Void

    @ViewBuilder
    func body(content: Content) -> some View {
        if #available(iOS 18.0, *), !DuduCompat.usesLegacyPaths {
            content.onScrollGeometryChange(for: T.self) { transform(ChatScrollMetrics($0)) } action: { action($0, $1) }
        } else {
            content.background(LegacyScrollRegistration(hub: hub, key: key) { $0.setGeometry(key: key, transform: transform, action: action) }.accessibilityHidden(true).allowsHitTesting(false))
        }
    }
}

private struct ChatScrollPhaseModifier: ViewModifier {
    let hub: LegacyScrollHub
    let key: String
    let action: (ChatScrollPhase, ChatScrollPhase, ChatScrollMetrics) -> Void

    @ViewBuilder
    func body(content: Content) -> some View {
        if #available(iOS 18.0, *), !DuduCompat.usesLegacyPaths {
            content.onScrollPhaseChange { old, new, context in
                action(ChatScrollPhase(old), ChatScrollPhase(new), ChatScrollMetrics(context.geometry))
            }
        } else {
            content.background(LegacyScrollRegistration(hub: hub, key: key) { $0.setPhase(key: key, action: action) }.accessibilityHidden(true).allowsHitTesting(false))
        }
    }
}

/// Puts the current closures of a modifier into the hub each time SwiftUI evaluates the view that holds it, so that a handler never reads state that has since been replaced.
private struct LegacyScrollRegistration: UIViewRepresentable {
    let hub: LegacyScrollHub
    let key: String
    let register: (LegacyScrollHub) -> Void

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        view.accessibilityElementsHidden = true
        return view
    }

    func updateUIView(_ view: UIView, context: Context) { register(hub) }
}

private struct LegacyScrollProbe: UIViewRepresentable {
    let hub: LegacyScrollHub

    func makeUIView(context: Context) -> Probe {
        let probe = Probe()
        probe.isUserInteractionEnabled = false
        probe.accessibilityElementsHidden = true
        probe.hub = hub
        return probe
    }

    func updateUIView(_ probe: Probe, context: Context) { probe.hub = hub }

    final class Probe: UIView {
        weak var hub: LegacyScrollHub?
        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard window != nil else { return }
            var ancestor = superview
            while let current = ancestor, !(current is UIScrollView) { ancestor = current.superview }
            if let scroll = ancestor as? UIScrollView { hub?.attach(scroll) }
        }
    }
}

// MARK: - The hub and the observer

/// What the handlers of one scroll view subscribe to. Owned by the view that has the scroll view; attached to the scroll view once it is found.
@MainActor
final class LegacyScrollHub {
    private var observer: LegacyScrollObserver?
    private var geometry: [String: any LegacyGeometryReceiving] = [:]
    private var phases: [String: LegacyPhaseSubscription] = [:]

    func currentMetrics() -> ChatScrollMetrics? { observer?.metrics }

    func attach(_ scroll: UIScrollView) {
        if let observer, observer.isObserving(scroll) { return }
        observer?.detach()
        let next = LegacyScrollObserver()
        next.onMetrics = { [weak self] metrics in
            guard let self else { return }
            for subscription in self.geometry.values { subscription.receive(metrics) }
        }
        next.onPhase = { [weak self] old, new, metrics in
            guard let self else { return }
            for subscription in self.phases.values { subscription.action(old, new, metrics) }
        }
        observer = next
        next.attach(scroll)
    }

    func setGeometry<T: Equatable>(key: String, transform: @escaping (ChatScrollMetrics) -> T, action: @escaping (T, T) -> Void) {
        if let existing = geometry[key] as? LegacyGeometrySubscription<T> {
            existing.transform = transform
            existing.action = action
            return
        }
        let subscription = LegacyGeometrySubscription(transform: transform, action: action)
        geometry[key] = subscription
        // Told the geometry as it is, as SwiftUI tells a handler of the first one; not from inside the view update that registered it.
        DispatchQueue.main.async { [weak self, weak subscription] in
            guard let metrics = self?.observer?.metrics else { return }
            subscription?.receive(metrics)
        }
    }

    func setPhase(key: String, action: @escaping (ChatScrollPhase, ChatScrollPhase, ChatScrollMetrics) -> Void) {
        if let existing = phases[key] {
            existing.action = action
        } else {
            phases[key] = LegacyPhaseSubscription(action: action)
        }
    }
}

@MainActor
private protocol LegacyGeometryReceiving: AnyObject {
    func receive(_ metrics: ChatScrollMetrics)
}

@MainActor
private final class LegacyGeometrySubscription<T: Equatable>: LegacyGeometryReceiving {
    var transform: (ChatScrollMetrics) -> T
    var action: (T, T) -> Void
    private var last: T?

    init(transform: @escaping (ChatScrollMetrics) -> T, action: @escaping (T, T) -> Void) {
        self.transform = transform
        self.action = action
    }

    func receive(_ metrics: ChatScrollMetrics) {
        let value = transform(metrics)
        if let last {
            guard last != value else { return }
            self.last = value
            action(last, value)
        } else {
            last = value
            action(value, value)
        }
    }
}

@MainActor
private final class LegacyPhaseSubscription {
    var action: (ChatScrollPhase, ChatScrollPhase, ChatScrollMetrics) -> Void
    init(action: @escaping (ChatScrollPhase, ChatScrollPhase, ChatScrollMetrics) -> Void) { self.action = action }
}

/// Reads a `UIScrollView` the way iOS 18's `onScrollGeometryChange` and `onScrollPhaseChange` do. The geometry is its offset, size and insets, read whenever one changes (and for a second after the keyboard
/// moves: the adjusted inset has no notification of its own). The phase comes from its own pan gesture: a drag is `interacting`, what follows a release is `decelerating` until the scroll view says it has stopped,
/// There is no `animating`: UIKit does not say when something other than the reader scrolls the view with an animation (the status bar's tap to the top), and guessing it from the offset took the
/// layout's own corrections for it and released the follow of a conversation that was opening (found in the simulator, 2026-12-09), so on iOS 17 such a scroll does not release the follow.
@MainActor
final class LegacyScrollObserver: NSObject {
    private weak var scroll: UIScrollView?
    private var observations: [NSKeyValueObservation] = []
    private var notifications: [NSObjectProtocol] = []
    private var last: ChatScrollMetrics?
    private(set) var phase: ChatScrollPhase = .idle
    private var link: CADisplayLink?
    private var settling = false
    /// Between the pan beginning and ending. `phase` stays `interacting` until the first tick after the release, so it cannot say whether the finger is back.
    private var fingerDown = false
    private var burstFrames = 0

    var onMetrics: ((ChatScrollMetrics) -> Void)?
    var onPhase: ((ChatScrollPhase, ChatScrollPhase, ChatScrollMetrics) -> Void)?

    var metrics: ChatScrollMetrics? {
        guard let scroll else { return nil }
        return ChatScrollMetrics(scroll)
    }

    func isObserving(_ other: UIScrollView) -> Bool { scroll === other }

    func attach(_ scroll: UIScrollView) {
        detach()
        self.scroll = scroll
        let changed: (UIScrollView) -> Void = { [weak self] _ in MainActor.assumeIsolated { self?.refresh() } }
        observations = [
            scroll.observe(\.contentOffset, options: [.new]) { scroll, _ in changed(scroll) },
            scroll.observe(\.contentSize, options: [.new]) { scroll, _ in changed(scroll) },
            scroll.observe(\.contentInset, options: [.new]) { scroll, _ in changed(scroll) },
            scroll.observe(\.bounds, options: [.new]) { scroll, _ in changed(scroll) },
        ]
        scroll.panGestureRecognizer.addTarget(self, action: #selector(panChanged(_:)))
        for name in [UIResponder.keyboardWillChangeFrameNotification, UIResponder.keyboardDidChangeFrameNotification, UIResponder.keyboardWillHideNotification] {
            notifications.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.keyboardMoved() }
            })
        }
        phase = .idle
        last = nil
        DispatchQueue.main.async { [weak self] in self?.refresh() }
    }

    func detach() {
        observations.forEach { $0.invalidate() }
        observations = []
        notifications.forEach { NotificationCenter.default.removeObserver($0) }
        notifications = []
        scroll?.panGestureRecognizer.removeTarget(self, action: #selector(panChanged(_:)))
        link?.invalidate()
        link = nil
        scroll = nil
    }

    // MARK: Geometry

    private func refresh() {
        guard let scroll else { return }
        #if DEBUG
        let began = CACurrentMediaTime()
        defer { noteCost(since: began) }
        #endif
        let current = ChatScrollMetrics(scroll)
        guard current != last else { return }
        last = current
        onMetrics?(current)
    }

    #if DEBUG
    /// What the observer costs the main thread (every call of `refresh`, the handlers it runs included), written when a scroll comes to rest: `chat.legacy.cost`.
    private var costCalls = 0
    private var costTotal: CFTimeInterval = 0
    private var costMax: CFTimeInterval = 0

    private func noteCost(since began: CFTimeInterval) {
        let spent = CACurrentMediaTime() - began
        costCalls += 1
        costTotal += spent
        costMax = max(costMax, spent)
    }

    private func recordCost() {
        guard costCalls > 0 else { return }
        DuduLog.record(
            "chat.legacy.cost", elapsedMs: costTotal * 1000,
            counts: ["calls": costCalls], geometry: ["maxMs": costMax * 1000, "meanUs": costTotal / Double(costCalls) * 1_000_000]
        )
        costCalls = 0
        costTotal = 0
        costMax = 0
    }
    #endif

    private func keyboardMoved() {
        burstFrames = 60
        startLink()
    }

    // MARK: Phase

    private func setPhase(_ next: ChatScrollPhase, metrics: ChatScrollMetrics? = nil) {
        guard next != phase, let current = metrics ?? self.metrics else { return }
        let old = phase
        phase = next
        onPhase?(old, next, current)
    }

    @objc private func panChanged(_ pan: UIPanGestureRecognizer) {
        switch pan.state {
        case .began:
            fingerDown = true
            settling = false
            setPhase(.interacting)
        case .ended, .cancelled, .failed:
            guard fingerDown else { return }
            fingerDown = false
            settling = true
            startLink()
        default:
            break
        }
    }

    // MARK: Ticks

    private func startLink() {
        guard link == nil else { return }
        let target = LegacyDisplayLinkTarget(self)
        let created = CADisplayLink(target: target, selector: #selector(LegacyDisplayLinkTarget.tick(_:)))
        created.add(to: .main, forMode: .common)
        link = created
    }

    fileprivate func tick() {
        guard let scroll else { link?.invalidate(); link = nil; return }
        refresh()
        if burstFrames > 0 { burstFrames -= 1 }
        if settling {
            if fingerDown {
                settling = false
            } else if scroll.isDecelerating {
                setPhase(.decelerating)
            } else if scroll.isTracking {
                setPhase(.tracking)
            } else {
                setPhase(.idle)
                settling = false
                #if DEBUG
                recordCost()
                #endif
            }
        }
        if !settling, burstFrames == 0 {
            link?.invalidate()
            link = nil
        }
    }
}

private final class LegacyDisplayLinkTarget: NSObject {
    private weak var observer: LegacyScrollObserver?

    init(_ observer: LegacyScrollObserver) { self.observer = observer }

    @objc func tick(_ link: CADisplayLink) {
        MainActor.assumeIsolated {
            guard let observer else { link.invalidate(); return }
            observer.tick()
        }
    }
}

// MARK: - A pan gesture on the row, for iOS 17

/// `UIGestureRecognizerRepresentable` is iOS 18. On iOS 17 the same pan recognizer, with the same delegate rules, is added to the scroll view the row is in and only takes a touch that starts inside the row
/// (`anchor`, the row's own frame), so a vertical drag is still the list's.
struct LegacyPanGesture<Rules: NSObject & UIGestureRecognizerDelegate>: UIViewRepresentable {
    let enabled: Bool
    let makeRules: () -> Rules
    let update: (Rules) -> Void
    let handle: (UIPanGestureRecognizer, Rules) -> Void

    func makeCoordinator() -> Host { Host(rules: makeRules(), handle: handle) }

    func makeUIView(context: Context) -> Anchor {
        let anchor = Anchor()
        anchor.isUserInteractionEnabled = false
        anchor.accessibilityElementsHidden = true
        anchor.host = context.coordinator
        context.coordinator.anchor = anchor
        return anchor
    }

    func updateUIView(_ anchor: Anchor, context: Context) {
        context.coordinator.handle = handle
        update(context.coordinator.rules)
        context.coordinator.pan.isEnabled = enabled
    }

    static func dismantleUIView(_ anchor: Anchor, coordinator: Host) { anchor.uninstall() }

    final class Host: NSObject, UIGestureRecognizerDelegate {
        let rules: Rules
        var handle: (UIPanGestureRecognizer, Rules) -> Void
        weak var anchor: UIView?
        let pan = UIPanGestureRecognizer()

        init(rules: Rules, handle: @escaping (UIPanGestureRecognizer, Rules) -> Void) {
            self.rules = rules
            self.handle = handle
            super.init()
            pan.maximumNumberOfTouches = 1
            pan.delaysTouchesBegan = false
            pan.delaysTouchesEnded = false
            pan.delegate = self
            pan.addTarget(self, action: #selector(fire(_:)))
        }

        @objc private func fire(_ recognizer: UIPanGestureRecognizer) { handle(recognizer, rules) }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            rules.gestureRecognizerShouldBegin?(gestureRecognizer) ?? true
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard let anchor, anchor.window != nil, anchor.bounds.contains(touch.location(in: anchor)) else { return false }
            return rules.gestureRecognizer?(gestureRecognizer, shouldReceive: touch) ?? true
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            rules.gestureRecognizer?(gestureRecognizer, shouldRecognizeSimultaneouslyWith: other) ?? false
        }
    }

    final class Anchor: UIView {
        weak var host: Host?
        private weak var installedOn: UIView?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard window != nil, let host else { uninstall(); return }
            var ancestor = superview
            while let current = ancestor, !(current is UIScrollView) { ancestor = current.superview }
            guard let scroll = ancestor, scroll !== installedOn else { return }
            uninstall()
            scroll.addGestureRecognizer(host.pan)
            installedOn = scroll
        }

        func uninstall() {
            if let host { installedOn?.removeGestureRecognizer(host.pan) }
            installedOn = nil
        }
    }
}

// MARK: - Small differences

/// iOS 18 anchors a scroll view's initial offset, the way it keeps its place when its size changes and its alignment separately; iOS 17 has one anchor for all of them.
struct LegacyScrollAnchor: ViewModifier {
    enum Roles { case initialAndAlignment, sizeChanges, initialAndSizeChanges }
    let anchor: UnitPoint?
    let roles: Roles

    @ViewBuilder
    func body(content: Content) -> some View {
        if #available(iOS 18.0, *), !DuduCompat.usesLegacyPaths {
            switch roles {
            case .initialAndAlignment:
                content.defaultScrollAnchor(anchor, for: .initialOffset).defaultScrollAnchor(anchor, for: .alignment)
            case .sizeChanges:
                content.defaultScrollAnchor(anchor, for: .sizeChanges)
            case .initialAndSizeChanges:
                content.defaultScrollAnchor(anchor, for: .initialOffset).defaultScrollAnchor(anchor, for: .sizeChanges)
            }
        } else {
            content.defaultScrollAnchor(anchor)
        }
    }
}

/// A sheet as tall as its content: `presentationSizing(.fitted)` on iOS 18, a detent of the measured height before.
struct FittedSheetSizing: ViewModifier {
    @State private var height: CGFloat = 0

    @ViewBuilder
    func body(content: Content) -> some View {
        if #available(iOS 18.0, *), !DuduCompat.usesLegacyPaths {
            content.presentationSizing(.fitted)
        } else {
            content
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
                .presentationDetents([height > 0 ? .height(height) : .medium])
        }
    }
}

/// `searchPresentationToolbarBehavior(.avoidHidingContent)` is iOS 17.1; iOS 17.0 keeps its own behaviour while the search is open.
struct AvoidHidingSearchContent: ViewModifier {
    @ViewBuilder
    func body(content: Content) -> some View {
        if #available(iOS 17.1, *) {
            content.searchPresentationToolbarBehavior(.avoidHidingContent)
        } else {
            content
        }
    }
}
