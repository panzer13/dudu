import Combine
import UIKit
import XCTest
@testable import Dudu

@MainActor
final class CoreStoreTests: XCTestCase {
    func testHomepageRestoresBeforeConnectingAndKeepsRowsThroughFailedRefresh() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = FileBoardStorage(directory: directory)
        let entry = BoardConversation(
            id: "assistant", title: "cached", sessionId: "assistant", preview: "last completed reply",
            receivedAt: 42, sessionState: .unread, deepSleep: false, unread: true, readSeq: 7, pinned: true
        )
        try await cache.save(BoardSnapshot(
            computerID: "local-fixture", conversationsByTab: ["active": [entry], "all": []], pins: [entry.id], unreadCount: 1
        ))
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        store.activeComputer = Computer(id: "local-fixture", name: "fixture", url: "http://127.0.0.1:3170", lastUsedAt: 0)
        let board = BoardModel(storage: cache)
        await board.refresh(using: store)
        XCTAssertEqual(board.state, .loaded)
        XCTAssertEqual(board.conversations, [entry])
        XCTAssertEqual(board.pinnedConversations, [entry])
        XCTAssertEqual(board.unreadCount, 1)
        let initialRequests = await transport.requestCount("board.list")
        XCTAssertEqual(initialRequests, 0, "Local rows do not depend on reconnecting.")
        store.status = .connected
        await transport.failNextRequest("board.list", with: .disconnected)
        await board.refresh(using: store)
        XCTAssertEqual(board.state, .loaded)
        XCTAssertEqual(board.conversations, [entry])
        let reads = await transport.requestCount("session.read")
        XCTAssertEqual(reads, 0, "Restoring/refreshing a homepage must not acknowledge a conversation.")
        board.select(.all)
        XCTAssertEqual(board.state, .loaded)
        XCTAssertTrue(board.conversations.isEmpty)
        store.activeComputer?.id = "other"
        store.status = .disconnected
        await board.refresh(using: store)
        XCTAssertEqual(board.state, .loading)
        XCTAssertTrue(board.conversations.isEmpty, "Another computer must not inherit cached rows.")
    }

    func testSelectionPreparesCachedHistoryBeforeWatchAndAlsoSignalsTheRetainedSession() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await store.selectSession(session("b"))
        await transport.holdWatch("a")
        var preparations = 0
        let selection = Task {
            await store.selectSession(session("a")) {
                preparations += 1
                XCTAssertEqual(store.selectedSession?.id, "a")
                XCTAssertEqual(store.messages.first?.text, "a")
            }
        }
        await transport.waitForWatch("a")
        XCTAssertEqual(preparations, 1, "The page can prepare its local history before the held watch replies.")
        await transport.finishWatch("a", text: "fresh a")
        await selection.value
        await store.selectSession(session("a")) { preparations += 1 }
        XCTAssertEqual(preparations, 2, "A retained session also needs to start its page presentation.")
        let watches = await transport.watchCount("a")
        XCTAssertEqual(watches, 2, "Reopening the retained page must not start another watch.")
    }

    func testCachedSelectionOpensWhileReconnectingAndWatchesOnlyAfterConnectionReturns() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await store.selectSession(session("b"))
        let before = await transport.watchCount("a")
        store.suspend()
        await transport.holdNextConnection()
        let reconnect = Task { await store.start() }
        await transport.waitForConnection()
        XCTAssertEqual(store.status, .connecting)

        var preparations = 0
        await store.selectSession(session("a")) {
            preparations += 1
            XCTAssertEqual(store.selectedSession?.id, "a")
            XCTAssertEqual(store.messages.first?.text, "a")
        }
        XCTAssertEqual(preparations, 1, "The board must be able to present the local history while reconnecting.")
        XCTAssertFalse(store.isLoadingSession)
        XCTAssertFalse(store.canReadConversation, "Offline content cannot acknowledge new messages or read remote files.")
        let offlineWatches = await transport.watchCount("a")
        XCTAssertEqual(offlineWatches, before)
        await store.selectSession(session("a")) { preparations += 1 }
        XCTAssertEqual(preparations, 2, "Reopening a retained local conversation also prepares navigation.")

        await transport.finishConnection()
        await reconnect.value
        let resumedWatches = await transport.watchCount("a")
        XCTAssertEqual(resumedWatches, before + 1)
        XCTAssertEqual(store.selectedSession?.id, "a")
        XCTAssertTrue(store.canReadConversation)
    }

    func testTextOnlyHoldsWhileTheSameComputerReconnectsAndIsSetFromEveryReady() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        XCTAssertFalse(store.isTextOnly)
        await transport.answerReady(textOnly: true)
        await store.start()
        XCTAssertTrue(store.isTextOnly, "A connection that came through Relay says so in its ready answer.")

        // The connection to the same computer is made again: the flag holds until the computer answers, so nothing flashes to enabled and nothing media is asked for in the gap.
        await transport.holdNextConnection()
        let reconnect = Task { await store.reconnect() }
        await transport.waitForConnection()
        XCTAssertEqual(store.status, .connecting)
        XCTAssertTrue(store.isTextOnly)
        await transport.answerReady(textOnly: false)
        await transport.finishConnection()
        await reconnect.value
        XCTAssertEqual(store.status, .connected)
        XCTAssertFalse(store.isTextOnly, "A ready that does not say it clears it: the computer was reached another way.")

        // Another computer does not inherit it, and a computer that is forgotten leaves nothing behind.
        await transport.answerReady(textOnly: true)
        await store.reconnect()
        XCTAssertTrue(store.isTextOnly)
        store.activeComputer = Computer(id: "other", name: "Other", url: "http://127.0.0.1:3171", lastUsedAt: 0)
        XCTAssertFalse(store.isTextOnly)
        await store.reconnect()
        XCTAssertTrue(store.isTextOnly)
        store.activeComputer = nil
        XCTAssertFalse(store.isTextOnly)
    }

    func testAssistantOpensPersistedHistoryBeforeItsWatchRefresh() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let firstTransport = StoreTransportFixture()
        let first = DuduStore(
            repository: StoreComputerFixture(), client: firstTransport,
            conversationStorage: FileConversationStorage(directory: directory)
        )
        await first.start()
        let resolved = await first.assistantSession()
        let assistant = try XCTUnwrap(resolved)
        await first.selectSession(assistant)
        XCTAssertTrue(first.isAssistantConversation)
        let current = await first.assistantSession()
        XCTAssertEqual(current?.id, assistant.id)
        await first.selectSession(try XCTUnwrap(current))
        let resolutions = await firstTransport.requestCount("assistant.open")
        let watches = await firstTransport.watchCount(assistant.id)
        XCTAssertEqual(resolutions, 1, "Reopening an active assistant must not resolve it again.")
        XCTAssertEqual(watches, 1)
        await first.selectSession(session("b"))
        await first.flushConversationCache()

        let transport = StoreTransportFixture()
        let restored = DuduStore(
            repository: StoreComputerFixture(), client: transport,
            conversationStorage: FileConversationStorage(directory: directory)
        )
        await restored.start()
        let cached = await restored.assistantSession()
        let cachedAssistant = try XCTUnwrap(cached)
        XCTAssertEqual(cachedAssistant.id, assistant.id)
        XCTAssertFalse(restored.isOpeningAssistant)
        let repeatedResolutions = await transport.requestCount("assistant.open")
        XCTAssertEqual(repeatedResolutions, 0, "The persisted plugin identity is enough to open the cached conversation.")
        await transport.holdWatch(assistant.id)
        let selection = Task { await restored.selectSession(cachedAssistant) }
        await transport.waitForWatch(assistant.id)
        XCTAssertEqual(restored.selectedSession?.id, assistant.id)
        XCTAssertEqual(restored.messages.first?.text, assistant.id, "Cached history must precede the network response.")
        XCTAssertTrue(restored.isLoadingSession)
        await transport.finishWatch(assistant.id, text: "fresh assistant history")
        await selection.value
        XCTAssertEqual(restored.messages.first?.text, "fresh assistant history")
        await restored.flushConversationCache()
    }

    func testAssistantUsesThePluginIdentityFromTheSessionList() async throws {
        let transport = StoreTransportFixture()
        await transport.listSession("assistant")
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let assistant = await store.assistantSession()
        XCTAssertEqual(assistant?.id, "assistant")
        let resolutions = await transport.requestCount("assistant.open")
        XCTAssertEqual(resolutions, 0, "A known plugin identity must not need another round trip.")
    }

    func testAssistantResolutionDoesNotGuessFromTitlesOrOverrideANewerSelection() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        store.sessions[0].title = "Dudu"
        await transport.holdNextRequest("assistant.open")
        let opening = Task { await store.assistantSession() }
        await transport.waitForRequest("assistant.open")
        XCTAssertTrue(store.isOpeningAssistant)
        await store.selectSession(session("b"))
        await transport.finishRequest("assistant.open")
        let result = await opening.value
        XCTAssertNil(result)
        XCTAssertEqual(store.selectedSession?.id, "b")
        XCTAssertFalse(store.isOpeningAssistant)
    }

    func testAssistantCompletionCanResumeAfterTemporaryEditingChanges() {
        let store = DuduStore(repository: StoreComputerFixture(), client: StoreTransportFixture())
        store.selectedSession = SessionSummary(
            id: "assistant", title: "Dudu", updatedAt: 0, status: "idle", isAssistant: true
        )
        let completion = AssistantCompletions()
        let edit = ComposerEditingState(text: "@", selection: NSRange(location: 1, length: 0))
        completion.inspect(edit, store: store, enabled: false)
        completion.inspect(edit, store: store, enabled: true)
        XCTAssertEqual(completion.query?.kind, .issue)

        completion.inspect(.init(text: "@记", selection: NSRange(location: 2, length: 0), isComposing: true),
                           store: store, enabled: true)
        XCTAssertNil(completion.query)
        completion.inspect(edit, store: store, enabled: true)
        XCTAssertEqual(completion.query?.kind, .issue, "Ending marked input must not dismiss the unchanged address.")

        completion.close()
        completion.inspect(edit, store: store, enabled: true)
        XCTAssertNil(completion.query, "An explicit dismissal stays dismissed until the editor is reopened.")
        completion.reopen()
        completion.inspect(edit, store: store, enabled: true)
        XCTAssertEqual(completion.query?.kind, .issue)
        completion.reset()
    }

    func testSentMessageWaitsInTheOutboxAndNeverInTheDraft() async throws {
        let transport = StoreTransportFixture()
        let cache = MemoryConversationStorage()
        let outbox = MemoryOutboxStorage()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport, conversationStorage: cache, outboxStorage: outbox)
        await store.start()
        let target = DraftTarget(computerID: "local-fixture", sessionID: "a")
        store.messageDrafts[target] = "first request"
        await transport.holdNextRequest("session.send")
        try await store.send(text: "first request") {
            store.messageDrafts[target] = nil
        }
        await transport.waitForRequest("session.send")
        XCTAssertNil(store.messageDrafts[target], "The submitted text no longer belongs to the composer.")
        XCTAssertEqual(store.displayedTranscriptRows.count, 1)
        XCTAssertFalse(store.isSending, "The box is free while the message is on its way.")
        store.messageDrafts[target] = "new draft"
        await store.flushConversationCache()
        await store.flushOutbox()
        let pending = await cache.load(for: target.computerID)
        XCTAssertEqual(pending?.drafts[target.sessionID], "new draft", "A sent message is never kept as a draft.")
        let waiting = await outbox.load(for: target.computerID)
        XCTAssertEqual(waiting.map(\.text), ["first request"])
        await transport.finishRequest("session.send")
        await store.waitForDeliveries()
        await store.flushOutbox()
        let delivered = await outbox.load(for: target.computerID)
        XCTAssertTrue(delivered.isEmpty)
        XCTAssertEqual(store.messageDrafts[target], "new draft")
    }

    func testRefusedSendStaysPendingAndGoesAgainWithItsIdentity() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        store.refusedResendSeconds = 0.01
        await store.start()
        let target = DraftTarget(computerID: "local-fixture", sessionID: "a")
        store.messageDrafts[target] = "first request"
        await transport.failNextRequest("session.send", with: .remote("UPSTREAM_ERROR"))
        await transport.holdNextRequest("session.send")
        try await store.send(text: "first request") {
            store.messageDrafts[target] = nil
        }
        await transport.waitForRequest("session.send")
        store.messageDrafts[target] = "next request"
        await store.selectSession(session("b"))
        let other = DraftTarget(computerID: target.computerID, sessionID: "b")
        store.messageDrafts[other] = "another conversation"
        await transport.holdNextRequest("session.send")
        await transport.finishRequest("session.send")
        await transport.waitForRequest("session.send")
        let attempts = await transport.sendParams()
        XCTAssertEqual(attempts.count, 2)
        XCTAssertEqual(attempts.first, attempts.last, "The refused message goes again as it was, with the same id.")
        XCTAssertEqual(store.messageDrafts[target], "next request", "Nothing goes back into the box.")
        XCTAssertEqual(store.messageDrafts[other], "another conversation")
        XCTAssertEqual(store.selectedSession?.id, "b")
        XCTAssertNil(store.error, "A refused message says nothing.")
        await transport.finishRequest("session.send")
        await store.waitForDeliveries()
        store.suspend()
    }

    func testAnObservedQueueItemIsNotRestoredWhenItsSendReceiptIsLost() async throws {
        let transport = StoreTransportFixture()
        let cache = MemoryConversationStorage()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport, conversationStorage: cache)
        await store.start()
        await transport.emitSubmissionSnapshot("a", running: true)
        let target = DraftTarget(computerID: "local-fixture", sessionID: "a")
        store.messageDrafts[target] = "next"
        await transport.failNextRequest("session.send", with: .resultUnknown)
        await transport.holdNextRequest("session.send")
        let sending = Task {
            try await store.send(text: "next") {
                store.messageDrafts[target] = nil
            }
        }
        await transport.waitForRequest("session.send")
        let params = await transport.sendParams()
        let requestID = try XCTUnwrap(params.last?["requestId"]?.stringValue)
        await transport.emitSubmissionSnapshot("a", running: true, queued: [(requestID, "next")])
        await store.flushConversationCache()
        let confirmed = await cache.load(for: target.computerID)
        XCTAssertNil(confirmed?.drafts[target.sessionID], "The watch has already confirmed delivery.")
        await transport.finishRequest("session.send")
        try await sending.value
        XCTAssertNil(store.messageDrafts[target])
        XCTAssertEqual(store.displayedQueuedMessages.count, 1)
        XCTAssertTrue(store.acceptedSubmissions.isEmpty)
        XCTAssertNil(store.error)
    }

    func testSentMessageDisplaysAtOnceAndKeepsItsIdentityOnAdmission() async throws {
        let transport = StoreTransportFixture()
        let cache = MemoryConversationStorage()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport, conversationStorage: cache)
        await store.start()
        await transport.holdNextRequest("session.send")
        let sending = Task { try await store.send(text: "continue") }
        await transport.waitForRequest("session.send")
        XCTAssertFalse(store.isSending, "The box is free while the message is on its way.")
        // The computer may take seconds to answer: its pending message is visible immediately, before admission.
        guard case let .user(pendingRow) = try XCTUnwrap(store.displayedTranscriptRows.last) else { return XCTFail("Missing the pending message") }
        XCTAssertEqual(pendingRow.text, "continue")
        XCTAssertTrue(pendingRow.isPending)
        XCTAssertEqual(store.acceptedSubmissions.count, 1)
        let params = await transport.sendParams()
        let requestId = try XCTUnwrap(params.last?["requestId"]?.stringValue)
        let shown = try XCTUnwrap(store.displayedTranscriptRows.last)
        await transport.finishRequest("session.send")
        try await sending.value
        await store.waitForDeliveries()
        let echo = try XCTUnwrap(store.displayedTranscriptRows.last)
        XCTAssertEqual(echo.id, shown.id, "The receipt changes nothing about what is shown.")
        XCTAssertEqual(store.displayedTranscriptRows.count, 1, "and does not show it twice.")
        XCTAssertTrue(store.transcriptRows.isEmpty, "A receipt must not be written into durable history.")
        await store.flushConversationCache()
        let snapshot = await cache.load(for: "local-fixture")
        XCTAssertTrue(snapshot?.detail?.transcript?.entries.isEmpty ?? true)
        XCTAssertTrue(snapshot?.detail?.queuedMessages.isEmpty ?? true)

        await transport.emitSubmissionSnapshot("a", admitted: [(requestId, "continue")])
        XCTAssertTrue(store.acceptedSubmissions.isEmpty)
        XCTAssertEqual(store.displayedTranscriptRows.count, 1)
        XCTAssertEqual(store.displayedTranscriptRows.last?.id, echo.id)
        guard case let .user(row) = store.displayedTranscriptRows.last else { return XCTFail("Missing admitted user") }
        XCTAssertEqual(row.id, "host-0")
        XCTAssertEqual(row.seq, 1)
        XCTAssertFalse(row.isPending)
    }

    /// Owner, 2026-11-20: a message stayed "sending" for ten minutes on the phone although the computer already had
    /// it, because the connection kept dropping and the normal path (the echo retires once a fresh snapshot names
    /// its request id, but only for the conversation currently open) kept missing the moment to run. The plugin's
    /// own receipt is proof enough on its own, so a confirmed send must not depend on that snapshot forever.
    func testAConfirmedSendRetiresItsEchoOnItsOwnWhenNoSnapshotEverConfirmsIt() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        store.deliveryFallbackSeconds = 0.05
        await store.start()
        await transport.holdNextRequest("session.send")
        let sending = Task { try await store.send(text: "continue") }
        await transport.waitForRequest("session.send")
        await transport.finishRequest("session.send")
        try await sending.value
        XCTAssertEqual(store.acceptedSubmissions.count, 1, "Still shown: no snapshot has confirmed it yet.")
        try await Task.sleep(for: .seconds(0.3))
        XCTAssertTrue(store.acceptedSubmissions.isEmpty, "A confirmed send must not wait forever for a snapshot a dropped connection keeps missing.")
        XCTAssertTrue(store.displayedTranscriptRows.isEmpty)
    }

    func testSubmissionReconciliationAllowsRepeatedIdenticalMessages() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        try await store.send(text: "continue")
        try await store.send(text: "continue")
        let params = await transport.sendParams()
        let first = try XCTUnwrap(params.first?["requestId"]?.stringValue)
        let second = try XCTUnwrap(params.last?["requestId"]?.stringValue)
        XCTAssertNotEqual(first, second)
        await transport.emitSubmissionSnapshot("a", admitted: [("unrelated", "continue"), (first, "continue")])
        XCTAssertEqual(store.acceptedSubmissions.map(\.requestId), [second])
        XCTAssertEqual(store.displayedTranscriptRows.count, 3)
        await transport.emitSubmissionSnapshot(
            "a", admitted: [("unrelated", "continue"), (first, "continue"), (second, "continue")]
        )
        XCTAssertTrue(store.acceptedSubmissions.isEmpty)
        XCTAssertEqual(store.displayedTranscriptRows.count, 3)
    }

    func testHistoryOrCancellationBeforeTheSendReceiptCannotResurrectAnEcho() async throws {
        for canceled in [false, true] {
            let transport = StoreTransportFixture()
            let store = DuduStore(repository: StoreComputerFixture(), client: transport)
            await store.start()
            await transport.holdNextRequest("session.send")
            let sending = Task { try await store.send(text: "continue") }
            await transport.waitForRequest("session.send")
            let params = await transport.sendParams()
            let requestId = try XCTUnwrap(params.last?["requestId"]?.stringValue)
            await transport.emitSubmissionSnapshot(
                "a", admitted: canceled ? [] : [(requestId, "continue")],
                canceled: canceled ? [requestId] : []
            )
            await transport.finishRequest("session.send")
            try await sending.value
            XCTAssertTrue(store.acceptedSubmissions.isEmpty)
            XCTAssertEqual(store.displayedTranscriptRows.count, canceled ? 0 : 1)
        }
    }

    func testAcceptedRunningSendStaysInQueueAndRetiresWhenCanceled() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.emitSubmissionSnapshot("a", running: true)
        try await store.send(text: "next", attachments: [
            UploadAttachment(id: "photo", name: "photo.png", mimeType: "image/png", dataBase64: "AAAA")
        ], files: [UploadedFile(receiptId: "receipt", name: "report.txt", bytes: 3)])
        let echo = try XCTUnwrap(store.displayedQueuedMessages.last)
        let requestId = try XCTUnwrap(echo.requestId)
        XCTAssertTrue(echo.isSubmissionEcho)
        XCTAssertFalse(echo.editable)
        XCTAssertEqual(echo.attachments?.map(\.kind), ["image", "file"])
        XCTAssertFalse(store.displayedTranscriptRows.contains { if case .user = $0 { return true }; return false })
        await transport.emitSubmissionSnapshot("a", running: true, queued: [(requestId, "next")])
        XCTAssertTrue(store.acceptedSubmissions.isEmpty)
        XCTAssertEqual(store.displayedQueuedMessages.count, 1)
        XCTAssertEqual(store.displayedQueuedMessages.first?.presentationID, echo.presentationID)
        XCTAssertFalse(store.displayedQueuedMessages.first?.isSubmissionEcho ?? true)

        try await store.send(text: "cancel this")
        let pending = try XCTUnwrap(store.acceptedSubmissions.first)
        await transport.emitSubmissionSnapshot("a", running: true, canceled: [pending.requestId])
        XCTAssertTrue(store.displayedQueuedMessages.isEmpty)
    }

    func testSentPhotosSurviveQueueAndHistoryBeforeSendReceiptWithoutDownloading() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let target = DraftTarget(computerID: try XCTUnwrap(store.activeComputer?.id), sessionID: "a")
        let photos = [1, 2].map { width in
            let data = UIGraphicsImageRenderer(size: CGSize(width: width, height: 1)).pngData { _ in }
            return UploadAttachment(id: "\(width)", name: "same.png", mimeType: "image/png", dataBase64: data.base64EncodedString())
        }
        await transport.emitSubmissionSnapshot("a", running: true)
        await transport.holdNextRequest("session.send")
        let sending = Task { try await store.send(text: "photos", attachments: photos, files: []) }
        await transport.waitForRequest("session.send")
        let requestId = try XCTUnwrap(store.acceptedSubmissions.first?.requestId)
        await transport.emitSubmissionSnapshot("a", running: true, queued: [(requestId, "photos")],
                                               imageIDs: ["queue:m:1", "queue:m:2"])
        XCTAssertTrue(store.acceptedSubmissions.isEmpty)
        let queued = try XCTUnwrap(store.displayedQueuedMessages.first?.attachments?.last)
        let preview = await store.conversationImage(queued, target: target, fullSize: false)
        await transport.emitSubmissionSnapshot("a", admitted: [(requestId, "photos")], imageIDs: ["m:1", "m:2"])
        await transport.finishRequest("session.send")
        try await sending.value
        let admitted = try XCTUnwrap(store.transcript?.entries.first?.attachments?.first)
        let original = await store.conversationImage(admitted, target: target, fullSize: true)
        let second = try XCTUnwrap(preview?.image.size)
        let first = try XCTUnwrap(original?.image.size)
        XCTAssertEqual(second.width, 2 * second.height)
        XCTAssertEqual(first.width, first.height)
        let downloads = await transport.requestCount("session.attachment")
        XCTAssertEqual(downloads, 0)
    }

    func testRejectedSendsRetireAndOtherConversationEchoesKeepTheirOwnIdentity() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.failNextRequest("session.send", with: .remote("UPSTREAM_ERROR"))
        await transport.holdNextRequest("session.send")
        let failing = Task { try await store.send(text: "failed") }
        await transport.waitForRequest("session.send")
        XCTAssertEqual(store.acceptedSubmissions.count, 1, "It is shown while the request is outstanding.")
        await transport.finishRequest("session.send")
        do {
            try await failing.value
            XCTFail("Expected a failed send")
        } catch {}
        XCTAssertTrue(store.acceptedSubmissions.isEmpty, "A failed send is proof that the computer has not got it: it is gone from the conversation.")
        XCTAssertFalse(store.displayedTranscriptRows.contains { if case .user = $0 { return true }; return false })
        await transport.holdNextRequest("session.send")
        let sending = Task { try await store.send(text: "old session") }
        await transport.waitForRequest("session.send")
        await store.selectSession(session("b"))
        await transport.finishRequest("session.send")
        try await sending.value
        XCTAssertTrue(store.acceptedSubmissions.isEmpty)
        try await store.send(text: "new session")
        XCTAssertEqual(store.acceptedSubmissions.count, 1)
        await store.selectSession(session("a"))
        XCTAssertEqual(store.acceptedSubmissions.map(\.text), ["old session"])
        await store.selectSession(session("b"))
        XCTAssertEqual(store.acceptedSubmissions.map(\.text), ["new session"])
    }

    func testAnOlderPluginsReceiptHasNoIdentityToRetireTheEchoBy() async throws {
        let transport = StoreTransportFixture()
        await transport.useReceiptsWithoutIdentity()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.holdNextRequest("session.send")
        let sending = Task { try await store.send(text: "continue") }
        await transport.waitForRequest("session.send")
        XCTAssertEqual(store.acceptedSubmissions.count, 1, "It is shown while the request is outstanding.")
        await transport.finishRequest("session.send")
        try await sending.value
        XCTAssertTrue(store.acceptedSubmissions.isEmpty, "Nothing would ever name it again: that plugin's watch is the conversation.")
    }

    func testCachedConversationDetailsWaitForTheNewWatch() async throws {
        let cache = MemoryConversationStorage()
        await cache.save(cachedConversation())
        let transport = StoreTransportFixture()
        await transport.holdNextRequest("session.watch")
        let store = DuduStore(repository: StoreComputerFixture(), client: transport, conversationStorage: cache)
        let start = Task { await store.start() }
        await transport.waitForRequest("session.watch")
        XCTAssertEqual(store.messages.first?.text, "cached history")
        XCTAssertFalse(store.canReadConversation, "A restored row cannot read files before its watch is installed.")
        await transport.finishRequest("session.watch")
        await start.value
        XCTAssertTrue(store.canReadConversation)
    }

    func testFreshSessionRefreshDoesNotReuseAResponseStartedBeforeMutation() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let initialCount = await transport.requestCount("session.list")
        await transport.holdNextRequest("session.list")
        let existing = Task { await store.refreshSessions() }
        await transport.waitForRequest("session.list")
        let fresh = Task { await store.refreshSessions(requiringNewRequest: true) }
        await transport.listSession("branch")
        await transport.finishRequest("session.list")
        await existing.value
        await fresh.value
        let finalCount = await transport.requestCount("session.list")
        XCTAssertEqual(finalCount, initialCount + 2)
        XCTAssertTrue(store.sessions.contains { $0.id == "branch" })
    }

    func testInvalidCommandRepliesAndWrongSessionSnapshotsCannotReportSuccess() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.setCommandReply(.object([:]))
        let outcome = await store.runCommand(.plan)
        XCTAssertNil(outcome)
        XCTAssertFalse(store.planMode)
        XCTAssertEqual(store.error, DuduFailure.protocolError.localizedDescription)
        let watchID = await transport.watchID("a")
        await transport.emitSnapshot("b", text: "wrong session", watchID: try XCTUnwrap(watchID))
        XCTAssertEqual(store.status, .disconnected)
        XCTAssertEqual(store.connectionFailure, .protocolError)
        XCTAssertEqual(store.messages.first?.text, "a")
    }

    func testEditorCommandFailuresStayInTheEditorAndDiscardRepliesAfterSessionSwitch() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.setCommandReply(.object([:]))
        var editorFailure: String?
        let outcome = await store.runCommand(.goal, argument: "edit revised goal") { editorFailure = $0 }
        XCTAssertNil(outcome)
        XCTAssertEqual(editorFailure, DuduFailure.protocolError.localizedDescription)
        XCTAssertNil(store.error, "An inline editor failure must not also become a conversation toast.")

        editorFailure = nil
        await transport.holdNextRequest("session.command")
        let pending = Task {
            await store.runCommand(.goal, argument: "edit previous session") { editorFailure = $0 }
        }
        await transport.waitForRequest("session.command")
        await store.selectSession(session("b"))
        await transport.finishRequest("session.command")
        let lateOutcome = await pending.value
        XCTAssertNil(lateOutcome)
        XCTAssertNil(editorFailure)
        XCTAssertNil(store.error)
    }

    func testFailedLiveWatchDisconnectsPreservesHistoryAndRejectsLateReplies() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let currentWatchID = await transport.watchID("a")
        let watchID = try XCTUnwrap(currentWatchID)
        let target = DraftTarget(computerID: "local-fixture", sessionID: "a")
        await transport.holdNextRequest("session.tool")
        let pending = Task {
            do {
                _ = try await store.conversationRequest("session.tool", target: target)
                return false
            } catch { return true }
        }
        await transport.waitForRequest("session.tool")
        await transport.emitEvent("session.watch.failed", params: .object([
            "id": .string("a"), "watchId": .string(watchID), "code": .string("UPSTREAM_UNAVAILABLE")
        ]))
        XCTAssertEqual(store.status, .disconnected)
        XCTAssertEqual(store.connectionFailure, .remote("UPSTREAM_UNAVAILABLE"))
        XCTAssertEqual(store.messages.first?.text, "a")
        XCTAssertFalse(store.showsConnectionGuide)
        await transport.emitSnapshot("a", text: "obsolete", watchID: watchID)
        await transport.finishRequest("session.tool")
        let rejected = await pending.value
        XCTAssertTrue(rejected)
        XCTAssertEqual(store.messages.first?.text, "a")
        await store.reconnect()
        XCTAssertEqual(store.status, .connected)
        let newWatchID = await transport.watchID("a")
        XCTAssertNotEqual(newWatchID, watchID)
    }

    func testMalformedCurrentEventsReportProtocolFailureWhileOldWatchEventsAreIgnored() async throws {
        for topic in ["session.snapshot", "navigation.changed"] {
            let transport = StoreTransportFixture()
            let store = DuduStore(repository: StoreComputerFixture(), client: transport)
            await store.start()
            await transport.emitEvent("session.snapshot", params: .object(["watchId": .string("old")]))
            await transport.emitEvent("session.watch.failed", params: .object(["watchId": .string("old")]))
            XCTAssertEqual(store.status, .connected)
            let watchID = await transport.watchID("a")
            await transport.emitEvent(topic, params: .object([
                "watchId": .string(try XCTUnwrap(watchID)), "session": .null, "schemaVersion": .string("invalid")
            ]))
            XCTAssertEqual(store.status, .disconnected)
            XCTAssertEqual(store.connectionFailure, .protocolError)
            XCTAssertEqual(store.messages.first?.text, "a")
        }
    }

    func testRepeatedSnapshotsDoNotInvalidateTheConversationWithoutAChange() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.emitTranscriptSnapshot("a")
        var publications = 0
        let observation = store.objectWillChange.sink { publications += 1 }
        let revision = store.contentRevision
        for _ in 0..<10 { await transport.emitTranscriptSnapshot("a") }
        XCTAssertEqual(publications, 0)
        XCTAssertEqual(store.contentRevision, revision)
        await transport.emitSnapshot("a", text: "updated")
        XCTAssertGreaterThan(publications, 0)
        XCTAssertNil(store.transcript)
        XCTAssertTrue(store.transcriptRows.isEmpty)
        withExtendedLifetime(observation) {}
    }

    func testQuestionRepliesPreserveDraftsSuppressStaleSnapshotsAndClearOnSessionChange() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.emitQuestionSnapshot("a")
        let batch = try XCTUnwrap(store.questions.first)
        let target = DraftTarget(computerID: try XCTUnwrap(store.activeComputer?.id), sessionID: "a")
        store.messageDrafts[target] = "my draft"
        await transport.failNextRequest("question.answer", with: .remote("UPSTREAM_UNAVAILABLE"))
        do {
            try await store.answerQuestions(batch, answers: [.init(id: "name", selected: [], custom: "answer")], target: target)
            XCTFail("Failed answers must remain editable.")
        } catch {}
        XCTAssertEqual(store.questions.first?.id, batch.id)
        try await store.answerQuestions(batch, answers: [.init(id: "name", selected: [], custom: "answer")], target: target)
        XCTAssertTrue(store.questions.isEmpty)
        await transport.emitQuestionSnapshot("a")
        XCTAssertTrue(store.questions.isEmpty)
        XCTAssertEqual(store.messageDrafts[target], "my draft")
        await store.selectSession(try XCTUnwrap(store.sessions.first { $0.id == "b" }))
        XCTAssertTrue(store.questions.isEmpty)
    }

    func testConversationFeatureRepliesRejectAChangedSession() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let target = DraftTarget(computerID: try XCTUnwrap(store.activeComputer?.id), sessionID: "a")
        await transport.holdNextRequest("session.tool")
        let pending = Task { () -> Bool in
            do {
                _ = try await store.conversationRequest("session.tool", parameters: ["seq": .number(1)], target: target)
                return false
            } catch { return true }
        }
        await transport.waitForRequest("session.tool")
        await store.selectSession(try XCTUnwrap(store.sessions.first { $0.id == "b" }))
        await transport.finishRequest("session.tool")
        let rejected = await pending.value
        XCTAssertTrue(rejected)
    }

    func testQueueSnapshotActionsAndSessionIsolation() async throws {
        let transport = StoreTransportFixture()
        await transport.setQueue("a", texts: ["desktop follow up"])
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let queued = try XCTUnwrap(store.queuedMessages.first)
        XCTAssertEqual(queued.text, "desktop follow up")
        try await store.updateQueuedMessage(queued, action: "edit", text: "edited")
        XCTAssertEqual(store.queuedMessages.first?.text, "edited")
        XCTAssertNil(store.updatingQueueItemID)
        await transport.failNextRequest("session.queue.update", with: .remote("UPSTREAM_ERROR"))
        do {
            try await store.updateQueuedMessage(queued, action: "remove")
            XCTFail("A rejected queue operation must remain visible.")
        } catch {}
        XCTAssertEqual(store.queuedMessages.first?.text, "edited")
        XCTAssertNil(store.updatingQueueItemID)
        try await store.updateQueuedMessage(queued, action: "remove")
        XCTAssertTrue(store.queuedMessages.isEmpty)
        await transport.setQueue("a", texts: ["new desktop item"])
        await transport.emitSnapshot("a", text: "a")
        XCTAssertEqual(store.queuedMessages.first?.text, "new desktop item")
        await store.selectSession(try XCTUnwrap(store.sessions.first { $0.id == "b" }))
        XCTAssertTrue(store.queuedMessages.isEmpty)
    }

    func testQueueActionReplyCannotReplaceAnotherSessionsQueue() async throws {
        let transport = StoreTransportFixture()
        await transport.setQueue("a", texts: ["first"])
        await transport.setQueue("b", texts: ["second"])
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let message = try XCTUnwrap(store.queuedMessages.first)
        await transport.holdNextRequest("session.queue.update")
        let pending = Task { try? await store.updateQueuedMessage(message, action: "remove") }
        await transport.waitForRequest("session.queue.update")
        await store.selectSession(try XCTUnwrap(store.sessions.first { $0.id == "b" }))
        await transport.finishRequest("session.queue.update")
        await pending.value
        XCTAssertEqual(store.queuedMessages.first?.text, "second")
        XCTAssertNil(store.updatingQueueItemID)
    }

    func testSearchKeepsTheLatestQueryWhenAnOlderRequestFinishesLater() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let search = SessionSearchModel()
        search.query = "first phrase"
        await transport.holdNextRequest("session.search")
        let first = Task { await search.load(using: store) }
        await transport.waitForRequest("session.search")

        search.query = "second phrase"
        await search.load(using: store)
        XCTAssertEqual(search.results.first?.snippet, "second phrase")
        await transport.finishRequest("session.search")
        await first.value
        XCTAssertEqual(search.results.first?.snippet, "second phrase")

        await search.load(using: store)
        let requests = await transport.requestCount("session.search")
        XCTAssertEqual(requests, 2)
        XCTAssertFalse(search.isLoading)
    }

    func testClearingSearchDiscardsAnInFlightReply() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let search = SessionSearchModel()
        search.query = "message content"
        await transport.holdNextRequest("session.search")
        let pending = Task { await search.load(using: store) }
        await transport.waitForRequest("session.search")
        search.reset()
        await transport.finishRequest("session.search")
        await pending.value
        XCTAssertTrue(search.query.isEmpty)
        XCTAssertTrue(search.results.isEmpty)
        XCTAssertFalse(search.isLoading)
    }

    func testStartupKeepsHomeWhileRestoringAndAuthenticatingSavedComputer() async {
        let repository = StoreComputerFixture()
        let transport = StoreTransportFixture()
        await repository.holdNextLoad()
        await transport.holdNextConnection()
        let store = DuduStore(repository: repository, client: transport)
        XCTAssertFalse(store.showsConnectionGuide)

        let startup = Task { await store.start() }
        await repository.waitForLoad()
        XCTAssertTrue(store.isRestoring)
        XCTAssertFalse(store.showsConnectionGuide)

        await repository.finishLoad()
        await transport.waitForConnection()
        XCTAssertEqual(store.status, .connecting)
        XCTAssertFalse(store.isRestoring)
        XCTAssertFalse(store.showsConnectionGuide)
        XCTAssertEqual(store.activeComputer?.id, "local-fixture")

        await transport.finishConnection()
        await startup.value
        XCTAssertEqual(store.status, .connected)
        XCTAssertFalse(store.showsConnectionGuide)
    }

    func testConnectionAvailabilityDistinguishesSuspensionFromConfirmedFailure() async {
        let transport = StoreTransportFixture()
        await transport.holdNextConnection()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        store.foregroundFailureNoticeDelay = { _ in }
        XCTAssertFalse(store.isComputerUnavailable)

        let startup = Task { await store.start() }
        await transport.waitForConnection()
        XCTAssertEqual(store.status, .connecting)
        XCTAssertFalse(store.isComputerUnavailable, "The initial connection has not failed.")
        await transport.finishConnection()
        await startup.value

        await transport.emitDisconnect()
        await store.foregroundFailureNoticeTask?.value
        XCTAssertTrue(store.isComputerUnavailable, "A foreground connection loss is a confirmed failure.")
        await transport.failConnections(with: .connectionFailed)
        await transport.holdNextConnection()
        let retry = Task { await store.reconnect() }
        await transport.waitForConnection()
        XCTAssertNil(store.connectionFailure)
        XCTAssertTrue(store.isComputerUnavailable, "Retrying must retain the confirmed failure.")
        await transport.finishConnection()
        await retry.value
        XCTAssertTrue(store.isComputerUnavailable)

        store.suspend()
        XCTAssertEqual(store.status, .disconnected)
        XCTAssertFalse(store.isComputerUnavailable, "Background suspension is not an unavailable computer.")

        await transport.holdNextConnection()
        let resumed = Task { await store.start() }
        await transport.waitForConnection()
        XCTAssertFalse(store.isComputerUnavailable, "A new foreground visit checks the connection first.")
        await transport.finishConnection()
        await resumed.value
        await store.foregroundFailureNoticeTask?.value
        XCTAssertTrue(store.isComputerUnavailable, "A failed foreground check must still report the outage.")

        await transport.failConnections(with: nil)
        await transport.holdNextConnection()
        let recovered = Task { await store.reconnect() }
        await transport.waitForConnection()
        XCTAssertTrue(store.isComputerUnavailable)
        await transport.finishConnection()
        await recovered.value
        XCTAssertEqual(store.status, .connected)
        XCTAssertFalse(store.isComputerUnavailable)
        store.suspend()
    }

    func testForegroundFailureNoticeKeepsItsFirstDeadlineAcrossAutomaticRetries() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        let (deadline, clock) = AsyncStream<Void>.makeStream()
        store.foregroundFailureNoticeDelay = { _ in
            var ticks = deadline.makeAsyncIterator()
            _ = await ticks.next()
        }
        await store.start()
        await transport.failConnections(with: .connectionFailed)
        await transport.emitDisconnect()
        let firstNotice = store.foregroundFailureNoticeTask
        XCTAssertNotNil(firstNotice)
        XCTAssertFalse(store.isComputerUnavailable)

        await store.reconnect(automatically: true)
        XCTAssertFalse(store.isComputerUnavailable)
        await transport.holdNextConnection()
        let retry = Task { await store.reconnect(automatically: true) }
        await transport.waitForConnection()
        XCTAssertNil(store.connectionFailure)
        clock.yield(())
        await firstNotice?.value
        XCTAssertTrue(store.isComputerUnavailable, "The first deadline still applies during a retry.")

        await transport.failConnections(with: nil)
        await transport.finishConnection()
        await retry.value
        XCTAssertEqual(store.status, .connected)
        XCTAssertFalse(store.isComputerUnavailable)
        store.suspend()
        clock.finish()
    }

    func testFirstLaunchWithoutSavedComputerShowsGuideAfterRestore() async {
        let store = DuduStore(repository: StoreComputerFixture(paired: false), client: StoreTransportFixture())
        XCTAssertFalse(store.showsConnectionGuide)

        await store.start()

        XCTAssertFalse(store.isRestoring)
        XCTAssertTrue(store.computers.isEmpty)
        XCTAssertTrue(store.showsConnectionGuide)
    }

    func testCancelledRestoreFailureDoesNotShowGuideAfterBackgrounding() async {
        let repository = StoreComputerFixture()
        await repository.holdNextLoad()
        await repository.failNextLoad(with: .storage)
        let store = DuduStore(repository: repository, client: StoreTransportFixture())
        let startup = Task { await store.start() }
        await repository.waitForLoad()

        store.suspend()
        await repository.finishLoad()
        await startup.value

        XCTAssertEqual(store.status, .disconnected)
        XCTAssertFalse(store.showsConnectionGuide)
    }

    func testRejectedPairingPreservesComputerAndStopsAutomaticRetries() async throws {
        let transport = StoreTransportFixture()
        await transport.failConnections(with: .remote("AUTH_FAILED"))
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)

        await store.start()
        try await Task.sleep(nanoseconds: 1_150_000_000)

        XCTAssertEqual(store.status, .disconnected)
        XCTAssertEqual(store.computers.count, 1)
        XCTAssertEqual(store.activeComputer?.id, "local-fixture")
        XCTAssertEqual(store.connectionFailure, .remote("AUTH_FAILED"))
        XCTAssertEqual(store.error, DuduFailure.remote("AUTH_FAILED").localizedDescription)
        XCTAssertTrue(store.showsConnectionGuide)
        let attempts = await transport.connectionCount()
        XCTAssertEqual(attempts, 1)

        await transport.failConnections(with: nil)
        await transport.holdNextConnection()
        let retry = Task { await store.reconnect() }
        await transport.waitForConnection()
        XCTAssertEqual(store.status, .connecting)
        XCTAssertTrue(store.showsConnectionGuide)
        await transport.finishConnection()
        await retry.value

        XCTAssertEqual(store.status, .connected)
        XCTAssertNil(store.connectionFailure)
        XCTAssertFalse(store.showsConnectionGuide)
    }

    func testLostConnectionAndFailedRetryKeepConversationVisible() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.failConnections(with: .remote("AUTH_FAILED"))

        await transport.emitDisconnect()
        XCTAssertEqual(store.status, .disconnected)
        XCTAssertFalse(store.showsConnectionGuide)
        XCTAssertEqual(store.messages.first?.text, "a")
        await store.reconnect()

        XCTAssertEqual(store.status, .disconnected)
        XCTAssertFalse(store.showsConnectionGuide)
        XCTAssertEqual(store.messages.first?.text, "a")
        XCTAssertEqual(store.connectionFailure, .remote("AUTH_FAILED"))
    }

    func testOfflineSendWaitsThroughBackgroundingAndReconnectsWithTheSameIdentity() async throws {
        let transport = StoreTransportFixture()
        let cache = MemoryConversationStorage()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport, conversationStorage: cache)
        await store.start()
        await transport.emitDisconnect()
        let target = DraftTarget(computerID: "local-fixture", sessionID: "a")
        store.messageDrafts[target] = "send when connected"
        let visible = expectation(description: "The offline message is handed to its pending row.")
        let observation = store.$acceptedSubmissions.filter { !$0.isEmpty }.prefix(1)
            .sink { _ in visible.fulfill() }
        let sending = Task {
            try await store.send(text: "send when connected") {
                store.messageDrafts[target] = nil
            }
        }
        await fulfillment(of: [visible], timeout: 2)
        let submission = try XCTUnwrap(store.acceptedSubmissions.first)
        XCTAssertFalse(store.isSending, "The box is free while the message waits.")
        XCTAssertNil(store.error)
        let offlineSends = await transport.requestCount("session.send")
        XCTAssertEqual(offlineSends, 0, "A disconnected route must not receive a request.")
        await store.flushConversationCache()
        let recovery = await cache.load(for: target.computerID)
        XCTAssertNil(recovery?.drafts[target.sessionID], "A message on its way is never a draft.")

        store.suspend()
        XCTAssertEqual(store.acceptedSubmissions.first?.requestId, submission.requestId)
        await transport.holdNextRequest("session.send")
        let reconnect = Task { await store.start() }
        await transport.waitForRequest("session.send")
        let params = await transport.sendParams()
        XCTAssertEqual(params.last?["requestId"]?.stringValue, submission.requestId)
        XCTAssertEqual(params.last?["id"]?.stringValue, target.sessionID)
        await transport.finishRequest("session.send")
        try await sending.value
        await reconnect.value
        XCTAssertFalse(store.isSending)
        XCTAssertNil(store.error)
        await transport.emitSubmissionSnapshot("a", admitted: [(submission.requestId, submission.text)])
        XCTAssertTrue(store.acceptedSubmissions.isEmpty)
        XCTAssertEqual(store.displayedTranscriptRows.count, 1)
        XCTAssertNil(store.messageDrafts[target])
        observation.cancel()
        store.suspend()
    }

    func testOfflineSendStaysWithItsConversationWhileOtherConversationsAreOpened() async throws {
        let transport = StoreTransportFixture()
        let cache = MemoryConversationStorage()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport, conversationStorage: cache)
        await store.start()
        await transport.emitDisconnect()
        let target = DraftTarget(computerID: "local-fixture", sessionID: "a")
        let images = [UploadAttachment(id: "photo", name: "photo.png", mimeType: "image/png", dataBase64: "AAAA")]
        let files = [UploadedFile(receiptId: "receipt", name: "video.mp4", bytes: 3)]
        let visible = expectation(description: "The disconnected send is visible before navigating away.")
        let observation = store.$acceptedSubmissions.filter { !$0.isEmpty }.prefix(1)
            .sink { _ in visible.fulfill() }
        let sending = Task {
            try await store.send(text: "keep sending", attachments: images, files: files) {
                store.messageDrafts[target] = nil
            }
        }
        await fulfillment(of: [visible], timeout: 2)
        let original = try XCTUnwrap(store.acceptedSubmissions.first)
        await store.selectSession(session("b"))
        XCTAssertTrue(store.acceptedSubmissions.isEmpty, "Another conversation cannot show this pending message.")
        XCTAssertFalse(store.isSending)
        await store.selectSession(session("a"))
        XCTAssertEqual(store.acceptedSubmissions, [original], "Navigation must retain the message and attachments.")
        XCTAssertNil(store.messageDrafts[target], "An in-flight message cannot reappear in the composer.")
        guard store.acceptedSubmissions.first?.requestId == original.requestId else {
            _ = try? await sending.value
            observation.cancel()
            store.suspend()
            return
        }
        await store.selectSession(session("b"))
        await store.flushConversationCache()
        let recovery = await cache.load(for: target.computerID)
        XCTAssertNil(recovery?.drafts[target.sessionID], "The message waits in the outbox, never in the draft.")

        await transport.holdNextRequest("session.send")
        let reconnect = Task { await store.reconnect() }
        await transport.waitForRequest("session.send")
        let requests = await transport.sendParams()
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(requests.first?["id"]?.stringValue, target.sessionID)
        XCTAssertEqual(requests.first?["requestId"]?.stringValue, original.requestId)
        XCTAssertEqual(requests.first?["attachments"]?.arrayValue?.count, 2)
        XCTAssertEqual(store.selectedSession?.id, "b", "Delivering must not navigate back to the destination.")
        XCTAssertFalse(store.isSending, "The active conversation has no pending send.")
        await transport.finishRequest("session.send")
        try await sending.value
        await reconnect.value
        await store.selectSession(session("a"))
        XCTAssertEqual(store.acceptedSubmissions, [original], "The receipt waits for matching history confirmation.")
        await transport.emitSubmissionSnapshot("a", admitted: [(original.requestId, original.text)])
        XCTAssertTrue(store.acceptedSubmissions.isEmpty)
        XCTAssertNil(store.messageDrafts[target])
        observation.cancel()
        store.suspend()
    }

    func testUnloadedOfflineConversationIsNotBlankAndIsNotSavedAsEmptyHistory() async throws {
        let transport = StoreTransportFixture()
        let cache = MemoryConversationStorage()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport, conversationStorage: cache)
        await store.start()
        store.suspend()
        await store.selectSession(session("uncached"))
        XCTAssertTrue(store.messages.isEmpty)
        XCTAssertNil(store.transcript)
        XCTAssertFalse(store.isLoadingSession)
        XCTAssertFalse(store.isBlankSession, "Missing offline history is unknown, not an editable new conversation.")
        await store.flushConversationCache()
        let snapshot = await cache.load(for: "local-fixture")
        XCTAssertNil(snapshot?.detail, "An unreceived detail must not become authoritative empty history on disk.")
        XCTAssertEqual(snapshot?.selection?.id, "uncached")
        XCTAssertFalse(snapshot?.recentDetails?.contains { $0.session.id == "uncached" } ?? true)
        let offlineTransport = StoreTransportFixture()
        await offlineTransport.failConnections(with: .connectionFailed)
        let restored = DuduStore(repository: StoreComputerFixture(), client: offlineTransport, conversationStorage: cache)
        await restored.start()
        XCTAssertEqual(restored.selectedSession?.id, "uncached", "Restoration retains the selection separately from received history.")
        XCTAssertFalse(restored.isBlankSession)
        restored.suspend()

        await store.start()
        await store.selectSession(session("uncached"))
        await transport.emitEmptySnapshot("uncached")
        XCTAssertTrue(store.isBlankSession, "A received empty snapshot still allows choosing the new conversation's context.")
        await store.selectSession(session("b"))
        store.suspend()
        await store.selectSession(session("uncached"))
        XCTAssertTrue(store.isBlankSession, "Confirmed empty history can be retained like every other loaded conversation.")
    }

    func testUnknownSendResultWaitsForReconnectWithoutLeakingToAnotherComputer() async throws {
        for switchComputer in [false, true] {
            let transport = StoreTransportFixture()
            let store = DuduStore(repository: StoreComputerFixture(), client: transport)
            await store.start()
            let target = DraftTarget(computerID: "local-fixture", sessionID: "a")
            store.messageDrafts[target] = "keep this draft"
            await transport.failNextRequest("session.send", with: .resultUnknown, disconnecting: true)
            await transport.holdNextRequest("session.send")
            let sending = Task { () -> DuduFailure? in
                do {
                    try await store.send(text: "keep this draft") {
                        store.messageDrafts[target] = nil
                    }
                    return nil
                } catch {
                    return error as? DuduFailure
                }
            }
            await transport.waitForRequest("session.send")
            let originalParams = await transport.sendParams()
            if switchComputer { store.activeComputer?.id = "another-computer" }
            await transport.finishRequest("session.send")
            if switchComputer {
                let failure = await sending.value
                XCTAssertNil(failure)
                XCTAssertTrue(store.acceptedSubmissions.isEmpty, "Another computer does not show it.")
                XCTAssertNil(store.messageDrafts[target], "It waits in its own computer's outbox, never in the box.")
                XCTAssertNil(store.error, "An earlier computer's failure must not appear here.")
                let sends = await transport.requestCount("session.send")
                XCTAssertEqual(sends, 1)
            } else {
                await transport.holdNextRequest("session.send")
                let reconnect = Task { await store.reconnect() }
                await transport.waitForRequest("session.send")
                let retriedParams = await transport.sendParams()
                XCTAssertEqual(retriedParams.count, 2)
                XCTAssertEqual(retriedParams.first, retriedParams.last, "Retry the same identified input, including attachments.")
                XCTAssertEqual(store.acceptedSubmissions.count, 1)
                XCTAssertNil(store.error)
                await transport.finishRequest("session.send")
                let failure = await sending.value
                await reconnect.value
                XCTAssertNil(failure)
                let requestID = try XCTUnwrap(originalParams.first?["requestId"]?.stringValue)
                await transport.emitSubmissionSnapshot("a", admitted: [(requestID, "keep this draft")])
                XCTAssertTrue(store.acceptedSubmissions.isEmpty)
                XCTAssertEqual(store.displayedTranscriptRows.count, 1)
                XCTAssertNil(store.messageDrafts[target])
            }
            store.suspend()
        }
    }

    func testOfflineSendStaysPendingWhenPairingIsRejected() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.emitDisconnect()
        let target = DraftTarget(computerID: "local-fixture", sessionID: "a")
        let visible = expectation(description: "The offline input is visible.")
        let observation = store.$acceptedSubmissions.filter { !$0.isEmpty }.prefix(1)
            .sink { _ in visible.fulfill() }
        try await store.send(text: "keep this")
        await fulfillment(of: [visible], timeout: 2)
        await transport.failConnections(with: .remote("AUTH_FAILED"))
        await store.reconnect()
        await store.waitForDeliveries()
        XCTAssertEqual(store.acceptedSubmissions.map(\.text), ["keep this"], "It stays in the conversation until it can be sent.")
        XCTAssertFalse(store.isSending)
        XCTAssertNil(store.messageDrafts[target], "Nothing goes back into the box.")
        let sends = await transport.requestCount("session.send")
        XCTAssertEqual(sends, 0)
        observation.cancel()
        store.suspend()
    }

    func testNetworkCallbackDuringReconnectCannotCancelTheConnection() async throws {
        let transport = StoreTransportFixture()
        let network = StoreNetworkFixture()
        let store = DuduStore(
            repository: StoreComputerFixture(), client: transport, networkMonitor: network
        )
        await store.start()
        await store.selectSession(session("b"))
        let originalMessages = store.messages
        let target = DraftTarget(computerID: "local-fixture", sessionID: "b")
        store.messageDrafts[target] = "keep this draft"
        var failures: [String] = []
        let feedback = store.$error.compactMap { $0 }.sink { failures.append($0) }
        let connected = expectation(description: "The network reconnect finishes without cancellation.")
        let observation = store.$status.dropFirst().filter { $0 == .connected }.prefix(1)
            .sink { _ in connected.fulfill() }

        await transport.holdNextConnection()
        network.emitChange()
        await transport.waitForConnection()
        network.emitChange()
        try await Task.sleep(for: .milliseconds(400))
        await transport.finishConnection()
        await fulfillment(of: [connected], timeout: 2)
        let count = await transport.connectionCount()
        let cancelled = await transport.cancelledConnectionCount()
        XCTAssertEqual(count, 2)
        XCTAssertEqual(cancelled, 0)
        XCTAssertTrue(failures.isEmpty)
        XCTAssertEqual(store.selectedSession?.id, "b")
        XCTAssertEqual(store.messages, originalMessages)
        XCTAssertEqual(store.messageDrafts[target], "keep this draft")
        store.suspend()
        withExtendedLifetime((feedback, observation)) {}
    }

    func testAutomaticRetriesAndAManualReconnectTellAFailedConnectionByTheStripNotByAnError() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        store.foregroundFailureNoticeDelay = { _ in }
        await store.start()
        let originalMessages = store.messages
        var failures: [String] = []
        let feedback = store.$error.compactMap { $0 }.sink { failures.append($0) }
        await transport.failConnections(with: .connectionFailed)
        await transport.holdNextConnection()
        await transport.emitDisconnect()
        XCTAssertNil(store.error)
        XCTAssertEqual(store.connectionFailure, .disconnected)

        for _ in 0..<2 {
            await transport.waitForConnection()
            let failed = expectation(description: "The automatic retry records its connection failure.")
            let observation = store.$status.dropFirst().filter { $0 == .disconnected }.prefix(1)
                .sink { _ in failed.fulfill() }
            await transport.holdNextConnection()
            await transport.finishConnection()
            await fulfillment(of: [failed], timeout: 2)
            XCTAssertEqual(store.connectionFailure, .connectionFailed)
            XCTAssertNil(store.error)
            XCTAssertEqual(store.messages, originalMessages)
            XCTAssertFalse(store.showsConnectionGuide)
            withExtendedLifetime(observation) {}
        }
        XCTAssertTrue(failures.isEmpty)
        await transport.finishConnection()
        await transport.stopHoldingConnections()
        await store.reconnect()
        // A failed manual reconnect is told as the automatic ones are, by the connection strip (`isComputerUnavailable`), not by an error: it is a failure that goes on being retried.
        // (`reportsFailure ||` was taken out of `start` on 2026-11-18, with the strip of 2026-11-17; this test still asked for the old error until 2026-11-24.)
        XCTAssertNil(store.error)
        XCTAssertEqual(store.connectionFailure, .connectionFailed)
        await store.foregroundFailureNoticeTask?.value
        XCTAssertTrue(store.isComputerUnavailable)
        XCTAssertTrue(failures.isEmpty)
        store.suspend()
        withExtendedLifetime(feedback) {}
    }

    func testCancelledConnectionDoesNotBecomeAConnectionFailureToast() async {
        let transport = StoreTransportFixture()
        await transport.holdNextConnection()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        let startup = Task { await store.start() }
        await transport.waitForConnection()
        startup.cancel()
        await transport.finishConnection()
        await startup.value
        XCTAssertNil(store.error)
        XCTAssertNil(store.connectionFailure)
        XCTAssertEqual(store.status, .disconnected)
        store.suspend()
    }

    func testColdLaunchRestoresLastConversationAndDraftFromDiskBeforeNetwork() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let firstTransport = StoreTransportFixture()
        let first = DuduStore(
            repository: StoreComputerFixture(), client: firstTransport,
            conversationStorage: FileConversationStorage(directory: directory)
        )
        await first.start()
        await first.selectSession(session("b"))
        await firstTransport.emitTranscriptSnapshot("b")
        first.messageDrafts[DraftTarget(computerID: "local-fixture", sessionID: "b")] = "继续这里"
        await first.flushConversationCache()

        let transport = StoreTransportFixture()
        await transport.holdNextConnection()
        await transport.holdWatch("b")
        let restored = DuduStore(
            repository: StoreComputerFixture(), client: transport,
            conversationStorage: FileConversationStorage(directory: directory)
        )
        let startup = Task { await restored.start() }
        await transport.waitForConnection()
        XCTAssertEqual(restored.selectedSession?.id, "b")
        XCTAssertEqual(restored.transcript?.entries.last?.text, "你好呀")
        XCTAssertFalse(restored.transcriptRows.isEmpty)
        XCTAssertEqual(restored.goal?.objective, "ship it")
        XCTAssertEqual(restored.messageDrafts[DraftTarget(computerID: "local-fixture", sessionID: "b")], "继续这里")
        XCTAssertFalse(restored.showsConnectionGuide)

        await transport.finishConnection()
        await transport.waitForWatch("b")
        XCTAssertEqual(restored.transcript?.entries.last?.text, "你好呀")
        await transport.finishWatch("b", text: "fresh history")
        await startup.value
        XCTAssertEqual(restored.selectedSession?.id, "b")
        XCTAssertEqual(restored.messages.last?.text, "fresh history")
        await restored.flushConversationCache()
    }

    func testEarlierPageCanSupplyTheBoardMessageWhileReadReceiptWaits() async throws {
        let transport = StoreTransportFixture()
        let reply = TranscriptEntry(type: "assistant", id: "reply", seq: 12, text: "Earlier reply")
        let tail = Transcript(entries: [TranscriptEntry(type: "assistant", id: "tool", seq: 100)],
                              turns: [], beforeSeq: 100, throughSeq: 110, hasMore: true, synchronized: true)
        let page = ConversationPage(transcript: Transcript(entries: [reply], turns: [], beforeSeq: 0,
                                                            throughSeq: 110, hasMore: false, synchronized: true))
        let cached = Transcript(entries: [reply], turns: [], beforeSeq: 0, throughSeq: 15, hasMore: false, synchronized: true)
        try await transport.setHistory("b", transcript: cached)
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await store.selectSession(session("b"))
        await store.selectSession(session("a"))
        try await transport.setHistory("b", transcript: tail, page: page)
        await store.selectSession(session("b"), position: BoardMessagePosition(sessionID: "b", seq: 12, entryID: nil, entries: [reply]))
        XCTAssertTrue(store.isAwaitingPreview)
        XCTAssertFalse(store.canReadConversation)
        XCTAssertEqual(store.earlierHistoryBoundary, 100)
        try await store.loadEarlierHistory(target: DraftTarget(computerID: "local-fixture", sessionID: "b"))
        XCTAssertTrue(store.canReadConversation)
        XCTAssertEqual(store.transcript?.entries.map(\.id), ["reply", "tool"])
        XCTAssertNil(store.earlierHistoryBoundary)
    }

    func testChangingConversationWhileWaitingForScrollIdleDiscardsThePreparedPage() async throws {
        let transport = StoreTransportFixture()
        let tail = Transcript(entries: [TranscriptEntry(type: "user", id: "recent", seq: 100, text: "recent")],
                              turns: [], beforeSeq: 100, throughSeq: 110, hasMore: true)
        let page = ConversationPage(transcript: Transcript(entries: [
            TranscriptEntry(type: "user", id: "earlier", seq: 1, text: "earlier")
        ], turns: [], beforeSeq: 0, throughSeq: 110, hasMore: false))
        try await transport.setHistory("a", transcript: tail, page: page)
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let target = DraftTarget(computerID: "local-fixture", sessionID: "a")
        try await store.loadEarlierHistory(target: target, beforeApply: {
            XCTAssertEqual(store.transcript?.entries.map(\.id), ["recent"])
            await store.selectSession(self.session("b"))
        }, willApply: { XCTFail("An outdated page must not capture the new conversation's anchor") })
        XCTAssertEqual(store.selectedSession?.id, "b")
        XCTAssertNil(store.historyLoadTarget)
        XCTAssertFalse(store.transcript?.entries.contains { $0.id == "earlier" } == true)
    }

    func testRecentConversationsKeepPagedHistoryAcrossSwitchesAndColdLaunch() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let tail = Transcript(entries: [
            TranscriptEntry(type: "user", id: "recent", seq: 100, text: "recent")
        ], turns: [], beforeSeq: 100, throughSeq: 110, hasMore: true)
        let earlier = ConversationPage(transcript: Transcript(entries: [
            TranscriptEntry(type: "user", id: "earlier", seq: 1, text: "earlier")
        ], turns: [], beforeSeq: 0, throughSeq: 110, hasMore: false))
        let transport = StoreTransportFixture()
        try await transport.setHistory("a", transcript: tail, page: earlier)
        let first = DuduStore(
            repository: StoreComputerFixture(), client: transport,
            conversationStorage: FileConversationStorage(directory: directory)
        )
        await first.start()
        let target = DraftTarget(computerID: "local-fixture", sessionID: "a")
        await transport.holdNextRequest("session.page")
        let page = Task { try await first.loadEarlierHistory(target: target) }
        await transport.waitForRequest("session.page")
        XCTAssertEqual(first.historyLoadTarget, target)
        try await first.loadEarlierHistory(target: target)
        let requestCount = await transport.requestCount("session.page")
        XCTAssertEqual(requestCount, 1)
        await transport.finishRequest("session.page")
        try await page.value
        XCTAssertEqual(first.transcript?.entries.map(\.id), ["earlier", "recent"])
        await first.selectSession(session("b"))
        await transport.holdWatch("a")
        let selection = Task { await first.selectSession(self.session("a")) }
        await transport.waitForWatch("a")
        XCTAssertTrue(first.isLoadingSession)
        XCTAssertEqual(first.transcript?.entries.map(\.id), ["earlier", "recent"])
        await transport.finishWatch("a", text: "refreshed")
        await selection.value
        XCTAssertEqual(first.transcript?.beforeSeq, 0)
        XCTAssertEqual(first.transcript?.hasMore, false)
        await first.flushConversationCache()

        let refresh = StoreTransportFixture()
        try await refresh.setHistory("a", transcript: tail)
        await refresh.holdNextConnection()
        let restored = DuduStore(
            repository: StoreComputerFixture(), client: refresh,
            conversationStorage: FileConversationStorage(directory: directory)
        )
        let startup = Task { await restored.start() }
        await refresh.waitForConnection()
        XCTAssertEqual(restored.transcript?.entries.map(\.id), ["earlier", "recent"])
        await refresh.finishConnection()
        await startup.value
        XCTAssertEqual(restored.transcript?.entries.map(\.id), ["earlier", "recent"])
        try await restored.loadEarlierHistory(target: target)
        let repeatedPages = await refresh.requestCount("session.page")
        XCTAssertEqual(repeatedPages, 0)
        await refresh.holdWatch("b")
        let cachedSelection = Task { await restored.selectSession(self.session("b")) }
        await refresh.waitForWatch("b")
        XCTAssertEqual(restored.messages.first?.text, "b")
        await refresh.finishWatch("b", text: "new b")
        await cachedSelection.value
        XCTAssertEqual(restored.messages.first?.text, "new b")
    }

    func testWatchFailureKeepsPersistedContent() async throws {
        let cache = MemoryConversationStorage()
        await cache.save(cachedConversation())
        let transport = StoreTransportFixture()
        await transport.failNextRequest("session.watch", with: .timedOut)
        let store = DuduStore(repository: StoreComputerFixture(), client: transport, conversationStorage: cache)

        await store.start()

        XCTAssertEqual(store.selectedSession?.id, "b")
        XCTAssertEqual(store.messages.first?.text, "cached history")
        XCTAssertNotNil(store.error)
        XCTAssertFalse(store.showsConnectionGuide)
        await store.flushConversationCache()
    }

    func testMissingPersistedSessionFallsBackToAvailableConversation() async {
        let cache = MemoryConversationStorage()
        await cache.save(cachedConversation(sessionID: "removed"))
        let transport = StoreTransportFixture()
        await transport.failNextRequest("session.watch", with: .remote("NOT_FOUND"))
        let store = DuduStore(repository: StoreComputerFixture(), client: transport, conversationStorage: cache)

        await store.start()

        XCTAssertEqual(store.selectedSession?.id, "a")
        XCTAssertEqual(store.messages.first?.text, "a")
        await store.flushConversationCache()
    }

    func testPersistedNewTaskHomeDoesNotSelectFirstConversation() async {
        let cache = MemoryConversationStorage()
        let first = DuduStore(repository: StoreComputerFixture(), client: StoreTransportFixture(), conversationStorage: cache)
        await first.start()
        first.beginNewTask()
        await first.flushConversationCache()
        let restored = DuduStore(repository: StoreComputerFixture(), client: StoreTransportFixture(), conversationStorage: cache)

        await restored.start()

        XCTAssertTrue(restored.isChoosingWorkspace)
        XCTAssertNil(restored.selectedSession)
        XCTAssertTrue(restored.messages.isEmpty)
        await restored.flushConversationCache()
    }

    func testAnotherComputersCacheDoesNotAppearDuringStartup() async {
        let cache = MemoryConversationStorage()
        await cache.save(cachedConversation(computerID: "other-computer"))
        let transport = StoreTransportFixture()
        await transport.holdNextConnection()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport, conversationStorage: cache)
        let startup = Task { await store.start() }
        await transport.waitForConnection()

        XCTAssertNil(store.selectedSession)
        XCTAssertTrue(store.messages.isEmpty)
        XCTAssertTrue(store.isLoading)
        XCTAssertFalse(store.isRestoring)
        await transport.finishConnection()
        await startup.value
        await store.flushConversationCache()
    }

    func testRemovingComputerAlsoRemovesQueuedConversationCache() async throws {
        let cache = MemoryConversationStorage()
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport, conversationStorage: cache)
        await store.start()
        await transport.emitSnapshot("a", text: "latest before removal")
        let computer = try XCTUnwrap(store.activeComputer)

        await store.removeComputer(computer)
        await store.flushConversationCache()

        let snapshot = await cache.load(for: computer.id)
        XCTAssertNil(snapshot)
        XCTAssertNil(store.selectedSession)
    }

    func testFailedComputerSwitchCannotLeakItsCacheIntoThePreviousNewTaskHome() async {
        let cache = MemoryConversationStorage()
        await cache.save(cachedConversation(computerID: "other", sessionID: "other-session"))
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport, conversationStorage: cache)
        await store.start()
        store.beginNewTask()
        await transport.failConnections(with: .connectionFailed)
        let other = Computer(
            id: "other", name: "Other computer",
            url: "http://127.0.0.1:3170/?pair=" + String(repeating: "b", count: 43),
            lastUsedAt: 0
        )

        await store.selectComputer(other)

        XCTAssertEqual(store.activeComputer?.id, "local-fixture")
        XCTAssertTrue(store.isChoosingWorkspace)
        XCTAssertNil(store.selectedSession)
        XCTAssertTrue(store.messages.isEmpty)
        await store.flushConversationCache()
    }

    func testSessionSwitchDoesNotWaitForPreviousStreamCleanup() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.delayUnwatch()
        let startedAt = ProcessInfo.processInfo.systemUptime

        await store.selectSession(session("b"))

        XCTAssertEqual(store.selectedSession?.id, "b")
        XCTAssertEqual(store.messages.first?.text, "b")
        XCTAssertLessThan(ProcessInfo.processInfo.systemUptime - startedAt, 0.8)
    }

    func testSessionListShowsLoadingAndCoalescesRefreshes() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let requestCount = await transport.requestCount("session.list")
        await transport.holdNextRequest("session.list")

        let refresh = Task { await store.refreshSessions() }
        await transport.waitForRequest("session.list")
        XCTAssertTrue(store.isLoadingSessions)

        let duplicate = Task { await store.refreshSessions() }
        await Task.yield()
        let countDuringRefresh = await transport.requestCount("session.list")
        XCTAssertEqual(countDuringRefresh, requestCount + 1)

        await transport.finishRequest("session.list")
        await refresh.value
        await duplicate.value
        let finalRequestCount = await transport.requestCount("session.list")
        XCTAssertFalse(store.isLoadingSessions)
        XCTAssertNil(store.sessionsError)
        XCTAssertEqual(finalRequestCount, requestCount + 1)
    }

    func testSessionListFailureKeepsCachedRowsAndCanRetry() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let cachedSessionIDs = store.sessions.map(\.id)
        await transport.failNextRequest("session.list", with: .remote("TEMPORARY"))

        await store.refreshSessions()

        XCTAssertEqual(store.sessions.map(\.id), cachedSessionIDs)
        XCTAssertEqual(store.sessionsError, DuduFailure.remote("TEMPORARY").localizedDescription)
        XCTAssertFalse(store.isLoadingSessions)
        XCTAssertNil(store.error)

        await store.refreshSessions()

        XCTAssertNil(store.sessionsError)
        XCTAssertEqual(store.sessions.map(\.id), ["a", "b", "c"])
    }

    func testCatalogShowsLoadingAndCoalescesRefreshes() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let requestCount = await transport.requestCount("catalog.get")
        await transport.holdNextRequest("catalog.get")

        let refresh = Task { await store.refreshCatalog() }
        await transport.waitForRequest("catalog.get")
        XCTAssertTrue(store.isLoadingCatalog)

        let duplicate = Task { await store.refreshCatalog() }
        await Task.yield()
        let countDuringRefresh = await transport.requestCount("catalog.get")
        XCTAssertEqual(countDuringRefresh, requestCount + 1)

        await transport.finishRequest("catalog.get")
        await refresh.value
        await duplicate.value
        let finalRequestCount = await transport.requestCount("catalog.get")
        XCTAssertFalse(store.isLoadingCatalog)
        XCTAssertNil(store.catalogError)
        XCTAssertEqual(finalRequestCount, requestCount + 1)
    }

    func testCatalogFailureIsScopedAndCanRetry() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let initialModels = store.models
        await transport.failNextRequest("catalog.get", with: .remote("TEMPORARY"))

        await store.refreshCatalog()

        XCTAssertEqual(store.catalogError, DuduFailure.remote("TEMPORARY").localizedDescription)
        XCTAssertFalse(store.isLoadingCatalog)
        XCTAssertNil(store.error)
        XCTAssertEqual(store.models, initialModels)

        await store.refreshCatalog()

        XCTAssertNil(store.catalogError)
        XCTAssertEqual(store.models, initialModels)
    }

    func testStopCoalescesRequestsAndResetsWhenStartingANewTask() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.holdNextRequest("session.stop")
        let stopping = Task { await store.stopSession() }
        await transport.waitForRequest("session.stop")
        XCTAssertTrue(store.isStoppingSession)

        await store.stopSession()
        let requests = await transport.requestCount("session.stop")
        XCTAssertEqual(requests, 1)
        store.beginNewTask()
        XCTAssertFalse(store.isStoppingSession)
        await transport.finishRequest("session.stop")
        await stopping.value
        XCTAssertFalse(store.isStoppingSession)
    }

    func testLateSessionReplyCannotReplaceNewerSelection() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.holdWatch("b")

        let olderSelection = Task { await store.selectSession(session("b")) }
        await transport.waitForWatch("b")
        await store.selectSession(session("c"))
        await transport.finishWatch("b", text: "old result")
        await olderSelection.value

        XCTAssertEqual(store.selectedSession?.id, "c")
        XCTAssertEqual(store.messages.first?.text, "c")
        XCTAssertFalse(store.isLoading)
    }

    func testOpeningReplyCannotOverwriteNewerStreamSnapshot() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.holdWatch("b")

        let selection = Task { await store.selectSession(session("b")) }
        await transport.waitForWatch("b")
        await transport.emitSnapshot("b", text: "new stream value")
        await transport.finishWatch("b", text: "stale opening value")
        await selection.value

        XCTAssertEqual(store.selectedSession?.id, "b")
        XCTAssertEqual(store.messages.first?.text, "new stream value")
        XCTAssertFalse(store.isLoading)
    }

    func testForegroundReconnectRestartsCurrentSessionWatch() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await store.selectSession(session("b"))
        let before = await transport.watchCount("b")
        let cachedMessages = store.messages.map(\.text)

        store.suspend()
        XCTAssertFalse(store.showsConnectionGuide)
        XCTAssertEqual(store.messages.map(\.text), cachedMessages)
        await transport.holdNextConnection()
        let resume = Task { await store.start() }
        await transport.waitForConnection()
        XCTAssertEqual(store.status, .connecting)
        XCTAssertFalse(store.showsConnectionGuide)
        XCTAssertEqual(store.selectedSession?.id, "b")
        XCTAssertEqual(store.messages.map(\.text), cachedMessages)
        await transport.finishConnection()
        await resume.value
        let after = await transport.watchCount("b")

        XCTAssertEqual(store.selectedSession?.id, "b")
        XCTAssertEqual(after, before + 1)
        XCTAssertEqual(store.status, .connected)
        XCTAssertFalse(store.showsConnectionGuide)
    }

    func testReconnectResumesLiveMessagesBeforeTheSessionListReturns() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await store.selectSession(session("b"))
        store.suspend()
        await transport.holdNextRequest("session.list")
        await transport.holdWatch("b")
        let resume = Task { await store.start() }
        let watching = expectation(description: "The selected session resumes while the sidebar list is pending.")
        let observedWatch = Task {
            await transport.waitForWatch("b")
            watching.fulfill()
        }
        await transport.waitForRequest("session.list")
        await fulfillment(of: [watching], timeout: 2)
        XCTAssertEqual(store.selectedSession?.id, "b")
        XCTAssertTrue(store.isLoadingSessions)

        await transport.emitSnapshot("b", text: "message received during reconnect")
        XCTAssertEqual(store.messages.first?.text, "message received during reconnect")
        await transport.finishRequest("session.list")
        await transport.finishWatch("b", text: "older watch response")
        await resume.value
        await observedWatch.value
        XCTAssertEqual(store.messages.first?.text, "message received during reconnect")
        XCTAssertEqual(store.status, .connected)
    }

    func testLateApprovalReplyCannotClearNewSessionApproval() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.emitSnapshot("a", text: "review", approvalID: "old-approval")
        let oldApproval = try XCTUnwrap(store.approvals.first)
        let response = Task { await store.respondToApproval(oldApproval, allow: true) }
        await transport.waitForApprovalResponse()
        await store.respondToApproval(oldApproval, allow: true)

        await store.selectSession(session("b"))
        await transport.emitSnapshot("b", text: "another review", approvalID: "new-approval")
        await transport.finishApprovalResponse()
        await response.value

        let responseCount = await transport.approvalResponseCount()
        XCTAssertEqual(responseCount, 1)
        XCTAssertEqual(store.approvals.map(\.id), ["new-approval"])
        XCTAssertTrue(store.isRespondingApprovals.isEmpty)
    }

    func testAcceptedApprovalDoesNotReappearWhileReplyIsQueued() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.emitSnapshot("a", text: "review", approvalID: "approval")
        let approval = try XCTUnwrap(store.approvals.first)
        let response = Task { await store.respondToApproval(approval, allow: false) }
        await transport.waitForApprovalResponse()
        await transport.finishApprovalResponse()
        await response.value
        await transport.emitSnapshot("a", text: "reply queued", approvalID: "approval")

        XCTAssertTrue(store.approvals.isEmpty)
        XCTAssertTrue(store.isRespondingApprovals.isEmpty)
    }

    func testSnapshotFromEarlierWatchCannotOverwriteReopenedSession() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let oldWatch = await transport.watchID("a")
        await store.selectSession(session("b"))
        await store.selectSession(session("a"))
        await transport.emitSnapshot("a", text: "stale watch", watchID: oldWatch)

        XCTAssertEqual(store.selectedSession?.id, "a")
        XCTAssertEqual(store.messages.first?.text, "a")
    }

    func testPairingQueuedDuringSwitchCannotConnectAfterBackground() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.holdNextConnection()
        let other = Computer(
            id: "another-local-id", name: "Another fixture",
            url: "http://127.0.0.1:3170/?pair=" + String(repeating: "b", count: 43),
            lastUsedAt: 0
        )
        let switching = Task { await store.selectComputer(other) }
        await transport.waitForConnection()
        let pairing = Task {
            try? await store.pair(link: "http://127.0.0.1:3170/?pair=" + String(repeating: "c", count: 43))
        }
        await Task.yield()
        store.suspend()
        await transport.finishConnection()
        await switching.value
        await pairing.value
        let connects = await transport.connectionCount()

        XCTAssertEqual(connects, 2)
        XCTAssertEqual(store.status, .disconnected)
    }

    func testAFirstConnectionThatFailsKeepsWhatItTriedForThePageOfTheFailure() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(paired: false), client: transport)
        await store.start()
        await transport.failConnections(with: .routesUnavailable(onlyLAN: true))
        let link = "http://192.168.31.201:3170/?pair=" + String(repeating: "c", count: 43) + "&name=Studio"
        do {
            try await store.pair(link: link)
            XCTFail("the computer cannot be reached")
        } catch {
            XCTAssertEqual(error as? DuduFailure, .routesUnavailable(onlyLAN: true))
        }
        XCTAssertEqual(store.failedPairing?.link, link, "the retry pairs with this link")
        XCTAssertEqual(store.failedPairing?.address, "192.168.31.201:3170")
        XCTAssertEqual(store.failedPairing?.name, "Studio")
        XCTAssertTrue(store.showsConnectionGuide)
        XCTAssertTrue(store.computers.isEmpty, "nothing is saved for a computer that was never reached")
    }

    func testQueuedForegroundResumeCannotUndoBackgroundSuspension() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        store.resume()
        store.suspend()
        await Task.yield()
        let connects = await transport.connectionCount()

        XCTAssertEqual(connects, 1)
        XCTAssertEqual(store.status, .disconnected)
    }

    func testRunCommandSendsOnlyTheNamedCommandAndReportsTheDesktopReply() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()

        let outcome = await store.runCommand(.plan, argument: "off")
        let compact = await store.runCommand(.compact)

        XCTAssertEqual(outcome, CommandOutcome(isError: false, text: "Plan mode off."))
        XCTAssertEqual(compact, CommandOutcome(isError: false, text: "Plan mode off."))
        let requests = await transport.commandParams()
        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(requests[0]["id"]?.stringValue, "a")
        XCTAssertEqual(requests[0]["command"]?.stringValue, "plan")
        XCTAssertEqual(requests[0]["argument"]?.stringValue, "off")
        XCTAssertEqual(requests[1]["command"]?.stringValue, "compact")
        XCTAssertNil(requests[1]["argument"], "A command without an argument sends none.")
        XCTAssertNil(store.error)
    }

    func testPlanCommandUpdatesImmediatelyAndRejectsSnapshotsFromThePreviousWatch() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let watchID = await transport.watchID(for: "a")
        let previousWatchID = try XCTUnwrap(watchID)
        let draftTarget = DraftTarget(computerID: "local-fixture", sessionID: "a")
        store.messageDrafts[draftTarget] = "Keep this draft"
        let messages = store.messages
        await transport.holdWatch("a")

        let entering = Task { await store.runCommand(.plan) }
        await transport.waitForWatch("a")

        XCTAssertTrue(store.planMode)
        XCTAssertTrue(store.isChangingPlanMode)
        XCTAssertFalse(store.isLoadingSession)
        XCTAssertEqual(store.messages, messages)
        await transport.emitSnapshot("a", text: "stale", watchID: previousWatchID)
        XCTAssertEqual(store.messages, messages)
        XCTAssertTrue(store.planMode)
        _ = await store.runCommand(.plan)
        let pendingRequests = await transport.commandParams()
        XCTAssertEqual(pendingRequests.count, 1)

        await transport.finishWatch("a", text: "a")
        let outcome = await entering.value
        XCTAssertEqual(outcome?.isError, false)
        XCTAssertTrue(store.planMode)
        XCTAssertFalse(store.isChangingPlanMode)
        XCTAssertEqual(store.messageDrafts[draftTarget], "Keep this draft")

        _ = await store.runCommand(.plan, argument: "off")
        XCTAssertFalse(store.planMode)
        XCTAssertFalse(store.isChangingPlanMode)
        let watchCount = await transport.watchCount("a")
        XCTAssertEqual(watchCount, 3)
    }

    func testRefusedPlanCommandPreservesTheModeAndDoesNotReplaceTheWatch() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.emitTranscriptSnapshot("a")
        await transport.setCommandReply(.object(["kind": .string("error"), "text": .string("Plan mode is unavailable.")]))

        let outcome = await store.runCommand(.plan, argument: "off")

        XCTAssertEqual(outcome?.isError, true)
        XCTAssertTrue(store.planMode)
        XCTAssertFalse(store.isChangingPlanMode)
        let watchCount = await transport.watchCount("a")
        XCTAssertEqual(watchCount, 1)
    }

    func testLatePlanCommandCannotChangeAnotherSessionsModeOrWatch() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.holdNextRequest("session.command")
        let entering = Task { await store.runCommand(.plan) }
        await transport.waitForRequest("session.command")
        XCTAssertTrue(store.isChangingPlanMode)

        await store.selectSession(session("b"))
        XCTAssertFalse(store.isChangingPlanMode)
        await transport.finishRequest("session.command")
        let outcome = await entering.value

        XCTAssertNil(outcome)
        XCTAssertEqual(store.selectedSession?.id, "b")
        XCTAssertFalse(store.planMode)
        XCTAssertFalse(store.isChangingPlanMode)
        let watchCount = await transport.watchCount("b")
        XCTAssertEqual(watchCount, 1)
    }

    func testRunCommandSurfacesDesktopRefusalsAsErrorOutcomes() async throws {
        let transport = StoreTransportFixture()
        await transport.setCommandReply(.object([
            "kind": .string("error"), "text": .string("Compaction is unavailable while the session is busy.")
        ]))
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()

        let outcome = await store.runCommand(.compact)

        XCTAssertEqual(outcome?.isError, true)
        XCTAssertEqual(
            CommandText.message(for: .compact, argument: nil, outcome: try XCTUnwrap(outcome)),
            L10n.text("当前无法压缩，请等会话空闲后再试")
        )
        XCTAssertNil(store.error, "A refusal is the caller's message to show, not a transport failure.")
    }

    func testOlderPluginWithoutCommandsAsksForAnUpdate() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.failNextRequest("session.command", with: .remote("UNSUPPORTED"))
        await transport.failNextRequest("file.upload", with: .remote("METHOD_NOT_ALLOWED"))

        let outcome = await store.runCommand(.compact)
        XCTAssertNil(outcome)
        XCTAssertEqual(store.error, L10n.text("请更新电脑端的 Dudu 插件"))

        store.error = nil
        do {
            _ = try await store.uploadFile(PickedFile(name: "notes.txt", url: URL(fileURLWithPath: "/fixture/notes.txt"), bytes: 3))
            XCTFail("An old plugin cannot stage files")
        } catch {
            XCTAssertEqual(store.error, L10n.text("请更新电脑端的 Dudu 插件"))
        }
    }

    func testUploadedFileTravelsToTheNextPromptAsAReceipt() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()

        let file = try await store.uploadFile(PickedFile(name: "notes.txt", url: URL(fileURLWithPath: "/fixture/notes.txt"), bytes: 3))
        try await store.send(text: "看看这个文件", files: [file])

        XCTAssertEqual(file, UploadedFile(receiptId: "receipt-1", name: "notes.txt", bytes: 3))
        let uploads = await transport.uploadParams()
        XCTAssertEqual(uploads.first?["id"]?.stringValue, "a")
        XCTAssertEqual(uploads.first?["name"]?.stringValue, "notes.txt")
        XCTAssertEqual(uploads.first?["bytes"]?.numberValue, 3)
        XCTAssertNil(uploads.first?["data"])
        let sends = await transport.sendParams()
        let attachments = try XCTUnwrap(sends.first?["attachments"]?.arrayValue)
        XCTAssertEqual(attachments.count, 1)
        XCTAssertEqual(attachments.first?["receiptId"]?.stringValue, "receipt-1")
        XCTAssertEqual(attachments.first?["name"]?.stringValue, "notes.txt")
    }

    func testTranscriptSnapshotFeedsRowsGoalAndPlanMode() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        XCTAssertTrue(store.transcriptRows.isEmpty)
        XCTAssertNil(store.goal)
        XCTAssertFalse(store.planMode)
        let revision = store.contentRevision

        await transport.emitTranscriptSnapshot("a")

        XCTAssertEqual(store.transcriptRows.map(\.id), ["user:u1", "turn:turn-1"])
        XCTAssertEqual(store.goal?.phase, "paused")
        XCTAssertEqual(store.goal?.title, L10n.text("已暂停的目标"))
        XCTAssertTrue(store.planMode)
        XCTAssertGreaterThan(store.contentRevision, revision)

        // The same snapshot again changes nothing, so the chat does not re-scroll or re-render.
        let settled = store.contentRevision
        await transport.emitTranscriptSnapshot("a")
        XCTAssertEqual(store.contentRevision, settled)

        // A plain snapshot (old plugin, or the transcript switched off) clears the structured state.
        await transport.emitSnapshot("a", text: "plain")
        XCTAssertTrue(store.transcriptRows.isEmpty)
        XCTAssertNil(store.goal)
        XCTAssertFalse(store.planMode)
    }

    func testSwitchingSessionsDropsTheOpenSessionsGoalAndTranscript() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await transport.emitTranscriptSnapshot("a")
        XCTAssertNotNil(store.goal)

        await store.selectSession(session("b"))

        XCTAssertEqual(store.selectedSession?.id, "b")
        XCTAssertNil(store.goal)
        XCTAssertFalse(store.planMode)
        XCTAssertTrue(store.transcriptRows.isEmpty)
    }

    func testCatalogCarriesChineseNamesReasoningLevelsAndModes() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()

        XCTAssertEqual(store.permissions.map(\.name), [L10n.text("仅可查看"), L10n.text("完全权限")])
        XCTAssertEqual(store.models.first?.efforts?.map(\.id), ["high", "max"])
        XCTAssertEqual(store.presets.map(\.id), ["standard", "minimal"])
        XCTAssertEqual(store.currentPreset?.id, "standard", "The host default shows until the session names a mode.")
    }

    func testProviderDraftSurvivesWorkspaceChoiceAndModelsStayWithinProvider() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        store.beginNewTask()
        XCTAssertEqual(store.currentProvider?.id, "deepseek")
        XCTAssertTrue(store.usesAgentPresets)
        store.chooseDraftPreset("minimal")
        await store.chooseProvider("claude")
        XCTAssertFalse(store.usesAgentPresets)
        store.chooseDraftPreset("standard")
        XCTAssertEqual(store.selectedPresetId, "minimal", "A harness has no mode picker and cannot change the DeepSeek draft mode.")
        XCTAssertEqual(store.selectedModelId, "claude:sonnet")
        XCTAssertEqual(store.currentProviderModels.map(\.id), ["claude:sonnet"])
        XCTAssertNil(store.selectedEffort)

        await store.startTask(in: "w2")
        let requests = await transport.createParams()
        XCTAssertEqual(requests.last?["modelId"]?.stringValue, "claude:sonnet")
        XCTAssertEqual(requests.last?["workspaceId"]?.stringValue, "w2")
        XCTAssertNil(requests.last?["agentPreset"], "DeepSeek's draft mode must not be applied to a harness.")
        let configs = await transport.configureParams()
        XCTAssertTrue(configs.isEmpty, "Provider selection is applied before session.create returns, not afterward.")
    }

    func testProviderCannotChangeAfterFirstMessageAndLateSelectionStaysScoped() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await store.chooseProvider("claude")
        let initial = await transport.configureParams()
        XCTAssertTrue(initial.isEmpty)

        await transport.emitEmptySnapshot("a")
        await transport.holdNextRequest("session.configure")
        let choice = Task { await store.chooseProvider("claude") }
        await transport.waitForRequest("session.configure")
        XCTAssertTrue(store.isChoosingProvider)
        do {
            try await store.send(text: "must wait")
            XCTFail("Sending must wait for the provider switch.")
        } catch {}
        await store.selectSession(session("b"))
        XCTAssertFalse(store.isChoosingProvider)
        XCTAssertNil(store.pendingSessionConfiguration)
        await transport.finishRequest("session.configure")
        await choice.value
        XCTAssertEqual(store.selectedSession?.id, "b")
        XCTAssertNotEqual(store.selectedModelId, "claude:sonnet")
        let sent = await transport.sendParams()
        XCTAssertTrue(sent.isEmpty)
    }

    func testReasoningLevelAndModeAreSentWithTheOpenSession() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()

        await store.configure(reasoningEffort: "max")
        await store.configure(agentPreset: "minimal")

        let requests = await transport.configureParams()
        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(requests[0]["id"]?.stringValue, "a")
        XCTAssertEqual(requests[0]["reasoningEffort"]?.stringValue, "max")
        XCTAssertNil(requests[0]["modelId"])
        XCTAssertEqual(requests[1]["agentPreset"]?.stringValue, "minimal")
        XCTAssertEqual(store.selectedEffort, "max")
        XCTAssertEqual(store.selectedPresetId, "minimal")
        XCTAssertEqual(store.currentPreset?.id, "minimal")
    }

    func testModelChangeRefreshesTheWatchAndCannotBeUndoneByOldSnapshots() async throws {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await store.configure(modelId: "deepseek:v4", reasoningEffort: "max")
        let previousWatch = await transport.watchID(for: "a")
        let previousWatchID = try XCTUnwrap(previousWatch)
        let target = DraftTarget(computerID: "local-fixture", sessionID: "a")
        store.messageDrafts[target] = "Keep this draft"
        let messages = store.messages
        await transport.holdNextRequest("session.configure")
        await transport.holdWatch("a")

        let change = Task { await store.configure(modelId: "claude:sonnet") }
        await transport.waitForRequest("session.configure")
        XCTAssertEqual(store.pendingSessionConfiguration?.modelId, "claude:sonnet")
        let duplicate = await store.configure(modelId: "deepseek:v4")
        XCTAssertFalse(duplicate)
        let requestCount = await transport.requestCount("session.configure")
        XCTAssertEqual(requestCount, 2)

        await transport.finishRequest("session.configure")
        await transport.waitForWatch("a")
        XCTAssertEqual(store.selectedModelId, "claude:sonnet")
        XCTAssertNil(store.selectedEffort)
        await transport.emitSnapshot(
            "a", text: "stale", watchID: previousWatchID, modelId: "deepseek:v4", reasoningEffort: "max"
        )
        XCTAssertEqual(store.messages, messages)
        XCTAssertEqual(store.selectedModelId, "claude:sonnet")
        await transport.finishWatch("a", text: "a")
        let changed = await change.value
        XCTAssertTrue(changed)
        XCTAssertNil(store.pendingSessionConfiguration)
        XCTAssertEqual(store.selectedModelId, "claude:sonnet")
        XCTAssertEqual(store.messageDrafts[target], "Keep this draft")
        let watches = await transport.watchCount("a")
        XCTAssertEqual(watches, 3)
        await transport.emitSnapshot("a", text: "a", modelId: "deepseek:v4", reasoningEffort: "high")
        XCTAssertEqual(store.selectedModelId, "deepseek:v4")
        XCTAssertEqual(store.selectedEffort, "high")
    }

    func testRefusedModelChangeKeepsSelectionAndReportsOnlyToItsEditor() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        await store.configure(modelId: "deepseek:v4", reasoningEffort: "max")
        let watchID = await transport.watchID(for: "a")
        await transport.failNextRequest("session.configure", with: .remote("UPSTREAM_ERROR"))
        var failure: String?

        let changed = await store.configure(modelId: "claude:sonnet", onFailure: { failure = $0 })

        XCTAssertFalse(changed)
        XCTAssertNotNil(failure)
        XCTAssertNil(store.error)
        XCTAssertNil(store.pendingSessionConfiguration)
        XCTAssertEqual(store.selectedModelId, "deepseek:v4")
        XCTAssertEqual(store.selectedEffort, "max")
        let currentWatchID = await transport.watchID(for: "a")
        XCTAssertEqual(currentWatchID, watchID)
    }

    func testNewSessionCarriesProjectModeAndTheBlankConversationToReuse() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()

        await store.createSession(workspaceId: "w2", agentPreset: "minimal", reusing: "blank-1")

        let requests = await transport.createParams()
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(requests[0]["workspaceId"]?.stringValue, "w2")
        XCTAssertEqual(requests[0]["agentPreset"]?.stringValue, "minimal")
        XCTAssertEqual(requests[0]["reuse"]?.stringValue, "blank-1")
        XCTAssertEqual(store.selectedSession?.id, "new-1")
    }

    func testStartingANewSessionOnAnEmptyConversationKeepsIt() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        XCTAssertFalse(store.isBlankSession, "The open conversation has a message.")

        await store.startNewSession(workspaceId: "w1")
        let created = await transport.createParams()
        XCTAssertEqual(created.count, 1, "A conversation with content gets a new session.")

        await transport.emitEmptySnapshot("new-1")
        XCTAssertTrue(store.isBlankSession)
        await store.startNewSession(workspaceId: "w1")
        let afterSecondTap = await transport.createParams()
        XCTAssertEqual(afterSecondTap.count, 1, "An empty conversation is reused instead of piling up blank rows.")
    }

    func testNewTaskHomeOpensNoConversationUntilAWorkspaceIsPicked() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        XCTAssertNotNil(store.selectedSession)

        store.beginNewTask()
        XCTAssertNil(store.selectedSession)
        XCTAssertTrue(store.isChoosingWorkspace)
        XCTAssertTrue(store.messages.isEmpty)
        XCTAssertEqual(store.currentPreset?.id, "standard", "The host default shows before a mode is picked.")

        store.chooseDraftPreset("minimal")
        XCTAssertEqual(store.currentPreset?.id, "minimal")
        let beforePick = await transport.createParams()
        XCTAssertTrue(beforePick.isEmpty, "Nothing is created until a workspace is picked.")

        await store.startTask(in: "w2")
        let created = await transport.createParams()
        XCTAssertEqual(created.count, 1)
        XCTAssertEqual(created[0]["workspaceId"]?.stringValue, "w2")
        XCTAssertEqual(created[0]["agentPreset"]?.stringValue, "minimal")
        XCTAssertNil(created[0]["reuse"])
        XCTAssertEqual(store.selectedSession?.id, "new-1")
        XCTAssertFalse(store.isChoosingWorkspace)
    }

    func testPickingAWorkspaceReusesItsBlankConversation() async {
        let transport = StoreTransportFixture()
        await transport.listBlankSession("blank-w2", workspaceId: "w2")
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        XCTAssertEqual(store.blankSession(in: "w2")?.id, "blank-w2")
        XCTAssertNil(store.blankSession(in: "w3"))

        store.beginNewTask()
        await store.startTask(in: "w2")
        await store.startNewSession(workspaceId: "w3")

        let created = await transport.createParams()
        XCTAssertEqual(created.count, 2)
        XCTAssertEqual(created[0]["reuse"]?.stringValue, "blank-w2")
        XCTAssertNil(created[1]["reuse"])
    }

    func testTheModePickedOnTheNewTaskHomeIsOnlyKeptWhileChoosing() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()

        store.chooseDraftPreset("minimal")
        XCTAssertNotEqual(store.selectedPresetId, "minimal", "A conversation that is open keeps its own mode.")

        store.beginNewTask()
        store.chooseDraftPreset("not-a-mode")
        XCTAssertNil(store.selectedPresetId)
        store.chooseDraftPreset("minimal")
        XCTAssertEqual(store.selectedPresetId, "minimal")
    }

    func testNavigationComesFromThePluginAndSaysWhyItIsEmptyWhenItCannot() async {
        // A plugin that predates navigation: empty lists and a reason, never a guess at DSH's entries.
        let withoutPlugin = StoreTransportFixture()
        await withoutPlugin.failNextRequest("navigation.get", with: .remote("UNSUPPORTED"))
        let plain = DuduStore(repository: StoreComputerFixture(), client: withoutPlugin)
        await plain.start()
        XCTAssertEqual(plain.navigationAvailability, .unsupported)
        XCTAssertTrue(plain.activeNavigation.sidebar.isEmpty)
        XCTAssertTrue(plain.activeNavigation.views.isEmpty)

        // A current plugin that DSH's window has not reported to yet.
        let waiting = StoreTransportFixture()
        await waiting.setNavigation(.object(["schemaVersion": .number(1), "available": .bool(false)]))
        let idle = DuduStore(repository: StoreComputerFixture(), client: waiting)
        await idle.start()
        XCTAssertEqual(idle.navigationAvailability, .waiting)

        let transport = StoreTransportFixture()
        await transport.setNavigation(.object([
            "schemaVersion": .number(1), "available": .bool(true), "updatedAt": .number(5),
            "sidebar": .array([.object([
                "id": .string("insight"), "title": .string("上下文洞察"), "order": .number(1),
                "open": .object(["web": .object(["page": .string("panel"), "target": .string("insight")])])
            ])]),
            "views": .array([]), "dock": .array([]), "settings": .array([])
        ]))
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        XCTAssertEqual(store.navigationAvailability, .ready)
        XCTAssertEqual(store.activeNavigation.sidebar.map(\.id), ["insight"])
        XCTAssertEqual(
            store.activeNavigation.sidebar.first?.target,
            .web(page: .panel, target: "insight")
        )
        XCTAssertTrue(store.activeNavigation.views.isEmpty, "Empty stays empty: the app adds nothing.")
    }

    func testNavigationSendsTheVersionItHoldsAndKeepsTheListWhenTheComputerSaysUnchanged() async {
        func list(_ version: String, _ id: String) -> JSONValue {
            .object([
                "schemaVersion": .number(1), "available": .bool(true), "updatedAt": .number(5), "version": .string(version),
                "sidebar": .array([.object([
                    "id": .string(id), "title": .string(id), "order": .number(1),
                    "open": .object(["web": .object(["page": .string("panel"), "target": .string(id)])])
                ])]),
                "views": .array([]), "settings": .array([])
            ])
        }
        let transport = StoreTransportFixture()
        await transport.setNavigation(list("v1", "insight"))
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        XCTAssertEqual(store.activeNavigation.version, "v1")

        // Nothing changed: the computer answers so, and the list the phone holds stays.
        await transport.setNavigation(.object(["unchanged": .bool(true), "version": .string("v1")]))
        await store.refreshNavigation()
        XCTAssertEqual(store.activeNavigation.sidebar.map(\.id), ["insight"])
        XCTAssertEqual(store.activeNavigation.version, "v1")
        XCTAssertEqual(store.navigationAvailability, .ready)

        // A new list replaces it, and the version it came with is the one sent next.
        await transport.setNavigation(list("v2", "plans"))
        await store.refreshNavigation()
        XCTAssertEqual(store.activeNavigation.sidebar.map(\.id), ["plans"])
        await store.refreshNavigation()

        let known = await transport.navigationRequests().map { $0["known"]?.stringValue }
        XCTAssertNil(known.first ?? nil, "A phone that holds nothing asks for the list.")
        XCTAssertEqual(Array(known.suffix(3)), ["v1", "v1", "v2"])
    }

    func testNavigationListStaysThroughTheBackgroundAndAReconnectWhenTheComputerSaysUnchanged() async {
        func list(_ version: String) -> JSONValue {
            .object([
                "schemaVersion": .number(1), "available": .bool(true), "updatedAt": .number(5), "version": .string(version),
                "sidebar": .array([.object([
                    "id": .string("insight"), "title": .string("insight"), "order": .number(1),
                    "open": .object(["web": .object(["page": .string("panel"), "target": .string("insight")])])
                ])]),
                "views": .array([]), "settings": .array([])
            ])
        }
        let transport = StoreTransportFixture()
        await transport.setNavigation(list("v1"))
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        XCTAssertEqual(store.activeNavigation.sidebar.map(\.id), ["insight"])

        // The computer has the same list from now on: every connection after the first is answered `unchanged`.
        await transport.setNavigation(.object(["unchanged": .bool(true), "version": .string("v1")]))
        store.suspend()
        await store.start()
        XCTAssertEqual(store.activeNavigation.sidebar.map(\.id), ["insight"], "after the App went to the background and came back")
        await store.reconnect()
        XCTAssertEqual(store.activeNavigation.sidebar.map(\.id), ["insight"], "after a reconnect")
        XCTAssertEqual(store.navigationAvailability, .ready)
    }

    func testTheSidebarListsAreKeptOnThePhoneAndAskedForAgainWithTheirVersionsWhenTheAppStarts() async {
        func navigation(_ version: String) -> JSONValue {
            .object([
                "schemaVersion": .number(1), "available": .bool(true), "updatedAt": .number(5), "version": .string(version),
                "sidebar": .array([.object([
                    "id": .string("insight"), "title": .string("insight"), "order": .number(1),
                    "open": .object(["web": .object(["page": .string("panel"), "target": .string("insight")])])
                ])]),
                "views": .array([]), "settings": .array([])
            ])
        }
        let cache = MemoryConversationStorage()

        // A first run reads DSH's entries and the sessions, and the App goes to the background: both are kept with the conversation cache, with the versions the computer gave them.
        let firstTransport = StoreTransportFixture()
        await firstTransport.setNavigation(navigation("n1"))
        await firstTransport.setSessionList(["x", "y"], version: "s1")
        let first = DuduStore(repository: StoreComputerFixture(), client: firstTransport, conversationStorage: cache)
        await first.start()
        XCTAssertEqual(first.activeNavigation.version, "n1")
        XCTAssertEqual(first.sessions.map(\.id).sorted(), ["x", "y"])
        await first.flushConversationCache()
        let kept = await cache.load(for: "local-fixture")
        XCTAssertEqual(kept?.sessionsVersion, "s1", "a list that was not edited here is kept with its version")
        XCTAssertNotNil(kept?.navigation)
        first.suspend()

        // The App is started again where the computer cannot be reached: the sidebar already has both lists.
        let offlineTransport = StoreTransportFixture()
        await offlineTransport.failConnections(with: .connectionFailed)
        let offline = DuduStore(repository: StoreComputerFixture(), client: offlineTransport, conversationStorage: cache)
        await offline.start()
        XCTAssertEqual(offline.activeNavigation.sidebar.map(\.id), ["insight"])
        XCTAssertEqual(offline.navigationAvailability, .ready)
        XCTAssertEqual(offline.sessions.map(\.id).sorted(), ["x", "y"])
        offline.suspend()

        // And where it can: the first read of each asks whether the list changed, and what the computer answers "unchanged" to stays.
        let secondTransport = StoreTransportFixture()
        await secondTransport.setNavigation(.object(["unchanged": .bool(true), "version": .string("n1")]))
        await secondTransport.setSessionListUnchanged(version: "s1")
        let second = DuduStore(repository: StoreComputerFixture(), client: secondTransport, conversationStorage: cache)
        await second.start()
        let navigationKnown = await secondTransport.navigationRequests().map { $0["known"]?.stringValue }
        XCTAssertEqual(navigationKnown.first ?? nil, "n1", "the first read of DSH's entries asks whether they changed")
        let sessionsKnown = await secondTransport.sessionListRequests().map { $0["known"]?.stringValue }
        XCTAssertEqual(sessionsKnown.first ?? nil, "s1", "the first read of the sessions asks whether they changed")
        XCTAssertEqual(second.activeNavigation.sidebar.map(\.id), ["insight"])
        XCTAssertEqual(second.sessions.map(\.id).sorted(), ["x", "y"])
        second.suspend()
    }

    func testNavigationReachesAPhoneThatStartedWithoutTheComputerAndConnectedLater() async {
        func list(_ version: String) -> JSONValue {
            .object([
                "schemaVersion": .number(1), "available": .bool(true), "updatedAt": .number(5), "version": .string(version),
                "sidebar": .array([.object([
                    "id": .string("insight"), "title": .string("insight"), "order": .number(1),
                    "open": .object(["web": .object(["page": .string("panel"), "target": .string("insight")])])
                ])]),
                "views": .array([]), "settings": .array([])
            ])
        }
        // The App is started where the computer cannot be reached (2026-12-10: no network, then the way to the computer opens).
        let transport = StoreTransportFixture()
        await transport.setNavigation(list("v1"))
        await transport.failConnections(with: .connectionFailed)
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        XCTAssertNotEqual(store.status, .connected)
        XCTAssertTrue(store.activeNavigation.sidebar.isEmpty)

        // It goes to the background while it is trying, and comes back with the way open.
        store.suspend()
        await transport.failConnections(with: nil)
        await store.start()
        XCTAssertEqual(store.status, .connected)
        XCTAssertEqual(store.activeNavigation.sidebar.map(\.id), ["insight"], "the list the computer has is on the phone once it is connected")
        XCTAssertEqual(store.navigationAvailability, .ready)

        // The sidebar and the connection both ask for it at once, as they do when the sidebar is open at the moment of connecting.
        await transport.setNavigation(.object(["unchanged": .bool(true), "version": .string("v1")]))
        async let first: Void = store.refreshNavigation()
        async let second: Void = store.refreshNavigation()
        _ = await (first, second)
        XCTAssertEqual(store.activeNavigation.sidebar.map(\.id), ["insight"])
        store.suspend()
    }

    func testSessionListSendsTheVersionItHoldsAndKeepsItsSessionsWhenTheComputerSaysUnchanged() async {
        let transport = StoreTransportFixture()
        await transport.setSessionList(["x", "y"], version: "v1")
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        XCTAssertEqual(Set(store.sessions.map(\.id)), ["x", "y"])

        // Nothing changed: the computer answers so, and the sessions the phone holds stay.
        await transport.setSessionListUnchanged(version: "v1")
        await store.refreshSessions(requiringNewRequest: true, quiet: true)
        XCTAssertEqual(Set(store.sessions.map(\.id)), ["x", "y"])
        // A new list replaces them, and the version it came with is the one sent next.
        await transport.setSessionList(["z"], version: "v2")
        await store.refreshSessions(requiringNewRequest: true, quiet: true)
        XCTAssertEqual(store.sessions.map(\.id), ["z"])
        await store.refreshSessions(requiringNewRequest: true, quiet: true)

        let known = await transport.sessionListRequests().map { $0["known"]?.stringValue }
        XCTAssertNil(known.first ?? nil, "A phone that holds nothing asks for the list.")
        XCTAssertEqual(Array(known.suffix(3)), ["v1", "v1", "v2"])
    }

    func testBoardSendsTheVersionItHoldsAndKeepsItsRowsWhenTheComputerSaysUnchanged() async {
        func board(_ version: String, _ title: String) -> JSONValue {
            .object([
                "outcome": .string("success"), "tab": .string("all"), "version": .string(version), "unreadCount": .number(0), "pins": .array([]),
                "conversations": .array([.object([
                    "id": .string("issue:1"), "title": .string(title), "sessionId": .string("s1"), "preview": .string(""), "receivedAt": .number(1),
                    "sessionState": .string("idle"), "deepSleep": .bool(false), "unread": .bool(false), "readSeq": .number(0), "pinned": .bool(false),
                ])]),
            ])
        }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        store.activeComputer = Computer(id: "local-fixture", name: "fixture", url: "http://127.0.0.1:3170", lastUsedAt: 0)
        store.status = .connected
        let model = BoardModel(storage: FileBoardStorage(directory: directory))
        model.select(.all)

        await transport.setBoard(board("v1", "first"))
        await model.refresh(using: store)
        XCTAssertEqual(model.conversations.map(\.title), ["first"])
        // Nothing changed: the computer answers so, and the rows the phone holds stay.
        await transport.setBoard(.object(["unchanged": .bool(true), "version": .string("v1")]))
        await model.refresh(using: store)
        XCTAssertEqual(model.conversations.map(\.title), ["first"])
        XCTAssertEqual(model.state, .loaded)
        // A new board replaces them, and the version it came with is the one sent next.
        await transport.setBoard(board("v2", "second"))
        await model.refresh(using: store)
        XCTAssertEqual(model.conversations.map(\.title), ["second"])
        await model.refresh(using: store)

        let known = await transport.boardRequests().map { $0["known"]?.stringValue }
        XCTAssertEqual(known.count, 4)
        XCTAssertNil(known[0] ?? nil, "A phone that holds nothing asks for the board.")
        XCTAssertEqual(Array(known.suffix(3)), ["v1", "v1", "v2"])
    }

    // MARK: Lists that are read once and then only changed (2026-12-10)

    private func sessionRow(_ id: String, updatedAt: Double, archived: Bool = false) -> JSONValue {
        var row: [String: JSONValue] = ["id": .string(id), "title": .string(id), "updatedAt": .number(updatedAt), "status": .string("idle")]
        if archived { row["archived"] = .bool(true) }
        return .object(row)
    }

    private func listDelta(base: String, upserts: [(after: String?, row: JSONValue)] = [], removed: [String] = [], count: Int) -> JSONValue {
        .object([
            "base": .string(base),
            "upserts": .array(upserts.map { .object(["after": $0.after.map(JSONValue.string) ?? .null, "row": $0.row]) }),
            "removed": .array(removed.map(JSONValue.string)),
            "count": .number(Double(count)),
        ])
    }

    func testTheSidebarReadsTheArchivedConversationsApartAndKeepsThemAndAppliesOnlyWhatChangedSinceTheVersionsItHolds() async {
        let transport = StoreTransportFixture()
        await transport.setSessionListReply(.object(["sessions": .array([sessionRow("x", updatedAt: 9), sessionRow("y", updatedAt: 8)]), "archived": .bool(false), "version": .string("s1")]))
        await transport.setArchivedSessionListReply(.object(["sessions": .array([sessionRow("old", updatedAt: 3, archived: true)]), "version": .string("a1")]))
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        XCTAssertEqual(store.sessions.map(\.id), ["x", "y"], "the archived ones are not asked for when the App starts")
        let started = await transport.sessionListRequests()
        XCTAssertEqual(started.first?["archived"]?.boolValue, false)

        // A linked archived conversation is read by id before the archived list is requested.
        let found = await store.findSession("old")
        XCTAssertEqual(found?.id, "old")
        XCTAssertEqual(found?.archived, true)
        let afterLookup = await transport.sessionListRequests()
        XCTAssertEqual(afterLookup, started)
        await store.loadArchivedSessions()
        // They are read again with their version, and what the computer answers "unchanged" to stays.
        await transport.setArchivedSessionListReply(.object(["unchanged": .bool(true), "version": .string("a1")]))
        await store.loadArchivedSessions()
        let archivedKnown = await transport.sessionListRequests().filter { $0["archived"]?.boolValue == true }.map { $0["known"]?.stringValue }
        XCTAssertEqual(archivedKnown, [nil, "a1"])
        XCTAssertEqual(store.sessions.map(\.id), ["x", "y", "old"])

        // A conversation changed and one is gone: the computer sends that row and the place of it, not the list, and the archived ones stay.
        await transport.setSessionListReply(.object([
            "delta": listDelta(base: "s1", upserts: [(after: nil, row: sessionRow("y", updatedAt: 12))], removed: ["x"], count: 1),
            "version": .string("s2"),
        ]))
        await store.refreshSessions(requiringNewRequest: true, quiet: true)
        XCTAssertEqual(store.sessions.map(\.id), ["y", "old"])
        XCTAssertEqual(store.sessions.first?.updatedAt, 12)

        // A delta that is not relative to the list the phone holds, or does not make the list it says, is not applied: the list is read whole.
        await transport.queueSessionListReplies([
            .object(["delta": listDelta(base: "other", count: 5), "version": .string("s3")]),
            .object(["sessions": .array([sessionRow("z", updatedAt: 20), sessionRow("y", updatedAt: 12)]), "archived": .bool(false), "version": .string("s3")]),
        ])
        await store.refreshSessions(requiringNewRequest: true, quiet: true)
        XCTAssertEqual(store.sessions.map(\.id), ["z", "y", "old"])
        let live = await transport.sessionListRequests().filter { $0["archived"]?.boolValue == false }.map { $0["known"]?.stringValue }
        XCTAssertEqual(Array(live.suffix(2)), ["s2", nil], "the second read asks for the whole list")

        await transport.emitEvent("sessions.changed", params: .object([
            "updates": .object(["sessions": .object([
                "version": .string("s4"),
                "delta": listDelta(base: "s3", upserts: [(nil, sessionRow("y", updatedAt: 22))], removed: [], count: 2),
            ])]),
        ]))
        XCTAssertEqual(store.sessions.map(\.id), ["y", "z", "old"])
        let afterEvent = await transport.sessionListRequests().filter { $0["archived"]?.boolValue == false }.map { $0["known"]?.stringValue }
        XCTAssertEqual(afterEvent, live, "the event is enough to update the list")
        store.suspend()
    }

    func testTheArchivedConversationsStayOnThePhoneWithTheirVersionAcrossAStart() async {
        let cache = MemoryConversationStorage()
        let firstTransport = StoreTransportFixture()
        await firstTransport.setSessionListReply(.object(["sessions": .array([sessionRow("x", updatedAt: 9)]), "version": .string("s1")]))
        await firstTransport.setArchivedSessionListReply(.object(["sessions": .array([sessionRow("old", updatedAt: 3, archived: true)]), "version": .string("a1")]))
        let first = DuduStore(repository: StoreComputerFixture(), client: firstTransport, conversationStorage: cache)
        await first.start()
        await first.loadArchivedSessions()
        await first.flushConversationCache()
        let kept = await cache.load(for: "local-fixture")
        XCTAssertEqual(kept?.archivedSessionsVersion, "a1")
        first.suspend()

        // Started again where the computer cannot be reached, the conversations are all there; where it can, the next read of the archived ones asks whether they changed.
        let offlineTransport = StoreTransportFixture()
        await offlineTransport.failConnections(with: .connectionFailed)
        let offline = DuduStore(repository: StoreComputerFixture(), client: offlineTransport, conversationStorage: cache)
        await offline.start()
        XCTAssertEqual(Set(offline.sessions.map(\.id)), ["x", "old"])
        offline.suspend()

        let secondTransport = StoreTransportFixture()
        await secondTransport.setSessionListReply(.object(["unchanged": .bool(true), "version": .string("s1")]))
        await secondTransport.setArchivedSessionListReply(.object(["unchanged": .bool(true), "version": .string("a1")]))
        let second = DuduStore(repository: StoreComputerFixture(), client: secondTransport, conversationStorage: cache)
        await second.start()
        await second.loadArchivedSessions()
        let archivedKnown = await secondTransport.sessionListRequests().filter { $0["archived"]?.boolValue == true }.map { $0["known"]?.stringValue }
        XCTAssertEqual(archivedKnown, ["a1"])
        XCTAssertEqual(Set(second.sessions.map(\.id)), ["x", "old"])
        second.suspend()
    }

    func testTheBoardIsChangedByTheRowsTheComputerSendsAndReadWholeWhenTheyDoNotFit() async throws {
        func row(_ id: String, _ title: String, at: Double) -> JSONValue {
            .object([
                "id": .string(id), "title": .string(title), "sessionId": .string("s-" + id), "preview": .string(""), "receivedAt": .number(at),
                "sessionState": .string("idle"), "deepSleep": .bool(false), "unread": .bool(false), "readSeq": .number(0), "pinned": .bool(false),
            ])
        }
        func board(_ version: String, _ rows: [JSONValue]) -> JSONValue {
            .object(["outcome": .string("success"), "tab": .string("all"), "version": .string(version), "unreadCount": .number(0), "pins": .array([]), "conversations": .array(rows)])
        }
        func delta(base: String, version: String, upserts: [(after: String?, row: JSONValue)], removed: [String] = [], count: Int) -> JSONValue {
            .object([
                "outcome": .string("success"), "tab": .string("all"), "version": .string(version), "unreadCount": .number(1), "pins": .array([.string("issue:1")]),
                "delta": listDelta(base: base, upserts: upserts, removed: removed, count: count),
            ])
        }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        store.activeComputer = Computer(id: "local-fixture", name: "fixture", url: "http://127.0.0.1:3170", lastUsedAt: 0)
        store.status = .connected
        let model = BoardModel(storage: FileBoardStorage(directory: directory))
        model.select(.all)

        await transport.setBoard(board("v1", [row("issue:1", "one", at: 3), row("issue:2", "two", at: 2), row("issue:3", "three", at: 1)]))
        await model.refresh(using: store)
        XCTAssertEqual(model.conversations.map(\.title), ["one", "two", "three"])

        // Issue 2 got a message and goes to the top, issue 3 is gone: the computer sends that row, where it goes and the ids that are gone.
        let update = delta(base: "v1", version: "v2", upserts: [(after: nil, row: row("issue:2", "two!", at: 5))], removed: ["issue:3"], count: 2)
        await model.refresh(using: store, update: update)
        XCTAssertEqual(model.conversations.map(\.title), ["two!", "one"])
        XCTAssertEqual(model.pinOrder, ["issue:1"], "what else the answer says is taken as it was")
        let readsAfterPush = await transport.boardRequests()
        XCTAssertEqual(readsAfterPush.count, 1, "a matching event does not trigger board.list")

        // A delta that is not relative to the board the phone holds is not applied: the board is read whole, without the version.
        await transport.queueBoardReplies([
            delta(base: "elsewhere", version: "v3", upserts: [], count: 9),
            board("v3", [row("issue:4", "four", at: 9)]),
        ])
        await model.refresh(using: store)
        XCTAssertEqual(model.conversations.map(\.title), ["four"])
        let known = await transport.boardRequests().map { $0["known"]?.stringValue }
        XCTAssertEqual(Array(known.suffix(2)), ["v2", nil])

        // Restore through the real storage path using a snapshot with the negotiated version.
        let reopenedDirectory = directory.appendingPathComponent("reopened")
        try await FileBoardStorage(directory: reopenedDirectory).save(BoardSnapshot(
            computerID: "local-fixture", conversationsByTab: ["all": model.conversations],
            pins: model.pinOrder, unreadCount: model.unreadCount, boardVersion: "v3"
        ))
        let reopened = BoardModel(storage: FileBoardStorage(directory: reopenedDirectory))
        reopened.select(.all)
        await transport.queueBoardReplies([.object(["unchanged": .bool(true), "version": .string("v3")])])
        await reopened.refresh(using: store)
        XCTAssertEqual(reopened.conversations.map(\.title), ["four"])
        let reopenedRequests = await transport.boardRequests()
        XCTAssertEqual(reopenedRequests.last?["known"]?.stringValue, "v3")
    }

    func testTheInboxKeepsItsPageWhenUnchangedAndAppliesAnEventWithoutAnotherListRequest() async {
        func record(_ id: Int, _ title: String) -> JSONValue {
            .object(["id": .number(Double(id)), "connector": .string("mail"), "connectorName": .string("Mail"), "title": .string(title)])
        }
        func page(_ version: String, _ titles: [String]) -> JSONValue {
            .object([
                "outcome": .string("success"), "version": .string(version), "total": .number(Double(titles.count)), "unreadCount": .number(Double(titles.count)),
                "items": .array(titles.enumerated().map { record($0.offset + 1, $0.element) }),
            ])
        }
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        store.activeComputer = Computer(id: "local-fixture", name: "fixture", url: "http://127.0.0.1:3170", lastUsedAt: 0)
        store.status = .connected
        let inbox = CollectorModel()

        await transport.setInbox(page("i1", ["a", "b"]))
        await inbox.refresh(.todo, using: store)
        XCTAssertEqual(inbox.items.map(\.title), ["a", "b"])
        XCTAssertEqual(inbox.unreadCount, 2)

        // Nothing changed: the page and the count stay.
        await transport.setInbox(.object(["unchanged": .bool(true), "version": .string("i1")]))
        await inbox.refresh(.todo, using: store)
        XCTAssertEqual(inbox.items.map(\.title), ["a", "b"])
        XCTAssertEqual(inbox.unreadCount, 2)
        XCTAssertEqual(inbox.state, .loaded)

        await inbox.refresh(.todo, using: store, update: .object([
            "outcome": .string("success"), "version": .string("i2"), "total": .number(2), "unreadCount": .number(1),
            "delta": .object([
                "base": .string("i1"), "count": .number(2), "removed": .array([]),
                "upserts": .array([.object(["after": .number(1), "row": record(2, "b edited")])]),
            ]),
        ]))
        XCTAssertEqual(inbox.items.map(\.title), ["a", "b edited"])
        XCTAssertEqual(inbox.unreadCount, 1)
        let readsAfterPush = await transport.inboxRequests()
        XCTAssertEqual(readsAfterPush.count, 2)
        await transport.setInbox(.object(["unchanged": .bool(true), "version": .string("i2")]))
        await inbox.refresh(.todo, using: store)
        let known = await transport.inboxRequests().map { $0["known"]?.stringValue }
        XCTAssertEqual(known, [nil, "i1", "i2"])
    }

    func testRenamingAndDeletingAWorkspaceAndUnarchivingGoThroughThePlugin() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()

        let renamed = await store.renameWorkspace("w1", to: "  新名称  ")
        let blank = await store.renameWorkspace("w1", to: "   ")
        let deleted = await store.deleteWorkspace("w1")
        let unarchived = await store.unarchiveSession("s1")
        XCTAssertTrue(renamed)
        XCTAssertFalse(blank, "A blank name is not sent.")
        XCTAssertTrue(deleted)
        XCTAssertTrue(unarchived)
        let rename = await transport.requestCount("workspace.rename")
        let delete = await transport.requestCount("workspace.delete")
        let unarchive = await transport.requestCount("session.unarchive")
        XCTAssertEqual([rename, delete, unarchive], [1, 1, 1])
    }

    func testRenamingPinningAndArchivingAConversationGoThroughThePluginAndNothingElse() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()

        let renamed = await store.renameSession("a", to: "  新标题  ")
        let blank = await store.renameSession("a", to: "   ")
        let pinned = await store.setSessionPinned("a", true)
        let unpinned = await store.setSessionPinned("a", false)
        let archived = await store.archiveSession("b")
        XCTAssertTrue(renamed)
        XCTAssertFalse(blank, "A blank title is not sent.")
        XCTAssertTrue(pinned)
        XCTAssertTrue(unpinned)
        XCTAssertTrue(archived)

        let changes = await transport.conversationChanges()
        XCTAssertEqual(changes.map(\.method), ["session.rename", "session.pin", "session.pin", "session.archive"])
        XCTAssertEqual(changes[0].params, ["id": .string("a"), "title": .string("新标题")])
        XCTAssertEqual(changes[1].params, ["id": .string("a"), "pinned": .bool(true)])
        XCTAssertEqual(changes[2].params, ["id": .string("a"), "pinned": .bool(false)])
        XCTAssertEqual(changes[3].params, ["id": .string("b")])
        // DSH has no session deletion; the app asks for none.
        let deleted = await transport.requestCount("session.delete")
        XCTAssertEqual(deleted, 0)
    }

    func testARefusedConversationChangeSaysSoAndLeavesTheListAlone() async {
        let transport = StoreTransportFixture()
        let store = DuduStore(repository: StoreComputerFixture(), client: transport)
        await store.start()
        let before = store.sessions

        await transport.failNextRequest("session.pin", with: .remote("UPSTREAM_ERROR"))
        let pinned = await store.setSessionPinned("a", true)
        XCTAssertFalse(pinned)
        XCTAssertNotNil(store.error)
        XCTAssertEqual(store.sessions, before)

        // A plugin that predates the menu does not know the method.
        store.error = nil
        await transport.failNextRequest("session.archive", with: .remote("METHOD_NOT_ALLOWED"))
        let archived = await store.archiveSession("a")
        XCTAssertFalse(archived)
        XCTAssertEqual(store.error, L10n.text("请更新电脑端的 Dudu 插件"))
    }

    private func session(_ id: String) -> SessionSummary {
        SessionSummary(id: id, title: id, updatedAt: 1, status: "idle")
    }

    private func cachedConversation(computerID: String = "local-fixture", sessionID: String = "b") -> ConversationSnapshot {
        ConversationSnapshot(
            computerID: computerID, sessions: [session("a"), session(sessionID)], workspaces: [],
            detail: SessionDetail(
                session: session(sessionID),
                messages: [ChatMessage(id: "cached", role: "assistant", text: "cached history")]
            ), isChoosingWorkspace: false, drafts: [:]
        )
    }
}

private final class StoreNetworkFixture: ConnectionNetworkMonitoring, @unchecked Sendable {
    private let lock = NSLock()
    private var onChange: (@Sendable () -> Void)?

    func start(onChange: @escaping @Sendable () -> Void) {
        lock.withLock { self.onChange = onChange }
    }

    func emitChange() {
        let callback = lock.withLock { onChange }
        callback?()
    }
}

private actor StoreComputerFixture: DuduComputerStorage {
    private let paired: Bool
    private var shouldHoldLoad = false
    private var nextLoadFailure: DuduFailure?
    private var loadContinuation: CheckedContinuation<Void, Never>?
    private var loadObserver: CheckedContinuation<Void, Never>?
    private let computer = Computer(
        id: "local-fixture", name: "Fixture",
        url: "http://127.0.0.1:3170/?pair=" + String(repeating: "a", count: 43),
        computerId: "desktop-fixture", lastUsedAt: 0
    )

    init(paired: Bool = true) {
        self.paired = paired
    }

    func load() async throws -> ComputerLibrary {
        if shouldHoldLoad {
            shouldHoldLoad = false
            await withCheckedContinuation { continuation in
                loadContinuation = continuation
                loadObserver?.resume()
                loadObserver = nil
            }
        }
        if let failure = nextLoadFailure {
            nextLoadFailure = nil
            throw failure
        }
        return library
    }

    private var library: ComputerLibrary {
        ComputerLibrary(computers: paired ? [computer] : [], activeId: paired ? computer.id : nil)
    }

    func pairAuthenticated(endpoint: ConnectionEndpoint, readyId: String) -> ComputerLibrary { library }
    func activateAuthenticated(localId: String, readyId: String) -> ComputerLibrary { library }
    func remove(_ localId: String) -> ComputerLibrary { ComputerLibrary(computers: [], activeId: nil) }
    func holdNextLoad() { shouldHoldLoad = true }

    func waitForLoad() async {
        if loadContinuation != nil { return }
        await withCheckedContinuation { loadObserver = $0 }
    }

    func finishLoad() {
        loadContinuation?.resume()
        loadContinuation = nil
    }

    func failNextLoad(with failure: DuduFailure) { nextLoadFailure = failure }
}

private actor StoreTransportFixture: DuduTransport {
    private var event: (@Sendable (JSONValue) async -> Void)?
    private var onDisconnect: (@Sendable () async -> Void)?
    private var heldIDs: Set<String> = []
    private var pending: [String: CheckedContinuation<JSONValue, Error>] = [:]
    private var observers: [String: CheckedContinuation<Void, Never>] = [:]
    private var counts: [String: Int] = [:]
    private var approvalContinuation: CheckedContinuation<JSONValue, Error>?
    private var approvalObserver: CheckedContinuation<Void, Never>?
    private var approvalCount = 0
    private var watchIDs: [String: String] = [:]
    private var shouldHoldConnection = false
    private var connectionContinuation: CheckedContinuation<Void, Never>?
    private var connectionObserver: CheckedContinuation<Void, Never>?
    private var connections = 0
    private var cancelledConnections = 0
    private var connectionFailure: DuduFailure?
    private var unwatchDelay: UInt64 = 0
    private var nextRequestFailures: [String: (error: DuduFailure, disconnects: Bool)] = [:]
    private var heldRequests: Set<String> = []
    private var pendingRequests: [String: CheckedContinuation<Void, Never>] = [:]
    private var requestObservers: [String: CheckedContinuation<Void, Never>] = [:]
    private var requestCounts: [String: Int] = [:]
    private var commandRequests: [[String: JSONValue]] = []
    private var uploadRequests: [[String: JSONValue]] = []
    private var sendRequests: [[String: JSONValue]] = []
    private var receiptsHaveIdentity = true
    private var changeRequests: [(method: String, params: [String: JSONValue])] = []
    private var commandReply: JSONValue = .object(["kind": .string("success"), "text": .string("Plan mode off.")])
    private var planModes: [String: Bool] = [:]
    private var createRequests: [[String: JSONValue]] = []
    private var configureRequests: [[String: JSONValue]] = []
    private var sessionConfigurations: [String: [String: JSONValue]] = [:]
    private var extraListedRows: [JSONValue] = []
    private var createdWorkspaces: [String: String] = [:]
    private var navigationReply: JSONValue?
    private var navigationParams: [[String: JSONValue]] = []
    private var boardReply: JSONValue?
    private var sessionListReply: JSONValue?
    private var sessionListParams: [[String: JSONValue]] = []
    private var boardParams: [[String: JSONValue]] = []
    /// What a computer that knows `sessions.archived` answers when asked for the archived conversations.
    private var archivedListReply: JSONValue?
    /// Answers given one by one (the last one for good): a computer that sends a delta and, when it is refused, the whole list.
    private var sessionListQueue: [JSONValue] = []
    private var boardQueue: [JSONValue] = []
    private var inboxReply: JSONValue?
    private var inboxParams: [[String: JSONValue]] = []
    private var queues: [String: [JSONValue]] = [:]
    private var historyReplies: [String: JSONValue] = [:]
    private var historyPage: JSONValue?
    /// What the computer's `ready` said of the connection: nil is a computer that says nothing, as every test but the Relay one has it.
    private var readyTextOnly: Bool?

    func connect(
        endpoint: ConnectionEndpoint,
        expectedComputerId: String?,
        generation: Int,
        onEvent: @escaping @Sendable (JSONValue) async -> Void,
        onDisconnect: @escaping @Sendable () async -> Void
    ) async throws -> (id: String, name: String) {
        connections += 1
        if shouldHoldConnection {
            shouldHoldConnection = false
            await withCheckedContinuation { continuation in
                connectionContinuation = continuation
                connectionObserver?.resume()
                connectionObserver = nil
            }
        }
        if Task.isCancelled {
            cancelledConnections += 1
            throw CancellationError()
        }
        if let connectionFailure { throw connectionFailure }
        event = onEvent
        self.onDisconnect = onDisconnect
        return ("desktop-fixture", "Fixture")
    }

    func uploadFile(_ file: PickedFile, sessionID: String) async throws -> JSONValue {
        try await request("file.upload", params: [
            "id": .string(sessionID), "name": .string(file.name), "bytes": .number(Double(file.bytes))
        ], timeoutSeconds: 300)
    }

    func request(_ method: String, params: [String: JSONValue], timeoutSeconds: UInt64) async throws -> JSONValue {
        requestCounts[method, default: 0] += 1
        if method == "session.send" { sendRequests.append(params) }
        if method == "navigation.get" { navigationParams.append(params) }
        if method == "board.list" { boardParams.append(params) }
        if method == "session.list" { sessionListParams.append(params) }
        if method == "inbox.list" { inboxParams.append(params) }
        let listedSessions = method == "session.list" ? ["a", "b", "c"].map { summary($0) } + extraListedRows : []
        if ["session.rename", "session.pin", "session.archive"].contains(method) {
            changeRequests.append((method, params))
        }
        let failure = nextRequestFailures.removeValue(forKey: method)
        if heldRequests.remove(method) != nil {
            await withCheckedContinuation { continuation in
                pendingRequests[method] = continuation
                requestObservers.removeValue(forKey: method)?.resume()
            }
        }
        if let failure {
            if failure.disconnects { await onDisconnect?() }
            throw failure.error
        }
        switch method {
        case "assistant.open":
            return summary("assistant")
        case "session.list":
            if params["archived"]?.boolValue == true, let archivedListReply { return archivedListReply }
            if !sessionListQueue.isEmpty { return sessionListQueue.count > 1 ? sessionListQueue.removeFirst() : sessionListQueue[0] }
            return sessionListReply ?? .array(listedSessions)
        case "session.summary":
            if let id = params["id"]?.stringValue,
               let row = (archivedListReply?["sessions"]?.arrayValue ?? []).first(where: { $0["id"]?.stringValue == id }) {
                return row
            }
            throw DuduFailure.remote("UNSUPPORTED")
        case "session.search":
            return .object([
                "items": .array([.object(["session": summary("a"), "snippet": params["query"] ?? .string("")])]),
                "hasMore": .bool(false)
            ])
        case "navigation.get":
            return navigationReply ?? .object([:])
        case "board.list":
            if !boardQueue.isEmpty { return boardQueue.count > 1 ? boardQueue.removeFirst() : boardQueue[0] }
            return boardReply ?? .object([:])
        case "inbox.list":
            return inboxReply ?? .object([:])
        case "session.watch":
            let id = params["id"]!.stringValue!
            watchIDs[id] = params["watchId"]?.stringValue
            counts[id, default: 0] += 1
            if heldIDs.contains(id) {
                return try await withCheckedThrowingContinuation { continuation in
                    pending[id] = continuation
                    observers.removeValue(forKey: id)?.resume()
                }
            }
            return detail(id, text: id)
        case "session.page":
            return historyPage ?? .object([:])
        case "workspace.list":
            return .array([])
        case "catalog.get":
            return .object([
                "models": .array([.object([
                    "id": .string("deepseek:v4"), "name": .string("DeepSeek V4"),
                    "efforts": .array([
                        .object(["id": .string("high"), "name": .string("High")]),
                        .object(["id": .string("max"), "name": .string("Max")])
                    ]),
                    "defaultEffort": .string("high")
                ]), .object([
                    "id": .string("claude:sonnet"), "name": .string("Claude Sonnet")
                ])]),
                "providers": .array([
                    .object([
                        "id": .string("deepseek"), "name": .string("DeepSeek"),
                        "modelIds": .array([.string("deepseek:v4")]), "defaultModelId": .string("deepseek:v4"), "isDefault": .bool(true)
                    ]),
                    .object([
                        "id": .string("claude"), "name": .string("Claude"),
                        "modelIds": .array([.string("claude:sonnet")]), "defaultModelId": .string("claude:sonnet")
                    ])
                ]),
                "permissions": .array([
                    .object(["id": .string("read-only"), "name": .string("read-only")]),
                    .object(["id": .string("danger-full-access"), "name": .string("danger-full-access")])
                ]),
                "presets": .array([
                    .object(["id": .string("standard"), "name": .string("标准模式"), "isDefault": .bool(true)]),
                    .object(["id": .string("minimal"), "name": .string("极简模式"), "isDefault": .bool(false)])
                ])
            ])
        case "session.create":
            createRequests.append(params)
            if let workspaceId = params["workspaceId"]?.stringValue { createdWorkspaces["new-1"] = workspaceId }
            return summary("new-1")
        case "session.configure":
            configureRequests.append(params)
            let id = params["id"]!.stringValue!
            var configuration = sessionConfigurations[id] ?? [:]
            if params["modelId"] != nil { configuration.removeValue(forKey: "reasoningEffort") }
            for key in ["modelId", "reasoningEffort", "permissionId", "agentPreset"] {
                if let value = params[key] { configuration[key] = value }
            }
            sessionConfigurations[id] = configuration
            return .bool(true)
        case "approval.respond":
            approvalCount += 1
            return try await withCheckedThrowingContinuation { continuation in
                approvalContinuation = continuation
                approvalObserver?.resume()
                approvalObserver = nil
            }
        case "session.unwatch":
            try await Task.sleep(nanoseconds: unwatchDelay)
            return .object([:])
        case "session.command":
            commandRequests.append(params)
            if params["command"]?.stringValue == "plan", commandReply["kind"]?.stringValue != "error",
               let id = params["id"]?.stringValue {
                planModes[id] = params["argument"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) != "off"
            }
            return commandReply
        case "file.upload":
            uploadRequests.append(params)
            return .object([
                "receiptId": .string("receipt-1"), "name": params["name"] ?? .string("file"), "bytes": .number(3)
            ])
        case "session.send":
            return receiptsHaveIdentity ? .object(["requestId": params["requestId"] ?? .null]) : .object([:])
        case "session.queue.update":
            let id = params["id"]!.stringValue!
            let itemID = params["itemId"]?.stringValue
            if params["action"]?.stringValue == "edit" {
                queues[id] = queues[id, default: []].map { item in
                    guard item["id"]?.stringValue == itemID else { return item }
                    var value = item.objectValue!
                    value["text"] = params["text"]
                    return .object(value)
                }
            } else {
                queues[id]?.removeAll { $0["id"]?.stringValue == itemID }
            }
            return .object(["queuedMessages": .array(queues[id] ?? [])])
        default:
            return .object([:])
        }
    }

    func disconnect() {}
    func disconnect(throughGeneration: Int) {}
    func holdWatch(_ id: String) { heldIDs.insert(id) }
    func watchCount(_ id: String) -> Int { counts[id, default: 0] }
    func watchID(_ id: String) -> String? { watchIDs[id] }
    func approvalResponseCount() -> Int { approvalCount }
    func connectionCount() -> Int { connections }
    func cancelledConnectionCount() -> Int { cancelledConnections }
    func requestCount(_ method: String) -> Int { requestCounts[method, default: 0] }
    func conversationChanges() -> [(method: String, params: [String: JSONValue])] { changeRequests }
    func failConnections(with failure: DuduFailure?) { connectionFailure = failure }
    func emitDisconnect() async { await onDisconnect?() }
    func emitEvent(_ topic: String, params: JSONValue) async {
        await event?(.object(["type": .string("event"), "topic": .string(topic), "params": params]))
    }
    func holdNextConnection() { shouldHoldConnection = true }
    func stopHoldingConnections() { shouldHoldConnection = false }
    /// The next `ready` says the connection came through Relay (`textOnly: true`) or not.
    func answerReady(textOnly: Bool) { readyTextOnly = textOnly }

    func resolvedEndpoint() async -> ConnectionEndpoint? {
        guard let readyTextOnly,
              var endpoint = try? ConnectionEndpoint.parse("http://127.0.0.1:3170/?pair=" + String(repeating: "a", count: 43)) else { return nil }
        endpoint.textOnly = readyTextOnly
        return endpoint
    }
    func failNextRequest(_ method: String, with failure: DuduFailure, disconnecting: Bool = false) {
        nextRequestFailures[method] = (failure, disconnecting)
    }
    func holdNextRequest(_ method: String) { heldRequests.insert(method) }
    /// A plugin from before the request identity: its `session.send` answers with nothing to tell the message by.
    func useReceiptsWithoutIdentity() { receiptsHaveIdentity = false }
    func delayUnwatch() { unwatchDelay = 2_000_000_000 }
    func commandParams() -> [[String: JSONValue]] { commandRequests }
    func createParams() -> [[String: JSONValue]] { createRequests }
    func configureParams() -> [[String: JSONValue]] { configureRequests }
    func uploadParams() -> [[String: JSONValue]] { uploadRequests }
    func sendParams() -> [[String: JSONValue]] { sendRequests }
    func setQueue(_ id: String, texts: [String]) {
        queues[id] = texts.enumerated().map { index, text in
            .object(["id": .string("\(id)-\(index)"), "text": .string(text), "editable": .bool(true)])
        }
    }
    func setHistory(_ id: String, transcript: Transcript, page: ConversationPage? = nil) throws {
        historyReplies[id] = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(transcript))
        if let page {
            historyPage = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(page))
        }
    }
    func setCommandReply(_ reply: JSONValue) { commandReply = reply }
    func listSession(_ id: String) { extraListedRows.append(summary(id)) }
    func watchID(for id: String) -> String? { watchIDs[id] }
    func setNavigation(_ reply: JSONValue) { navigationReply = reply }
    func navigationRequests() -> [[String: JSONValue]] { navigationParams }
    func setBoard(_ reply: JSONValue) { boardReply = reply }
    /// What a computer that knows `sessions.version` answers: an object with the list and its version, or `unchanged`.
    func setSessionList(_ ids: [String], version: String) {
        sessionListReply = .object(["sessions": .array(ids.map { summary($0) }), "version": .string(version)])
    }
    func setSessionListUnchanged(version: String) { sessionListReply = .object(["unchanged": .bool(true), "version": .string(version)]) }
    func sessionListRequests() -> [[String: JSONValue]] { sessionListParams }
    func setSessionListReply(_ reply: JSONValue) { sessionListReply = reply }
    func queueSessionListReplies(_ replies: [JSONValue]) { sessionListQueue = replies }
    func setArchivedSessionListReply(_ reply: JSONValue) { archivedListReply = reply }
    func queueBoardReplies(_ replies: [JSONValue]) { boardQueue = replies }
    func setInbox(_ reply: JSONValue) { inboxReply = reply }
    func inboxRequests() -> [[String: JSONValue]] { inboxParams }
    func boardRequests() -> [[String: JSONValue]] { boardParams }
    /// A conversation that has no message yet, as the host lists it.
    func listBlankSession(_ id: String, workspaceId: String) {
        extraListedRows.append(.object([
            "id": .string(id), "title": .string("新对话"), "workspaceId": .string(workspaceId),
            "updatedAt": .number(0), "status": .string("idle"), "blank": .bool(true)
        ]))
    }

    func waitForRequest(_ method: String) async {
        if pendingRequests[method] != nil { return }
        await withCheckedContinuation { requestObservers[method] = $0 }
    }

    func finishRequest(_ method: String) {
        pendingRequests.removeValue(forKey: method)?.resume()
    }

    func waitForConnection() async {
        if connectionContinuation != nil { return }
        await withCheckedContinuation { connectionObserver = $0 }
    }

    func finishConnection() {
        connectionContinuation?.resume()
        connectionContinuation = nil
    }

    func waitForApprovalResponse() async {
        if approvalContinuation != nil { return }
        await withCheckedContinuation { approvalObserver = $0 }
    }

    func finishApprovalResponse() {
        approvalContinuation?.resume(returning: .bool(true))
        approvalContinuation = nil
    }

    func waitForWatch(_ id: String) async {
        if pending[id] != nil { return }
        await withCheckedContinuation { observers[id] = $0 }
    }

    func finishWatch(_ id: String, text: String) {
        heldIDs.remove(id)
        pending.removeValue(forKey: id)?.resume(returning: detail(id, text: text))
    }

    func emitSnapshot(
        _ id: String, text: String, approvalID: String? = nil, watchID: String? = nil,
        modelId: String? = nil, reasoningEffort: String? = nil
    ) async {
        var params = detail(id, text: text, approvalID: approvalID).objectValue!
        params["watchId"] = .string(watchID ?? watchIDs[id] ?? "")
        if let modelId { params["modelId"] = .string(modelId) }
        if let reasoningEffort { params["reasoningEffort"] = .string(reasoningEffort) }
        await event?(.object([
            "type": .string("event"), "topic": .string("session.snapshot"),
            "params": .object(params)
        ]))
    }

    func emitSubmissionSnapshot(
        _ id: String, running: Bool = false, admitted: [(String, String)] = [],
        queued: [(String, String)] = [], canceled: [String] = [], imageIDs: [String] = []
    ) async {
        var params = detail(id, text: id).objectValue!
        let images = JSONValue.array(imageIDs.map {
            .object(["kind": .string("image"), "id": .string($0), "name": .string("same.png")])
        })
        var session = summary(id).objectValue!
        session["status"] = .string(running ? "running" : "idle")
        params["session"] = .object(session)
        params["messages"] = .array([])
        params["transcript"] = .object([
            "entries": .array(admitted.enumerated().map { index, message in
                .object([
                    "type": .string("user"), "id": .string("host-\(index)"),
                    "seq": .number(Double(index + 1)), "text": .string(message.1), "requestId": .string(message.0),
                    "attachments": images
                ])
            }), "turns": .array([])
        ])
        params["queuedMessages"] = .array(queued.enumerated().map { index, message in
            .object([
                "id": .string("queue-\(index)"), "text": .string(message.1),
                "editable": .bool(true), "requestId": .string(message.0), "attachments": images
            ])
        })
        params["canceledRequestIds"] = .array(canceled.map(JSONValue.string))
        params["watchId"] = .string(watchIDs[id] ?? "")
        await event?(.object([
            "type": .string("event"), "topic": .string("session.snapshot"), "params": .object(params)
        ]))
    }

    func emitQuestionSnapshot(_ id: String) async {
        var params = detail(id, text: id).objectValue!
        params["questions"] = .array([.object([
            "id": .string("question-\(id)"), "sessionId": .string(id), "state": .string("continued"),
            "questions": .array([.object([
                "id": .string("name"), "question": .string("Name?"), "multiSelect": .bool(false), "options": .array([])
            ])])
        ])])
        params["watchId"] = .string(watchIDs[id] ?? "")
        await event?(.object(["type": .string("event"), "topic": .string("session.snapshot"), "params": .object(params)]))
    }

    /// A snapshot of a conversation that has nothing in it yet.
    func emitEmptySnapshot(_ id: String) async {
        var params = detail(id, text: id).objectValue!
        params["messages"] = .array([])
        params["watchId"] = .string(watchIDs[id] ?? "")
        await event?(.object([
            "type": .string("event"), "topic": .string("session.snapshot"),
            "params": .object(params)
        ]))
    }

    /// A snapshot in the plugin's "transcript" mode: structured entries, a paused goal and plan mode on.
    func emitTranscriptSnapshot(_ id: String) async {
        var params = detail(id, text: id).objectValue!
        params["messages"] = .array([])
        params["transcript"] = .object([
            "entries": .array([
                .object(["type": .string("user"), "id": .string("u1"), "seq": .number(1), "text": .string("你好")]),
                .object([
                    "type": .string("assistant"), "id": .string("a1"), "seq": .number(2), "text": .string("你好呀"),
                    "turn": .number(1), "step": .number(1)
                ])
            ]),
            "turns": .array([.object([
                "turn": .number(1), "start": .number(0), "end": .number(2_000), "outcome": .string("done")
            ])])
        ])
        params["goal"] = .object([
            "id": .string("g1"), "phase": .string("paused"), "objective": .string("ship it")
        ])
        params["planMode"] = .bool(true)
        params["watchId"] = .string(watchIDs[id] ?? "")
        await event?(.object([
            "type": .string("event"), "topic": .string("session.snapshot"),
            "params": .object(params)
        ]))
    }

    private func summary(_ id: String) -> JSONValue {
        var row: [String: JSONValue] = [
            "id": .string(id), "title": .string(id),
            "updatedAt": .number(1), "status": .string("idle")
        ]
        if let workspaceId = createdWorkspaces[id] { row["workspaceId"] = .string(workspaceId) }
        if id == "assistant" { row["isAssistant"] = .bool(true) }
        return .object(row)
    }

    private func detail(_ id: String, text: String, approvalID: String? = nil) -> JSONValue {
        var result: [String: JSONValue] = [
            "session": summary(id),
            "planMode": .bool(planModes[id] ?? false),
            "queuedMessages": .array(queues[id] ?? []),
            "messages": .array([.object([
                "id": .string("message-" + id), "role": .string("assistant"), "text": .string(text)
            ])]),
            "context": .array([]), "trace": .array([]), "team": .array([]),
            "approvals": .array(approvalID.map { approvalID in
                [.object([
                    "id": .string(approvalID), "sessionId": .string(id), "title": .string("Review")
                ])]
            } ?? [])
        ]
        if let transcript = historyReplies[id] { result["transcript"] = transcript }
        for (key, value) in sessionConfigurations[id] ?? [:] { result[key] = value }
        return .object(result)
    }
}
