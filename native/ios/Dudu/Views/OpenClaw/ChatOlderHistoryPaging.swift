// Copied from OpenClaw, apps/shared/OpenClawKit/Sources/OpenClawChatUI/ChatOlderHistoryPaging.swift at d595ba38e95b272c2f5f62bbcdd617c3b8fc602a
// (MIT License, Copyright (c) 2026 OpenClaw Foundation: licenses/openclaw.txt).
// Changed for Dudu:
// - the geometry comes through `onChatScrollGeometryChange` (iOS 18's modifier, or what reads the scroll view on iOS 17: `LegacyScroll.swift`).
// - the trigger asks `canLoad()` instead of OpenClaw's view model; loading itself is the chat's (`ChatView.loadEarlierHistory`, which calls `olderPageWillPrepend` just before the rows are published).
// - each drag can request one page. A bottom bounce or a List reset does not count as a drag toward older messages.
// - a short opening window can request a bounded number of pages before the first drag.

#if os(iOS)
import SwiftUI

/// Reader-driven older history for the iOS transcript List (web `ui/src/pages/chat/chat-pane-history.ts:292-381`).
/// It only loads; `ChatReadingPosition` keeps the rows on screen still while the page is prepended.
@MainActor
final class ChatOlderHistoryReader {
    /// Web `CHAT_HISTORY_PREFETCH_EDGE_PX` (`chat-pane-shared.ts:128`).
    static let prefetchEdge: CGFloat = 1200

    private var dragStart: CGFloat?
    private var lastTopDistance: CGFloat = 0
    private var lastFillBoundary: Double?
    private var remainingFillPages = 3

    func fillIfNeeded(before boundary: Double, contentHeight: CGFloat, visibleHeight: CGFloat) -> Bool {
        guard remainingFillPages > 0, boundary != lastFillBoundary,
              visibleHeight > 0, contentHeight <= visibleHeight else { return false }
        lastFillBoundary = boundary
        remainingFillPages -= 1
        return true
    }

    func beginDrag(topDistance: CGFloat) {
        remainingFillPages = 0
        dragStart = topDistance
        lastTopDistance = topDistance
    }

    /// True when the reader's own upward scroll moves within the prefetch edge. Layout-driven
    /// offset changes (prepends, keyboard, following) never count as intent.
    func observe(topDistance: CGFloat, readerScrolling: Bool) -> Bool {
        guard readerScrolling, let start = dragStart else { return false }
        let step = lastTopDistance - topDistance
        lastTopDistance = topDistance
        if topDistance <= 1, step > 500 {
            dragStart = nil
            return false
        }
        guard step > 0, topDistance < start - 4, topDistance <= Self.prefetchEdge else { return false }
        dragStart = nil
        return true
    }
}

extension View {
    /// Requests the next older page after an upward reader scroll near the top of the transcript.
    func chatOlderHistoryTrigger(
        _ reader: ChatOlderHistoryReader,
        canLoad: @escaping @MainActor () -> Bool,
        scroll: ChatScrollFollowState,
        load: @escaping @MainActor () -> Void) -> some View
    {
        self.onChatScrollGeometryChange(hub: scroll.legacyScroll, key: "older.trigger", for: CGFloat.self) { geometry in
            geometry.contentOffset.y + geometry.contentInsets.top
        } action: { _, topDistance in
            // A failed read stays manual until "Show earlier" succeeds (web `chat-pane-history.ts:332-337`).
            guard reader.observe(topDistance: topDistance, readerScrolling: scroll.isUserScrolling),
                  canLoad() else { return }
            load()
        }
    }
}
#endif
