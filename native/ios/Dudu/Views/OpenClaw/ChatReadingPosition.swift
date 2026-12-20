// Copied from OpenClaw, apps/shared/OpenClawKit/Sources/OpenClawChatUI/ChatReadingPosition.swift at d595ba38e95b272c2f5f62bbcdd617c3b8fc602a
// (MIT License, Copyright (c) 2026 OpenClaw Foundation: licenses/openclaw.txt).
// Changed for Dudu:
// - a row is keyed by the history item's id (`cell(String)`; OpenClaw keys its own `ChatAssistantListCell`, whose key init is left out); `.turn` and `isTurnRealized` take that id.
// - `.rowTop(id)` holds a row's top at the top of the viewport (the 待办 card the owner asked for).
// - a jump of the offset to the top that no scroll of the reader's makes is put back, also while the reader's finger is down (`restore`, `offsetJumped`): SwiftUI's List does it inside its own
//   batch update when a turn ends (owner, 2026-11-24: the list went to the top while he read).
// - older history uses the idle gate and multiple visible anchors from OpenClaw 95e793359bbd, with Dudu's row padding and index lookup.
// - rows drawn over each other for more than 0.6 s once the finger and the fling are done are logged (`chat.layout.overlap`: which row, how many points, where in the list, cell and content heights, the blank given to the row, then `chat.layout.after` 1 s and 5 s later), diagnostics only (owner, 2026-11-24: an agent's message and his own drawn on top of each other; 2026-12-14: the cause is still unknown, so the log says which row and how it was sized).

import CoreGraphics
import Foundation
#if os(iOS)
import SwiftUI
import UIKit
#endif

/// A transcript List row the reading position can hold.
enum ChatReadingRowKey: Hashable {
    case cell(String)
    /// A run's answer: the live cell while it streams, then the final answer row replacing it.
    /// Finalization is a delete plus an insert, so only this shared key keeps the reader on it.
    case answer(String)
    case answerBlock(run: String, block: String)

    var answerRun: String? {
        if case let .answer(run) = self { return run }
        return nil
    }
}

/// The transcript scroller as the policy sees it, in content coordinates.
struct ChatReadingGeometry: Equatable {
    var offsetY: CGFloat
    var contentHeight: CGFloat
    var viewportHeight: CGFloat
    var insetTop: CGFloat
    var insetBottom: CGFloat

    var topOffset: CGFloat {
        -self.insetTop
    }

    var bottomOffset: CGFloat {
        max(self.topOffset, self.contentHeight - self.viewportHeight + self.insetBottom)
    }

    var visibleMinY: CGFloat {
        self.offsetY + self.insetTop
    }

    var visibleMaxY: CGFloat {
        self.offsetY + self.viewportHeight - self.insetBottom
    }

    func clamped(_ y: CGFloat) -> CGFloat {
        min(max(y, self.topOffset), self.bottomOffset)
    }
}

/// One laid-out List row: its key and its committed layout frame.
struct ChatReadingRow: Equatable {
    var key: ChatReadingRowKey
    var frame: CGRect
    var answerTop: CGFloat?
    var paddingTop: CGFloat = 0
}

struct ChatReadingWrite: Equatable {
    enum Reason: Equatable {
        case follow
        case turn
        case anchor
        case prepend
        case jump
        case restore
    }

    var y: CGFloat
    var reason: Reason
}

/// Where the transcript's reading position goes for each event (event + state -> target offset).
/// The only producer of transcript offsets on iOS; `ChatReadingPosition` applies its writes.
///
/// Modes (`ScrollFollowTarget?`): `.latest` follows the bottom edge, `.turn(id)` holds a sent
/// turn's top at 18% of the viewport, `nil` reads: the row at the top of the viewport stays at
/// its screen Y.
///
/// List itself writes the offset too: it compensates rows that self-size above the viewport, and
/// around a prepend it re-estimates the rows above and compensates that (a -746 then +744 pt pair
/// in the harness). So every correction is measured in screen space or from the end of the
/// content, both of which List's compensation leaves unchanged, never from a row's content
/// position alone, which would count List's compensation twice.
struct ChatReadingPolicy {
    static let turnAnchor: CGFloat = 0.18
    static let prependFrameLimit = 30
    static let prependSettleFrames = 18
    /// No finger or fling moves the list this far (or a viewport and a quarter, if that is more) in one step.
    static let teleportDistance: CGFloat = 1_000
    static let offsetJumpThreshold: CGFloat = 500

    struct Anchor: Equatable {
        var key: ChatReadingRowKey
        /// Row top in content coordinates.
        var top: CGFloat
        var answerTop: CGFloat?
        /// Offset when `top` was measured: `top - offsetY` is the row's screen Y.
        var offsetY: CGFloat

        init(_ row: ChatReadingRow, offsetY: CGFloat) {
            self.key = row.key
            self.top = row.frame.minY
            self.answerTop = row.answerTop
            self.offsetY = offsetY
        }
    }

    /// A disclosure toggle in flight: its layout change keeps the tapped header's screen Y.
    struct Disclosure: Equatable {
        var resumesFollowing: Bool
    }

    /// Prefer the message's screen position. Distance from the end is a fallback while List has no row.
    struct Prepend: Equatable {
        let initialHeight: CGFloat
        var distanceFromEnd: CGFloat
        var contentHeight: CGFloat
        var frames = 0
        var framesSinceLanding: Int?
        let anchors: [Anchor]
        var movement: CGFloat = 0
    }

    private(set) var mode: ScrollFollowTarget? = .latest
    private(set) var anchor: Anchor?
    private(set) var disclosure: Disclosure?
    private(set) var prepend: Prepend?
    /// Where the list was before it was thrown to the top (`offsetJumped`); put back by the next `layout`.
    private(set) var restore: CGFloat?

    var needsNextPass: Bool {
        self.prepend != nil
    }

    mutating func readerBeganScrolling() {
        self.anchor = nil
        if let prepend, prepend.frames > 0 {
            self.prepend = nil
            self.restore = nil
        }
    }

    /// Send, session open, a turn leaving the transcript, the reader's scroll starting.
    mutating func setMode(_ mode: ScrollFollowTarget?) {
        guard mode != self.mode else { return }
        self.mode = mode
        self.anchor = nil
        self.disclosure = nil
        self.prepend = nil
    }

    /// The reader's scroll ended away from the live edge: hold the row now at the top.
    mutating func readerSettled(_ geometry: ChatReadingGeometry, topRow: ChatReadingRow?) {
        self.mode = nil
        self.disclosure = nil
        guard self.restore == nil, self.prepend == nil else { return }
        self.anchor = topRow.map { Anchor($0, offsetY: geometry.offsetY) }
    }

    /// A disclosure is a user content edit: the rows above the tapped header, and so the header,
    /// stay put while its row grows or shrinks below it, even while following.
    mutating func disclosureWillToggle(_ geometry: ChatReadingGeometry, topRow: ChatReadingRow?) {
        let resumesFollowing = self.mode == .latest || self.disclosure?.resumesFollowing == true
        self.prepend = nil
        self.mode = nil
        self.anchor = topRow.map { Anchor($0, offsetY: geometry.offsetY) }
        self.disclosure = Disclosure(resumesFollowing: resumesFollowing)
    }

    /// The toggle's animation finished. Following resumes only if the reader was following and
    /// the bottom edge is still visible; resuming writes nothing, so the header stays.
    mutating func disclosureDidSettle(_ geometry: ChatReadingGeometry) {
        guard let disclosure, self.mode == nil else { return }
        self.disclosure = nil
        if disclosure.resumesFollowing, geometry.offsetY >= geometry.bottomOffset - 0.5 {
            self.mode = .latest
            self.anchor = nil
        }
    }

    /// Runs synchronously before older rows are published, while List still shows the old rows.
    mutating func olderPageWillPrepend(_ geometry: ChatReadingGeometry, topRow: ChatReadingRow? = nil, neighbors: [ChatReadingRow] = []) {
        guard self.mode == nil else { return }
        if self.restore != nil, self.prepend != nil { return }
        let offset = self.restore ?? geometry.offsetY
        let anchors = ([topRow].compactMap { $0 } + neighbors.prefix(5)).map { row in
            var anchor = Anchor(row, offsetY: offset)
            anchor.top += row.paddingTop
            return anchor
        }
        self.anchor = nil
        self.prepend = Prepend(
            initialHeight: geometry.contentHeight,
            distanceFromEnd: geometry.contentHeight - offset,
            contentHeight: geometry.contentHeight,
            anchors: anchors)
    }

    mutating func jumpToLatest(_ geometry: ChatReadingGeometry) -> ChatReadingWrite? {
        self.restore = nil
        self.setMode(.latest)
        return Self.write(geometry.bottomOffset, .jump, from: geometry)
    }

    /// SwiftUI's List writes the offset to the top inside its own batch update when a turn ends (the live reply is replaced by its answer: -106 from 5847 in one step; it is written
    /// back ~20 ms later, but not when a finger is down). Nothing a reader does moves the list that far in one step, so remember where it was: `layout` puts it back, which it does
    /// not otherwise do while the reader's finger is down.
    mutating func offsetJumped(from old: CGFloat, to new: CGFloat, _ geometry: ChatReadingGeometry) {
        guard self.restore == nil, old.isFinite, new.isFinite, old - new > Self.offsetJumpThreshold else { return }
        if let prepend {
            guard new <= geometry.topOffset + 1 ||
                geometry.contentHeight - new > prepend.distanceFromEnd + Self.offsetJumpThreshold else { return }
        } else {
            guard new <= geometry.topOffset + 1, old - new > max(Self.teleportDistance, geometry.viewportHeight * 1.25) else { return }
        }
        self.restore = old
    }

    /// A content size, viewport size, inset or keyboard change, after List has laid out its cells.
    /// `interacting`: the reader's finger, fling or system scroll (until SwiftUI reports idle).
    mutating func layout(
        _ geometry: ChatReadingGeometry,
        interacting: Bool,
        row: (ChatReadingRowKey) -> ChatReadingRow?,
        topRow: () -> ChatReadingRow?) -> ChatReadingWrite?
    {
        if let y = self.restore {
            self.restore = nil
            // A batch update can move to the top and resize the list in either order.
            // The pre-insertion offset alone is already stale once the rows have landed.
            if self.prepend != nil {
                return self.holdPrepend(geometry, row: row, restoring: true)
            }
            if self.mode == .latest, !interacting {
                return Self.write(geometry.bottomOffset, .follow, from: geometry)
            }
            if geometry.offsetY <= geometry.topOffset + (interacting ? Self.offsetJumpThreshold : 1),
               let write = Self.write(geometry.clamped(y), .restore, from: geometry) { return write }
        }
        switch self.mode {
        case .latest:
            guard !interacting else { return nil }
            return Self.write(geometry.bottomOffset, .follow, from: geometry)
        case let .turn(id):
            guard !interacting, let turn = row(.cell(id)) else { return nil }
            let viewport = geometry.viewportHeight - geometry.insetTop - geometry.insetBottom
            let desired = turn.frame.minY - (viewport - turn.frame.height) * Self.turnAnchor - geometry.insetTop
            return Self.write(geometry.clamped(desired), .turn, from: geometry)
        case let .rowTop(id):
            // Dudu: a card the owner asked for (待办) starts with its title: its top at the top of the viewport.
            guard !interacting, let card = row(.cell(id)) else { return nil }
            return Self.write(geometry.clamped(card.frame.minY - geometry.insetTop), .turn, from: geometry)
        case nil:
            if interacting { self.disclosure = nil }
            if self.prepend != nil { return self.holdPrepend(geometry, row: row, interacting: interacting) }
            // The reader's own scroll owns the offset; List compensates rows sizing above it.
            guard !interacting else { return nil }
            return self.holdAnchor(geometry, row: row, topRow: topRow)
        }
    }

    mutating func recordPrependMovement(_ geometry: ChatReadingGeometry) {
        guard var prepend, self.restore == nil, abs(geometry.contentHeight - prepend.contentHeight) <= 0.5 else { return }
        let previous = geometry.clamped(geometry.contentHeight - prepend.distanceFromEnd)
        let movement = geometry.clamped(geometry.offsetY) - previous
        guard abs(movement) > 0.5 else { return }
        prepend.distanceFromEnd -= movement
        prepend.movement += movement
        self.prepend = prepend
    }

    private mutating func holdPrepend(
        _ geometry: ChatReadingGeometry,
        row: (ChatReadingRowKey) -> ChatReadingRow?,
        interacting: Bool = false,
        restoring: Bool = false) -> ChatReadingWrite?
    {
        guard var prepend = self.prepend else { return nil }
        let resized = abs(geometry.contentHeight - prepend.contentHeight) > 0.5
        let previous = prepend.contentHeight - prepend.distanceFromEnd
        var desired = geometry.contentHeight - prepend.distanceFromEnd
        var resolved: ChatReadingRow?
        for anchor in prepend.anchors {
            guard let current = row(anchor.key) else { continue }
            resolved = current
            desired = current.frame.minY + current.paddingTop - (anchor.top - anchor.offsetY) + prepend.movement
            break
        }
        let shifted = abs(desired - previous) > 0.5
        if interacting, !resized, !shifted, !restoring {
            self.recordPrependMovement(geometry)
            self.anchor = resolved.map { Anchor($0, offsetY: geometry.offsetY) }
            return nil
        }
        let target = geometry.clamped(desired)
        let reason: ChatReadingWrite.Reason = restoring && !resized && resolved == nil ? .restore : .prepend
        let write = Self.write(target, reason, from: geometry)
        if resized || shifted || write != nil {
            if prepend.framesSinceLanding != nil || geometry.contentHeight > prepend.initialHeight + 0.5 || (resolved != nil && shifted) {
                prepend.framesSinceLanding = 0
            }
        }
        prepend.contentHeight = geometry.contentHeight
        prepend.distanceFromEnd = geometry.contentHeight - desired
        self.anchor = resolved.map { Anchor($0, offsetY: target) }
        self.prepend = prepend
        return write
    }

    mutating func prependFrameEnded() {
        guard var prepend = self.prepend else { return }
        prepend.frames += 1
        prepend.framesSinceLanding = prepend.framesSinceLanding.map { $0 + 1 }
        let settled = (prepend.framesSinceLanding ?? 0) >= Self.prependSettleFrames ||
            prepend.frames >= Self.prependFrameLimit
        self.prepend = settled ? nil : prepend
    }

    private mutating func holdAnchor(
        _ geometry: ChatReadingGeometry,
        row: (ChatReadingRowKey) -> ChatReadingRow?,
        topRow: () -> ChatReadingRow?) -> ChatReadingWrite?
    {
        guard let anchor else {
            self.anchor = topRow().map { Anchor($0, offsetY: geometry.offsetY) }
            return nil
        }
        guard let current = row(anchor.key) else {
            if case let .answerBlock(run, _) = anchor.key {
                // The block can be absent during replacement or change text. Keep the owning
                // answer in place while waiting for a matching laid-out block.
                guard let priorTop = anchor.answerTop, let answer = row(.answer(run)) else { return nil }
                let target = answer.frame.minY - (priorTop - anchor.offsetY)
                return Self.write(geometry.clamped(target), .anchor, from: geometry)
            }
            self.anchor = topRow().map { Anchor($0, offsetY: geometry.offsetY) }
            return nil
        }
        // Screen space: the held row returns to where the reader last saw it.
        let target = current.frame.minY - (anchor.top - anchor.offsetY)
        // A collapsing disclosure keeps its header even if blank space opens below the content;
        // only content shorter than the viewport pins it back to the top.
        let fits = geometry.bottomOffset <= geometry.topOffset
        let y = self.disclosure == nil || fits ? geometry.clamped(target) : max(target, geometry.topOffset)
        let write = Self.write(y, .anchor, from: geometry)
        self.anchor = Anchor(current, offsetY: write?.y ?? geometry.offsetY)
        return write
    }

    private static func write(
        _ y: CGFloat,
        _ reason: ChatReadingWrite.Reason,
        from geometry: ChatReadingGeometry) -> ChatReadingWrite?
    {
        guard y.isFinite, abs(y - geometry.offsetY) > 0.5 else { return nil }
        return ChatReadingWrite(y: y, reason: reason)
    }
}

#if os(iOS)
/// The one writer of the iOS transcript's content offset. Attached once to the List's
/// UICollectionView, it applies `ChatReadingPolicy` in the layout pass that changed the content,
/// after List has placed its cells and before the frame renders.
///
/// Triggers: content size changes, viewport size changes (a full-size autoresizing sentinel, so
/// scrolling never runs it), content inset changes, keyboard frame changes, and explicit events.
/// Nothing runs per scroll frame, except while an older page is landing (at most 30 frames).
@MainActor
final class ChatReadingPosition {
    private var policy = ChatReadingPolicy()
    /// Reader-scroll state between SwiftUI's interacting and idle phases.
    weak var follow: ChatScrollFollowState?
    private weak var scroller: UICollectionView?
    private var sentinel: Sentinel?
    private var observations: [NSKeyValueObservation] = []
    private var rows: [ChatReadingRowKey: WeakMarker] = [:]
    private var blocks: [ObjectIdentifier: WeakMarker] = [:]
    private var reconciling = false
    /// Our own write is under way: the offset observer leaves it alone.
    private var applying = false
    private var layoutCheck: DispatchWorkItem?
    private var lastLayoutLogAt: CFTimeInterval = 0
    private var lastRowRemeasureAt: CFTimeInterval = 0
    private var prependSignpost = ChatScrollSignpostInterval("OlderPagePrepend")
    private let prependFrame = PagePresentationFrame()
    struct PageRow: Equatable {
        let key: ChatReadingRowKey
        let index: Int
        let count: Int
        let paddingTop: CGFloat
    }

    var pageRow: PageRow? {
        didSet { if self.policy.prepend != nil { self.sentinel?.setNeedsLayout() } }
    }

    var pageAnchorKeys: [ChatReadingRowKey] { self.policy.prepend?.anchors.map(\.key) ?? [] }

    var canPublishOlderHistory: Bool {
        guard let scroller, scroller.window != nil else { return true }
        return !scroller.isTracking && !scroller.isDragging && !scroller.isDecelerating
    }

    private struct WeakMarker {
        weak var marker: Marker?
    }

    var mode: ScrollFollowTarget? {
        self.policy.mode
    }

    func setMode(_ mode: ScrollFollowTarget?) {
        self.policy.setMode(mode)
        self.sentinel?.setNeedsLayout()
    }

    func readerBeganScrolling() {
        self.policy.readerBeganScrolling()
    }

    func readerSettled() {
        guard let collection = self.scroller, let geometry = Self.geometry(collection) else {
            self.policy.setMode(nil)
            return
        }
        self.policy.readerSettled(geometry, topRow: self.topRow(in: collection, geometry))
    }

    func disclosureWillToggle() {
        guard let collection = self.scroller, let geometry = Self.geometry(collection) else { return }
        self.policy.disclosureWillToggle(geometry, topRow: self.topRow(in: collection, geometry))
    }

    func disclosureDidSettle() {
        guard let collection = self.scroller, let geometry = Self.geometry(collection) else { return }
        self.policy.disclosureDidSettle(geometry)
    }

    func olderPageWillPrepend() {
        ChatBehaviorProbe.mark("older-prepend")
        guard let collection = self.scroller, let geometry = Self.geometry(collection) else { return }
        self.pageRow = nil
        let primary = self.topRow(in: collection, geometry)
        let neighbors = self.rows.compactMap { key, entry -> ChatReadingRow? in
            guard key != primary?.key, let marker = entry.marker,
                  let row = Self.row(of: marker, key: key, in: collection),
                  row.frame.maxY > geometry.visibleMinY + 0.5, row.frame.minY < geometry.visibleMaxY else { return nil }
            return row
        }.sorted { $0.frame.minY < $1.frame.minY }
        self.policy.olderPageWillPrepend(geometry, topRow: primary, neighbors: neighbors)
        guard self.policy.prepend != nil else { return }
        self.prependSignpost.begin()
        self.schedulePrependFrame()
        self.sentinel?.setNeedsLayout()
    }

    private func schedulePrependFrame() {
        self.prependFrame.afterLayout { [weak self] in
            guard let self else { return }
            self.policy.prependFrameEnded()
            guard self.policy.needsNextPass else {
                self.pageRow = nil
                self.prependSignpost.end()
                return
            }
            self.sentinel?.setNeedsLayout()
            self.schedulePrependFrame()
        }
    }

    func jumpToLatest() {
        guard let collection = self.scroller, let geometry = Self.geometry(collection) else {
            self.policy.setMode(.latest)
            return
        }
        self.apply(self.policy.jumpToLatest(geometry), to: collection)
    }

    /// Keyboard avoidance may move only the safe area; measure after it.
    func keyboardFrameChanged() {
        self.sentinel?.setNeedsLayout()
    }

    func reset() {
        self.policy = ChatReadingPolicy()
        self.pageRow = nil
        self.prependFrame.cancel()
        self.prependSignpost.end()
        self.sentinel?.setNeedsLayout()
    }

    // MARK: Rows

    func register(_ marker: Marker, key: ChatReadingRowKey) {
        if case .answerBlock = key {
            let changed = marker.key != key || self.blocks[ObjectIdentifier(marker)] == nil
            marker.key = key
            self.blocks[ObjectIdentifier(marker)] = WeakMarker(marker: marker)
            if changed, self.policy.anchor?.key == key { self.sentinel?.setNeedsLayout() }
            return
        }
        if let old = marker.key, old != key, self.rows[old]?.marker === marker {
            self.rows[old] = nil
        }
        marker.key = key
        self.rows[key] = WeakMarker(marker: marker)
    }

    func unregister(_ marker: Marker) {
        self.blocks.removeValue(forKey: ObjectIdentifier(marker))
        if let key = marker.key, self.rows[key]?.marker === marker {
            self.rows[key] = nil
        }
        marker.key = nil
    }

    func isTurnRealized(_ id: String) -> Bool {
        guard let collection = self.scroller else { return false }
        return self.row(.cell(id), in: collection) != nil
    }

    private func row(_ key: ChatReadingRowKey, in collection: UICollectionView, page: PageRow? = nil) -> ChatReadingRow? {
        if let page, page.key == key, collection.numberOfSections == 1,
           collection.numberOfItems(inSection: 0) == page.count,
           let frame = collection.layoutAttributesForItem(at: IndexPath(item: page.index, section: 0))?.frame,
           !frame.isEmpty {
            return ChatReadingRow(key: key, frame: frame, paddingTop: page.paddingTop)
        }
        if case let .answerBlock(run, oldBlock) = key {
            let blocks = self.answerBlocks(run: run, in: collection)
            let exact = blocks.filter { $0.key == key }
            if !exact.isEmpty { return exact.count == 1 ? exact.first : nil }
            // A short streaming block changes its key while its text prefix grows. The key
            // starts with the block position, so this never adopts another block's prefix.
            let extended = blocks.filter {
                if case let .answerBlock(_, newBlock) = $0.key { return newBlock.hasPrefix(oldBlock) }
                return false
            }
            return extended.count == 1 ? extended.first : nil
        }
        guard let marker = self.rows[key]?.marker else { return nil }
        return Self.row(of: marker, key: key, in: collection)
    }

    /// Only the collection's current cell for an item and its committed layout frame count: a
    /// replacement cell can still carry its sizing origin while it is mounted.
    private static func row(of marker: Marker, key: ChatReadingRowKey, in collection: UICollectionView)
        -> ChatReadingRow?
    {
        guard marker.window != nil else { return nil }
        var view: UIView? = marker
        while let current = view, current !== collection, !(current is UICollectionViewCell) {
            view = current.superview
        }
        guard let cell = view as? UICollectionViewCell,
              let index = collection.indexPath(for: cell),
              collection.cellForItem(at: index) === cell,
              let frame = collection.layoutAttributesForItem(at: index)?.frame,
              !frame.isEmpty else { return nil }
        return ChatReadingRow(key: key, frame: frame, paddingTop: marker.paddingTop)
    }

    /// The topmost keyed row reaching into the viewport. Unkeyed rows (the older-history
    /// boundary, cards) never hold the position: rows are inserted below the boundary.
    private func topRow(in collection: UICollectionView, _ geometry: ChatReadingGeometry) -> ChatReadingRow? {
        var best: ChatReadingRow?
        for (key, entry) in self.rows {
            guard let marker = entry.marker, let row = Self.row(of: marker, key: key, in: collection),
                  row.frame.maxY > geometry.visibleMinY + 0.5, row.frame.minY < geometry.visibleMaxY
            else { continue }
            if best.map({ row.frame.minY < $0.frame.minY }) ?? true { best = row }
        }
        guard let best, let run = best.key.answerRun, best.frame.minY < geometry.visibleMinY else { return best }
        let visibleBlocks = self.answerBlocks(run: run, in: collection)
        let counts = Dictionary(grouping: visibleBlocks, by: \.key)
        return visibleBlocks.filter {
            counts[$0.key]?.count == 1 &&
                $0.frame.minY >= geometry.visibleMinY && $0.frame.minY < geometry.visibleMaxY
        }.min { $0.frame.minY < $1.frame.minY } ?? best
    }

    private func answerBlocks(run: String, in collection: UICollectionView) -> [ChatReadingRow] {
        guard let marker = self.rows[.answer(run)]?.marker,
              let answer = Self.row(of: marker, key: .answer(run), in: collection) else { return [] }
        return self.blocks.values.compactMap { entry in
            guard let view = entry.marker,
                  let key = view.key,
                  case let .answerBlock(markerRun, _) = key,
                  markerRun == run,
                  let ownerRow = Self.row(of: view, key: key, in: collection),
                  ownerRow.frame == answer.frame
            else { return nil }
            let frame = view.convert(view.bounds, to: collection)
            guard !frame.isEmpty, frame.minY.isFinite, answer.frame.insetBy(dx: -1, dy: -1).contains(frame.origin)
            else { return nil }
            return ChatReadingRow(key: key, frame: frame, answerTop: answer.frame.minY)
        }
    }

    // MARK: Scroller

    /// iOS 17 only: told which collection view the transcript is, when it is found.
    var scrollerObserver: ((UICollectionView) -> Void)?

    func attach(from view: UIView) {
        var parent = view.superview
        while let current = parent, !(current is UICollectionView) {
            parent = current.superview
        }
        guard let collection = parent as? UICollectionView, collection !== self.scroller else { return }
        ChatScrollWriter.watch(collection)
        self.scroller = collection
        self.scrollerObserver?(collection)
        // SwiftUI updates the constraints of hosted message rows as their content changes. Have
        // UICollectionView remeasure those rows in the same layout cycle instead of leaving the
        // previous cell height in place until its later self-sizing pass.
        collection.selfSizingInvalidation = .enabledIncludingConstraints
        // A horizontal-dominant swipe (drawer, back-swipe, sideways) must not scroll the transcript vertically.
        collection.isDirectionalLockEnabled = true
        self.sentinel?.removeFromSuperview()
        let sentinel = Sentinel(frame: CGRect(origin: .zero, size: collection.bounds.size))
        sentinel.owner = self
        collection.addSubview(sentinel)
        self.sentinel = sentinel
        self.observations = [
            collection.observe(\.contentSize, options: [.old, .new, .prior]) { [weak self] scroll, change in
                if change.isPrior {
                    MainActor.assumeIsolated {
                        guard let self, !self.applying, !self.reconciling, self.policy.prepend?.framesSinceLanding != nil,
                              self.follow?.isUserScrolling == true, let geometry = Self.geometry(scroll) else { return }
                        self.policy.recordPrependMovement(geometry)
                    }
                    return
                }
                guard change.oldValue != change.newValue else { return }
                MainActor.assumeIsolated { self?.sentinel?.setNeedsLayout() }
            },
            collection.observe(\.contentInset, options: [.old, .new]) { [weak self] _, change in
                guard change.oldValue != change.newValue else { return }
                MainActor.assumeIsolated { self?.sentinel?.setNeedsLayout() }
            },
            // Only a step of more than 500 pt is looked at, so a scroll costs one comparison a frame.
            collection.observe(\.contentOffset, options: [.old, .new]) { [weak self] scroll, change in
                guard let old = change.oldValue?.y, let new = change.newValue?.y, old - new > ChatReadingPolicy.offsetJumpThreshold else { return }
                MainActor.assumeIsolated { self?.offsetChanged(scroll, from: old, to: new) }
            },
        ]
        sentinel.setNeedsLayout()
    }

    // MARK: Layout check

    /// What `overlap(in:)` found, as numbers and the kinds of rows: never an id or a word of a message.
    private struct LayoutOverlap {
        /// `cells`: a cell starts above the end of the one before it. `content`: a row's content reaches below its own cell (the cell was sized for less).
        var how: String
        var kind: String
        var points: CGFloat
        /// The row's place in the history, from the first and from the last (nil for two overlapping cells).
        var index: Int?
        var count: Int
        /// How many rows reach below their cells (the one logged is the one that reaches farthest).
        var rows: Int
        var cellHeight: CGFloat
        var contentHeight: CGFloat
        /// Where the content starts, from the top of its cell: a content that is centred in a cell too short for it starts above it.
        var contentTop: CGFloat
        /// The blank the row was given above and below it (the first row: the top bar; the last one: the composer).
        var paddingTop: CGFloat
        var paddingBottom: CGFloat
    }

    /// Two rows drawn over each other: a cell that starts above the end of the one before it, or a row whose content reaches below its own cell (the cell was sized for less).
    /// Of the rows that do, the one that reaches farthest is reported, so the same state is always reported as the same row (2026-12-14: the first of an unordered dictionary was no use).
    private func overlap(in collection: UICollectionView) -> LayoutOverlap? {
        let count = collection.numberOfItems(inSection: 0)
        let cells = collection.visibleCells.sorted { $0.frame.minY < $1.frame.minY }
        for (above, below) in zip(cells, cells.dropFirst()) where below.frame.minY < above.frame.maxY - 2 {
            let keys = self.rows.compactMap { key, entry -> String? in
                guard let marker = entry.marker, let cell = Self.cell(of: marker, in: collection), cell === above || cell === below else { return nil }
                return Self.kind(of: key)
            }
            return LayoutOverlap(
                how: "cells", kind: keys.sorted().joined(separator: "-"), points: above.frame.maxY - below.frame.minY, index: nil, count: count, rows: 0,
                cellHeight: above.frame.height, contentHeight: below.frame.height, contentTop: 0, paddingTop: 0, paddingBottom: 0)
        }
        var worst: LayoutOverlap?
        var reaching = 0
        for (key, entry) in self.rows {
            guard let marker = entry.marker, marker.window != nil, let cell = Self.cell(of: marker, in: collection) else { continue }
            let content = marker.convert(marker.bounds, to: collection)
            let points = content.maxY - cell.frame.maxY
            guard points > 2 else { continue }
            reaching += 1
            guard points > (worst?.points ?? 0) else { continue }
            worst = LayoutOverlap(
                how: "content", kind: Self.kind(of: key), points: points, index: collection.indexPath(for: cell)?.item, count: count, rows: 0,
                cellHeight: cell.frame.height, contentHeight: content.height, contentTop: content.minY - cell.frame.minY,
                paddingTop: marker.paddingTop, paddingBottom: marker.paddingBottom)
        }
        worst?.rows = reaching
        return worst
    }

    /// What a row is, for the log (never its id: that names a conversation): `turn`, `user`, `running`, `command`, `trigger`, `message`, `approval`, `questions` or `other`.
    private static func kind(of key: ChatReadingRowKey) -> String {
        guard case let .cell(id) = key else { return "other" }
        let parts = id.split(separator: ":")
        let name = parts.first == "transcript" ? (parts.dropFirst().first.map(String.init) ?? "") : (parts.first.map(String.init) ?? "")
        let known: Set<String> = ["turn", "user", "running", "command", "trigger", "message", "approval", "questions", "status", "assistant"]
        return known.contains(name) ? name : "other"
    }

    private static func cell(of marker: UIView, in collection: UICollectionView) -> UICollectionViewCell? {
        var view: UIView? = marker
        while let current = view, current !== collection, !(current is UICollectionViewCell) { view = current.superview }
        return view as? UICollectionViewCell
    }

    /// Sizing and animations settle in far less than 0.6 s: rows still over each other after it, with no finger or fling left, are logged (at most every 5 s).
    private func scheduleLayoutCheck(_ collection: UICollectionView) {
        guard self.layoutCheck == nil else { return }
        let work = DispatchWorkItem { [weak self, weak collection] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.layoutCheck = nil
                guard let collection, collection.window != nil, let found = self.overlap(in: collection) else { return }
                // A flick sizes the rows it brings in only when it settles (13:50:38 on the owner's phone: 54 pt, while he flicked): look again once the finger and the fling are done.
                if collection.isTracking || collection.isDragging || collection.isDecelerating {
                    self.scheduleLayoutCheck(collection)
                    return
                }
                let now = CACurrentMediaTime()
                if found.how == "content", now - self.lastRowRemeasureAt > 1 {
                    self.lastRowRemeasureAt = now
                    self.remeasureRow(found, in: collection)
                }
                guard now - self.lastLayoutLogAt > 5 else { return }
                self.lastLayoutLogAt = now
                self.recordLayout("chat.layout.overlap", found, in: collection, after: nil)
                // Does it mend itself? Looked at again after one and after five seconds (`chat.layout.after`: `afterMs`, and how many points are left, 0 when it is gone).
                for delay in [1.0, 5.0] {
                    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self, weak collection] in
                        MainActor.assumeIsolated {
                            guard let self, let collection, collection.window != nil else { return }
                            self.recordLayout("chat.layout.after", self.overlap(in: collection), in: collection, after: delay)
                        }
                    }
                }
            }
        }
        self.layoutCheck = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6, execute: work)
    }

    /// A settled overflowing row means SwiftUI's List kept its old self-sizing height. Invalidate only that item's layout so UIKit asks its hosted content for a fresh size.
    private func remeasureRow(_ found: LayoutOverlap, in collection: UICollectionView) {
        guard let index = found.index,
              index < collection.numberOfItems(inSection: 0),
              !collection.isTracking, !collection.isDragging, !collection.isDecelerating else { return }
        let path = IndexPath(item: index, section: 0)
        let context = UICollectionViewLayoutInvalidationContext()
        context.invalidateItems(at: [path])
        collection.collectionViewLayout.invalidateLayout(with: context)
        collection.layoutIfNeeded()
        self.sentinel?.setNeedsLayout()
    }

    /// One `chat.layout.overlap` (or the look at it afterwards): numbers, and the kind of the row (`turn`, `user`, ...). `found` nil is a state that has mended itself.
    private func recordLayout(_ event: String, _ found: LayoutOverlap?, in collection: UICollectionView, after: Double?) {
        var counts: [String: Int] = ["visibleCount": collection.visibleCells.count, "overlapPoints": Int(found?.points ?? 0)]
        var geometry: [String: Double] = [
            "contentOffset": Double(collection.contentOffset.y), "contentHeight": Double(collection.contentSize.height),
            "viewportHeight": Double(collection.bounds.height), "topInset": Double(collection.adjustedContentInset.top),
            "bottomInset": Double(collection.adjustedContentInset.bottom)
        ]
        if let after { counts["afterMs"] = Int(after * 1_000) }
        if let found {
            counts["rowCount"] = found.count
            counts["overflowRows"] = found.rows
            if let index = found.index {
                counts["rowFromStart"] = index
                counts["rowFromEnd"] = max(0, found.count - 1 - index)
            }
            geometry["rowCellHeight"] = Double(found.cellHeight)
            geometry["rowContentHeight"] = Double(found.contentHeight)
            geometry["rowContentTop"] = Double(found.contentTop)
            geometry["rowPaddingTop"] = Double(found.paddingTop)
            geometry["rowPaddingBottom"] = Double(found.paddingBottom)
        }
        DuduLog.record(event, counts: counts, geometry: geometry, state: found.map { String("\($0.how).\($0.kind)".prefix(32)) } ?? "gone")
    }

    /// A big step of the offset that is not ours: the policy decides whether it was the list being thrown to the top.
    private func offsetChanged(_ scroll: UIScrollView, from old: CGFloat, to new: CGFloat) {
        guard !self.applying, let geometry = Self.geometry(scroll) else { return }
        let before = self.policy.restore
        self.policy.offsetJumped(from: old, to: new, geometry)
        guard self.policy.restore != before else { return }
        DuduLog.record(
            "chat.scroll.teleport",
            geometry: [
                "offsetFrom": Double(old), "offsetTo": Double(new),
                "contentHeight": Double(geometry.contentHeight), "viewportHeight": Double(geometry.viewportHeight)
            ],
            state: scroll.isTracking || scroll.isDragging || scroll.isDecelerating ? "interacting" : "idle")
        self.sentinel?.setNeedsLayout()
    }

    private static func geometry(_ scroll: UIScrollView) -> ChatReadingGeometry? {
        guard scroll.window != nil, scroll.bounds.height > 0 else { return nil }
        return ChatReadingGeometry(
            offsetY: scroll.contentOffset.y,
            contentHeight: scroll.contentSize.height,
            viewportHeight: scroll.bounds.height,
            insetTop: scroll.adjustedContentInset.top,
            insetBottom: scroll.adjustedContentInset.bottom)
    }

    /// Runs after the collection view's own layout pass, in the same commit.
    fileprivate func reconcile() {
        guard !self.reconciling, let collection = self.scroller else { return }
        self.reconciling = true
        defer {
            self.reconciling = false
            if self.policy.prepend?.framesSinceLanding != nil || self.policy.prepend == nil {
                self.prependSignpost.end()
            }
            self.scheduleLayoutCheck(collection)
        }
        // A write re-lays out the cells, which can resize them again; converge within this pass.
        for _ in 0..<3 {
            guard let geometry = Self.geometry(collection) else { return }
            let scrolling = !self.canPublishOlderHistory
            if scrolling, let prepend = self.policy.prepend, prepend.frames > 0 {
                self.policy.readerBeganScrolling()
            }
            let interacting = scrolling || (self.follow?.isUserScrolling == true &&
                (self.policy.prepend != nil || self.policy.anchor == nil))
            let page = self.policy.prepend == nil ? nil : self.pageRow
            guard let write = self.policy.layout(
                geometry,
                interacting: interacting,
                row: { self.row($0, in: collection, page: page) },
                topRow: { self.topRow(in: collection, geometry) }) else { return }
            self.apply(write, to: collection)
            collection.layoutIfNeeded()
        }
    }

    private func apply(_ write: ChatReadingWrite?, to scroll: UIScrollView) {
        guard let write else { return }
        self.applying = true
        defer { self.applying = false }
        let point = CGPoint(x: scroll.contentOffset.x, y: write.y)
        switch write.reason {
        case .follow:
            ChatScrollWriter.perform("ReadingPosition.follow") { scroll.setContentOffset(point, animated: false) }
        case .turn:
            ChatScrollWriter.perform("ReadingPosition.turn") { scroll.setContentOffset(point, animated: false) }
        case .jump:
            // Unanimated: an animated write reports `.animating`, which releases following.
            ChatScrollWriter.perform("ReadingPosition.jump") { scroll.setContentOffset(point, animated: false) }
        case .anchor:
            // Assign rather than `setContentOffset(_:animated:)`, so an active fling continues.
            ChatScrollSignpost.interval("ReadingRestore") {
                ChatScrollWriter.perform("ReadingPosition.anchor") { scroll.contentOffset = point }
            }
        case .prepend:
            ChatScrollSignpost.interval("ReadingRestore") {
                ChatScrollWriter.perform("ReadingPosition.prepend") { scroll.contentOffset = point }
            }
        case .restore:
            // Assign, as for the anchor: a finger that is still down goes on.
            ChatScrollWriter.perform("ReadingPosition.restore") { scroll.contentOffset = point }
        }
    }

    /// Full-size and autoresizing: its layout runs after the collection view's in the same pass
    /// whenever it is marked, and viewport size changes mark it. Scrolling never does.
    private final class Sentinel: UIView {
        weak var owner: ChatReadingPosition?

        override init(frame: CGRect) {
            super.init(frame: frame)
            self.isUserInteractionEnabled = false
            self.accessibilityElementsHidden = true
            self.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) {
            fatalError("init(coder:) is not supported")
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            self.owner?.reconcile()
        }
    }

    /// Names one List cell for the owner. No layout callbacks and no geometry work.
    final class Marker: UIView {
        weak var owner: ChatReadingPosition?
        fileprivate(set) var key: ChatReadingRowKey?
        /// The blank this row was given above and below it (only for the diagnostics of `chat.layout.overlap`).
        var paddingTop: CGFloat = 0
        var paddingBottom: CGFloat = 0

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard self.window != nil else { return }
            self.owner?.attach(from: self)
        }
    }
}

struct ChatReadingRowMarker: UIViewRepresentable {
    let key: ChatReadingRowKey
    let owner: ChatReadingPosition
    var paddingTop: CGFloat = 0
    var paddingBottom: CGFloat = 0

    func makeUIView(context: Context) -> ChatReadingPosition.Marker {
        let marker = ChatReadingPosition.Marker()
        marker.isUserInteractionEnabled = false
        marker.accessibilityElementsHidden = true
        marker.owner = self.owner
        return marker
    }

    func updateUIView(_ marker: ChatReadingPosition.Marker, context: Context) {
        marker.owner = self.owner
        marker.paddingTop = self.paddingTop
        marker.paddingBottom = self.paddingBottom
        self.owner.register(marker, key: self.key)
    }

    static func dismantleUIView(_ marker: ChatReadingPosition.Marker, coordinator: ()) {
        marker.owner?.unregister(marker)
        marker.owner = nil
    }
}

extension EnvironmentValues {
    @Entry var openClawReadingPosition: ChatReadingPosition?
    @Entry var openClawReadingAnswerRun: String?
}
#endif
