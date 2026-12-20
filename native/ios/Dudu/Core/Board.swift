import Foundation

// The board (the phone's home page) and the Collector, as the plugin answers them (`host/native-board.mjs`).
// The words are the desktop interface's own; the models hold plain rows and no markup.

// MARK: Board

struct BoardIssueParent: Codable, Equatable, Sendable {
    var id: Int
    var ref: String?
    var title: String
    var status: String
    var statusType: String

    func label(for child: String) -> String { "\(title)#\(child)" }

    func matches(_ query: String, child: String) -> Bool {
        label(for: child).localizedCaseInsensitiveContains(query)
            || (ref ?? "#\(id)").localizedCaseInsensitiveContains(query)
    }
}

struct BoardSubIssueProgress: Codable, Equatable, Sendable {
    var total: Int
    var done: Int
}

/// One issue, as a row of the board: a title, the agent that has it and what that agent is doing, and the DSH session behind it.
struct BoardIssue: Codable, Identifiable, Equatable, Sendable {
    var id: Int
    var ref: String?
    var title: String
    var parent: BoardIssueParent?
    var subIssues: BoardSubIssueProgress?
    var agent: String?
    var sessionState: String?
    var deepSleep: Bool?
    var status: String
    var statusType: String
    var priority: String
    var project: String?
    var dueAt: Double?
    var updatedAt: Double
    /// The DSH session of the issue, when the phone can open one.
    var sessionId: String?
    /// Only in the answer of `issue.get`.
    var description: String?
    var hasSession: Bool?
    var createdAt: Double?
    var source: String?
    var projectInfo: IssueProject?
    var labels: [IssueLabel]?
    var children: [BoardIssue]?
    /// Only on the rows of a todo card: the latest message of the issue's session (the owner's own words or the agent's) when the card was made.
    var latest: IssueLatest?

    var sessionAgent: SessionAgent? { agent.flatMap(SessionAgent.init(rawValue:)) }
    var workState: SessionActivityState { sessionState.flatMap(SessionActivityState.init(rawValue:)) ?? .idle }
    /// What the issue is called by: its project's reference, else its number.
    var reference: String { ref ?? "#\(id)" }
}

/// The latest message of an issue's session, as the plugin kept it (`host/assistant/home/latest.mjs`): who said it (`me` or `agent`), what and when.
struct IssueLatest: Codable, Equatable, Sendable {
    var who: String
    var text: String
    var at: Double

    var isMine: Bool { who == "me" }
}

struct BoardMessageRead: Codable, Equatable, Sendable {
    var through: Int
    var manual: Bool
    var kind: String
}

/// The row projects its latest locally synced message and the owner's read position.
struct BoardConversation: Codable, Identifiable, Equatable, Sendable {
    var id: String
    var title: String
    var sessionId: String?
    var issue: BoardIssue?
    var preview: String
    var receivedAt: Double
    var sessionState: SessionActivityState
    var deepSleep: Bool
    var unread: Bool
    var readSeq: Int
    var pinned: Bool
    var previewSeq: Int? = nil
    var previewEntryId: String? = nil
    var messageRead: BoardMessageRead? = nil
    var messageEntries: [TranscriptEntry]? = nil

    var isAssistant: Bool { id == "assistant" }
    var displayTitle: String { isAssistant ? L10n.text("嘟嘟") : issue?.parent?.label(for: title) ?? title }
    var messagePosition: BoardMessagePosition? {
        guard let sessionId else { return nil }
        let entries = messageEntries ?? []
        let incoming = unread && messageRead?.kind == "message" && entries.contains { $0.seq == Double(readSeq) }
        guard previewSeq != nil || previewEntryId != nil || incoming else { return nil }
        return BoardMessagePosition(sessionID: sessionId, seq: incoming ? readSeq : previewSeq,
                                    entryID: incoming ? nil : previewEntryId, entries: entries)
    }

    mutating func projectMessages() {
        guard messageRead != nil else { return }
        if let previewSeq, let message = messageEntries?.first(where: { $0.seq == Double(previewSeq) }) {
            let text = message.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !text.isEmpty {
                preview = String((message.type == "assistant" ? text.components(separatedBy: "\n\n").last ?? text : text).prefix(300))
            }
            receivedAt = message.time ?? receivedAt
        }
        unread = projectedUnread
        if sessionState != .processing { sessionState = unread ? .unread : .idle }
    }

    var projectedUnread: Bool {
        guard let read = messageRead else { return unread }
        return read.manual || (readSeq > read.through
            && (read.kind != "message" || messageEntries?.contains { $0.seq == Double(readSeq) } == true))
    }

    func retainingMessages(from previous: Self) -> Self {
        guard messageRead != nil, messageEntries == nil, sessionId == previous.sessionId else { return self }
        var row = self
        row.messageEntries = previous.messageEntries
        return row
    }

    static func unreadSessionCount(in rows: [Self]) -> Int {
        Set(rows.filter(\.unread).compactMap(\.sessionId)).count
    }
}

extension BoardConversation {
    private enum CodingKeys: String, CodingKey {
        case id, title, sessionId, issue, preview, receivedAt, sessionState, deepSleep, unread, readSeq, pinned
        case previewSeq, previewEntryId, messageRead, messageEntries
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        title = try values.decode(String.self, forKey: .title)
        sessionId = try values.decodeIfPresent(String.self, forKey: .sessionId)
        issue = try values.decodeIfPresent(BoardIssue.self, forKey: .issue)
        preview = try values.decodeIfPresent(String.self, forKey: .preview) ?? ""
        receivedAt = try values.decodeIfPresent(Double.self, forKey: .receivedAt) ?? 0
        sessionState = try values.decode(SessionActivityState.self, forKey: .sessionState)
        deepSleep = try values.decode(Bool.self, forKey: .deepSleep)
        unread = try values.decodeIfPresent(Bool.self, forKey: .unread) ?? false
        readSeq = try values.decode(Int.self, forKey: .readSeq)
        pinned = try values.decodeIfPresent(Bool.self, forKey: .pinned) ?? false
        previewSeq = try values.decodeIfPresent(Int.self, forKey: .previewSeq)
        previewEntryId = try values.decodeIfPresent(String.self, forKey: .previewEntryId)
        messageRead = try values.decodeIfPresent(BoardMessageRead.self, forKey: .messageRead)
        messageEntries = try values.decodeIfPresent([TranscriptEntry].self, forKey: .messageEntries)
    }
}

struct BoardMessagePosition: Equatable {
    let sessionID: String
    let seq: Int?
    let entryID: String?
    var entries: [TranscriptEntry] = []

    func isCovered(by transcript: Transcript?) -> Bool {
        guard let transcript else { return false }
        if let seq {
            return transcript.entries.contains { entry in
                (entries.isEmpty ? (entry.seq ?? -1) >= Double(seq) : entry.seq == Double(seq))
                    && (entry.type == "user" || entry.type == "assistant" && !(entry.text ?? "").isEmpty)
            }
        }
        return transcript.entries.contains { $0.id == entryID && $0.outcome == "success" }
    }
}

enum BoardTab: String, CaseIterable, Identifiable, Sendable {
    case active, unread, all

    var id: String { rawValue }
    var title: String {
        switch self {
        case .active: return L10n.text("进行中")
        case .unread: return L10n.text("未读")
        case .all: return L10n.text("全部")
        }
    }

    /// The workflow part of a scope. 未读 is about reading, not workflow: it holds every unread conversation.
    func includes(statusType: String) -> Bool {
        switch self {
        case .active: return ["todo", "in_progress", "in_review"].contains(statusType)
        case .unread, .all: return true
        }
    }

    func includes(_ row: BoardConversation) -> Bool {
        if self == .unread { return row.unread }
        if let issue = row.issue { return includes(statusType: issue.statusType) }
        return true
    }
}

struct BoardAnswer: Decodable, Sendable {
    var outcome: String
    var tab: String?
    var total: Int?
    var conversations: [BoardConversation]?
    var pins: [String]?
    var unreadCount: Int?
    var statuses: [IssueWorkflowStatus]?
    /// What the computer calls exactly this board, when it says (`board.version`): sent back as `known`, so that a board that did not change is not sent again.
    var version: String?
    /// `board.delta`: instead of `conversations`, what changed since the version the phone sent (host/native-list-delta.mjs).
    var delta: ListDelta<BoardConversation>?
    var syncCursor: String?
    var syncBase: String?
    var patches: [ListDelta<BoardConversation>]?
    var rowPatches: [BoardRowPatch]?
}

private struct IssueAnswer: Decodable, Sendable {
    var outcome: String
    var issue: BoardIssue?
    var items: [BoardIssue]?
    var sessionId: String?
    var project: IssueProject?
    var label: IssueLabel?
    var forwardNote: Bool?
}

private struct IssueDeletionAnswer: Decodable, Sendable {
    var outcome: String
    var preview: Bool?
    var token: String?
    var issue: BoardIssue?
    var forgotten: Bool?
    var id: Int?
    var code: String?
}

/// The board and what the phone does with an issue: list, open its session, make one.
@MainActor
final class BoardModel: ObservableObject {
    enum LoadState: Equatable { case loading, loaded, failed }

    @Published private(set) var tab: BoardTab = .active
    @Published private(set) var filters = BoardFilters()
    @Published private(set) var displayProperties = BoardDisplayProperties()
    @Published private(set) var filterStatuses: [IssueWorkflowStatus] = []
    @Published private(set) var states: [BoardTab: LoadState] = [:]
    @Published private(set) var deleting: Set<Int> = []
    @Published private(set) var conversationsByTab: [BoardTab: [BoardConversation]] = [:]
    @Published private(set) var pinOrder: [String] = []
    @Published private(set) var changing: Set<String> = []
    /// Creation drafts outlive their sheets and remain associated with their original computer and source.
    var creationDrafts: [IssueCreationDraftKey: IssueCreationDraft] = [:]
    var report: ((DuduToastMessage) -> Void)?
    /// When the board last asked the computer for its list (a push, the timer or a pull): the timer is a safety net, so it asks only when nothing has asked for a while.
    private(set) var lastRefreshAt = Date.distantPast
    private(set) var needsSyncRecovery = true
    private let json = DuduJSON()
    private var refreshID: UUID?
    private var refreshPending = false
    private var resetID = UUID()
    private var mutationRevision = 0
    /// The version the computer gave the board this phone holds, and the `mutationRevision` it was read at: a board the phone changed itself since (a pin, a read) is read whole.
    private var boardVersion: String?
    private var boardBaseRows: [BoardConversation]?
    private var boardBasePins: [String] = []
    private var syncCursor: String?
    private var boardVersionRevision = -1
    private let storage: any DuduBoardStorage
    private let wakeStore: any BoardWakeStore
    private let previewPreparation = BoardPreviewPreparation()
    private var computerID: String?
    private var restoreTask: Task<Void, Never>?
    private var writeTask: Task<Void, Never>?
    private var savedSnapshot: BoardSnapshot?
    private var loggedServiceRun = Date.distantPast
    private struct VisibleRead {
        var receipt: VisibleSessionRead
        var originals: [BoardTab: [BoardConversation]]
    }
    private var visibleReads: [String: VisibleRead] = [:]

    private let filterStore: BoardFilterStore
    private let displayStore: BoardDisplayStore

    init(
        storage: any DuduBoardStorage = FileBoardStorage.shared, wakeStore: any BoardWakeStore = KeychainVault(),
        filterStore: BoardFilterStore = BoardFilterStore(), displayStore: BoardDisplayStore = BoardDisplayStore()
    ) {
        self.storage = storage
        self.wakeStore = wakeStore
        self.filterStore = filterStore
        self.displayStore = displayStore
    }

    var state: LoadState { states[tab] ?? states[.all] ?? .loading }

    // Older snapshots can hold individual scopes. New refreshes replace them with one complete list.
    var scopedConversations: [BoardConversation] {
        let rows = conversationsByTab[tab] ?? conversationsByTab[.all] ?? []
        return tab == .all ? rows : rows.filter(tab.includes)
    }
    var conversations: [BoardConversation] { filters.matching(scopedConversations) }
    /// Count exactly the list and pinned shelf the owner can open, once per session.
    /// The server's all-workflow total includes hidden completed/cancelled conversations.
    var unreadCount: Int {
        BoardConversation.unreadSessionCount(in: conversations + pinnedConversations)
    }

    var filterLabels: [String: IssueLabel] {
        let scopes = conversationsByTab[.all].map { [$0] } ?? Array(conversationsByTab.values)
        return scopes.reduce(into: [:]) { labels, rows in
            for row in rows {
                for label in row.issue?.labels ?? [] { labels[String(label.id)] = label }
            }
        }
    }

    var pinnedConversations: [BoardConversation] {
        guard !pinOrder.isEmpty else { return [] }
        let keys = Set(pinOrder)
        var pinned: [String: BoardConversation] = [:]
        for scope in [BoardTab.all, .active] {
            for row in conversationsByTab[scope] ?? [] where row.pinned && keys.contains(row.id) {
                if pinned[row.id] == nil { pinned[row.id] = row }
            }
        }
        return pinOrder.compactMap { pinned[$0] }
    }

    func select(_ next: BoardTab) {
        if tab != next { tab = next; AppNotifications.shared.setUnreadCount(unreadCount) }
    }

    func toggle(_ option: BoardFilterOption, in field: BoardFilterField) {
        filters.toggle(option.id, in: field)
        if let computerID { filterStore.save(filters, for: computerID) }
        AppNotifications.shared.setUnreadCount(unreadCount)
    }

    /// 重置: the filter is cleared, and so is what was kept of it.
    func resetFilters() {
        if !filters.isEmpty { filters = BoardFilters(); AppNotifications.shared.setUnreadCount(unreadCount) }
        if let computerID { filterStore.remove(for: computerID) }
    }

    func setDisplayProperties(project: Bool? = nil, priority: Bool? = nil) {
        if let project { displayProperties.project = project }
        if let priority { displayProperties.priority = priority }
        if let computerID { displayStore.save(displayProperties, for: computerID) }
    }

    /// Forget what was read: another computer has another board.
    func reset(for computerID: String?) {
        guard computerID != self.computerID else { return }
        self.computerID = computerID
        restoreTask?.cancel()
        restoreTask = nil
        savedSnapshot = nil
        resetID = UUID()
        refreshID = nil
        mutationRevision += 1
        boardVersion = nil
        boardBaseRows = nil
        boardBasePins = []
        syncCursor = nil
        needsSyncRecovery = true
        refreshPending = false
        visibleReads = [:]
        conversationsByTab = [:]
        filterStatuses = []
        // Each computer's board opens with the filter last chosen on it (nothing when none was kept).
        filters = computerID.map(filterStore.load) ?? BoardFilters()
        displayProperties = computerID.map(displayStore.load) ?? BoardDisplayProperties()
        pinOrder = []
        changing = []
        AppNotifications.shared.setUnreadCount(0)
        states = [:]
        deleting = []
        tab = .active
        guard let computerID else { return }
        let reset = resetID
        let precedingWrite = writeTask
        restoreTask = Task {
            await precedingWrite?.value
            do {
                guard let snapshot = try await newestWrittenSnapshot(for: computerID) else { return }
                try snapshot.validate(for: computerID)
                await apply(snapshot, reset: reset)
            } catch {
                if !Task.isCancelled, reset == resetID { DuduLog.networkFailure("board.cache.restore.fail", error: error) }
            }
        }
    }

    /// Show what the cache holds. `reset` is the board it was read for: another computer, or a later reset, drops it.
    private func apply(_ snapshot: BoardSnapshot, reset: UUID) async {
        var prepared: [BoardTab: [BoardConversation]] = [:]
        for (key, rows) in snapshot.conversationsByTab {
            if let tab = BoardTab(rawValue: key) {
                prepared[tab] = await previewPreparation.prepare(rows, pins: snapshot.pins, sortByRecency: snapshot.syncCursor != nil)
            }
        }
        guard !Task.isCancelled, reset == resetID else { return }
        conversationsByTab = prepared
        states = conversationsByTab.mapValues { _ in .loaded }
        filterStatuses = snapshot.filterStatuses ?? []
        pinOrder = snapshot.pins
        // The rows are the board the computer gave that name to, so the next read says it, and a board that did not change is not sent again (a cache written before it was kept has none).
        boardVersion = snapshot.boardVersion
        syncCursor = snapshot.syncCursor
        boardBaseRows = syncCursor != nil ? snapshot.conversationsByTab[BoardTab.all.rawValue]
            : boardVersion != nil ? prepared[.all] : nil
        boardBasePins = snapshot.pins
        boardVersionRevision = mutationRevision
        savedSnapshot = snapshot
        AppNotifications.shared.setUnreadCount(unreadCount)
        DuduLog.record("board.cache.restore", counts: ["rowCount": conversations.count])
    }

    /// What the phone wrote while it was away: the board in the App's own cache (`BoardWake`, the App woken by a silent push), or a newer one that the notification extension left in the
    /// Keychain (`BoardWakeRecord`), which is turned into a snapshot, kept in the App's cache too, and returned.
    private func newestWrittenSnapshot(for computerID: String) async throws -> BoardSnapshot? {
        let own = try await storage.load(for: computerID)
        guard let file = await BoardWakeRecord.read(computerID: computerID, from: wakeStore),
              file.isNewer(than: own?.syncCursor, at: own?.savedAt ?? .distantPast),
              let answer = try? await json.decode(BoardAnswer.self, from: file.answer),
              answer.outcome == "success", let rows = answer.conversations else {
            await own?.shareWithNotificationExtension(using: wakeStore)
            return own
        }
        DuduLog.record("board.wake.service", state: "adopted")
        let prepared = await previewPreparation.prepare(rows)
        let snapshot = BoardSnapshot(
            computerID: computerID, conversationsByTab: [BoardTab.all.rawValue: answer.syncCursor == nil ? prepared : rows], pins: answer.pins ?? [],
            unreadCount: BoardConversation.unreadSessionCount(in: prepared), filterStatuses: answer.statuses ?? [], savedAt: file.savedAt,
            boardVersion: answer.version, syncCursor: answer.syncCursor
        )
        guard (try? snapshot.validate(for: computerID)) != nil else { return own }
        if snapshot != own { try? await storage.save(snapshot) }
        return snapshot
    }

    /// The phone was woken while it was away and wrote a newer board (`BoardWake`, or the notification extension): show it at once on coming back, before the connection is back. A board that
    /// is not newer than the one held is left alone.
    func adoptNewerSnapshot() async {
        guard let computerID else { return }
        let reset = resetID
        await restoreTask?.value
        // What the notification extension did the last time it ran (its own log cannot be reached): said once in the App's log.
        if let run = await BoardWakeStatus.load(from: wakeStore), run.at > loggedServiceRun {
            loggedServiceRun = run.at
            DuduLog.record("board.service.last", elapsedMs: run.elapsedMs, state: run.written ? "written" : run.failure == nil ? "same" : "failed", code: run.failure)
        }
        guard reset == resetID, refreshID == nil, changing.isEmpty, visibleReads.isEmpty,
              let snapshot = try? await newestWrittenSnapshot(for: computerID),
               reset == resetID, refreshID == nil, changing.isEmpty, visibleReads.isEmpty,
               let wrote = snapshot.savedAt,
               BoardWakeRecord.isNewer(cursor: snapshot.syncCursor, at: wrote, than: syncCursor, at: savedSnapshot?.savedAt ?? .distantPast),
              snapshot != savedSnapshot else { return }
        DuduLog.record("board.wake.adopt", state: "newer")
        await apply(snapshot, reset: reset)
    }

    /// Save settled presentation facts, never an optimistic mutation that may still fail.
    private func persist() {
        AppNotifications.shared.setUnreadCount(unreadCount)
        guard let computerID, !conversationsByTab.isEmpty, changing.isEmpty, visibleReads.isEmpty else { return }
        let synced = syncCursor == nil ? nil : boardBaseRows
        let snapshot = BoardSnapshot(
            computerID: computerID,
            conversationsByTab: synced.map { [BoardTab.all.rawValue: $0] }
                ?? Dictionary(uniqueKeysWithValues: conversationsByTab.map { ($0.key.rawValue, $0.value) }),
            pins: synced == nil ? pinOrder : boardBasePins,
            unreadCount: synced.map { Set($0.filter(\.projectedUnread).compactMap(\.sessionId)).count } ?? unreadCount,
            filterStatuses: filterStatuses, savedAt: Date(),
            // Only while the rows are the computer's own (nothing was changed here since they were read).
            boardVersion: boardVersionRevision == mutationRevision ? boardVersion : nil, syncCursor: synced == nil ? nil : syncCursor
        )
        guard snapshot != savedSnapshot else { return }
        savedSnapshot = snapshot
        let precedingWrite = writeTask
        let reset = resetID
        writeTask = Task {
            await precedingWrite?.value
            do {
                try await storage.save(snapshot)
                if reset == resetID { await snapshot.shareWithNotificationExtension(using: wakeStore) }
            } catch {
                if reset == resetID, savedSnapshot == snapshot { savedSnapshot = nil }
                DuduLog.networkFailure("board.cache.save.fail", error: error)
            }
        }
    }

    /// Bring the saved board up to date so changing scope or filters needs only the current local rows.
    func refresh(using store: DuduStore, update: JSONValue? = nil) async {
        reset(for: store.activeComputer?.id)
        let restoring = resetID
        let startingConnection = store.connectionRevision
        await restoreTask?.value
        guard !Task.isCancelled, restoring == resetID, startingConnection == store.connectionRevision else { return }
        guard store.status == .connected else { return }
        // A cancelled request from an old connection must never hold the homepage refresh gate.
        let currentReads = visibleReads.filter {
            $0.value.receipt.connection == store.connectionRevision && $0.value.receipt.target.computerID == store.activeComputer?.id
        }
        if currentReads.count != visibleReads.count { visibleReads = currentReads; mutationRevision += 1 }
        if refreshID != nil || !changing.isEmpty { refreshPending = true; return }
        let flight = UUID()
        refreshID = flight
        refreshPending = false
        let reset = resetID
        let connection = store.connectionRevision
        defer {
            if refreshID == flight {
                refreshID = nil
                if refreshPending && changing.isEmpty {
                    refreshPending = false
                    // An in-flight poll cannot hide a mutation's authoritative refresh until the next timer tick.
                    Task { if reset == resetID { await refresh(using: store) } }
                }
            }
        }
        let revision = mutationRevision
        lastRefreshAt = Date()
        needsSyncRecovery = true
        if conversationsByTab[.all] == nil, states[.all] != .loading { states[.all] = .loading }
        do {
            var parameters: [String: JSONValue] = [
                "tab": .string(BoardTab.all.rawValue), "layout": .string("chat"), "filterData": .bool(true),
            ]
            let sync = store.supportsBoardSync
            let requestKey = sync ? "syncCursor" : "known"
            let replyKey = sync ? "syncCursor" : "version"
            let known = boardBaseRows == nil ? nil : (sync ? syncCursor : boardVersion)
            if sync { parameters["sync"] = .bool(true) }
            if let known { parameters[requestKey] = .string(known) }
            let value: JSONValue
            let pushedBase = sync ? update?["syncBase"] : update?["delta"]?["base"]
            if let update, let known, let current = update[replyKey]?.stringValue,
               current == known || pushedBase?.stringValue == known {
                if current == known {
                    if states != [.all: .loaded] { states = [.all: .loaded] }
                    if sync {
                        needsSyncRecovery = false
                        await store.confirmBoardCursor(known, connection: connection)
                    }
                    return
                }
                value = update
            } else {
                value = try await store.request("board.list", parameters)
            }
            if value["unchanged"]?.boolValue == true {
                guard !Task.isCancelled, reset == resetID, revision == mutationRevision,
                      connection == store.connectionRevision,
                      let known, known == value[replyKey]?.stringValue else { return }
                if states != [.all: .loaded] { states = [.all: .loaded] }
                if sync {
                    needsSyncRecovery = false
                    await store.confirmBoardCursor(known, connection: connection)
                }
                return
            }
            var answer = try await json.decode(BoardAnswer.self, from: BoardRowPatch.expandSnapshot(value))
            guard !Task.isCancelled, reset == resetID, revision == mutationRevision,
                  connection == store.connectionRevision else { return }
            guard answer.outcome == "success" else { throw DuduFailure.protocolError }
            let patches = sync ? answer.patches : answer.delta.map { [$0] }
            let patchBase = sync ? answer.syncBase : answer.delta?.base
            var merged: [BoardConversation]?
            if patches != nil || answer.rowPatches != nil {
                if let known, patchBase == known, let held = boardBaseRows {
                    if let fields = answer.rowPatches, sync {
                        merged = try? await previewPreparation.apply(fields, to: held)
                    } else if let patches {
                        merged = applyPatches(patches, to: held)
                    }
                }
                if merged == nil {
                    DuduLog.record("board.delta.refused", level: "warn")
                    parameters[requestKey] = nil
                    let full = try await store.request("board.list", parameters)
                    answer = try await json.decode(BoardAnswer.self, from: BoardRowPatch.expandSnapshot(full))
                    guard !Task.isCancelled, reset == resetID, revision == mutationRevision,
                          connection == store.connectionRevision else { return }
                    guard answer.outcome == "success" else { throw DuduFailure.protocolError }
                }
            }
            guard let rows = merged ?? answer.conversations else {
                DuduLog.record("board.contract.mismatch", level: "warn", state: "chat_layout_missing")
                throw DuduFailure.protocolError
            }
            var conversations = await previewPreparation.prepare(rows, pins: answer.pins ?? [], sortByRecency: answer.syncCursor != nil)
            guard !Task.isCancelled, reset == resetID, revision == mutationRevision,
                  connection == store.connectionRevision else { return }
            syncCursor = sync ? answer.syncCursor : nil
            boardBaseRows = syncCursor != nil ? rows : answer.version != nil ? conversations : nil
            boardBasePins = answer.pins ?? []
            // A poll may race a read request. Retain immediate feedback only through that
            // exact delivered sequence, while allowing other sessions to keep updating.
            var overlaidRead = false
            for index in conversations.indices {
                guard let session = conversations[index].sessionId, let pending = visibleReads[session],
                      conversations[index].unread, conversations[index].readSeq <= pending.receipt.seq else { continue }
                conversations[index].unread = false
                if conversations[index].sessionState == .unread { conversations[index].sessionState = .idle }
                overlaidRead = true
            }
            let boardRows: [BoardTab: [BoardConversation]] = [.all: conversations]
            if conversationsByTab != boardRows { conversationsByTab = boardRows }
            if filterStatuses != (answer.statuses ?? []) { filterStatuses = answer.statuses ?? [] }
            if pinOrder != (answer.pins ?? []) { pinOrder = answer.pins ?? [] }
            if states != [.all: .loaded] { states = [.all: .loaded] }
            boardVersion = answer.version
            boardVersionRevision = overlaidRead ? -1 : revision
            persist()
            if let syncCursor {
                needsSyncRecovery = false
                await store.confirmBoardCursor(syncCursor, connection: connection)
            }
        } catch {
            guard !Task.isCancelled, reset == resetID, connection == store.connectionRevision else { return }
            DuduLog.networkFailure("board.load.fail", error: error)
            if conversationsByTab[.all] == nil { states[.all] = .failed }
        }
    }

    private func applyPatches(_ patches: [ListDelta<BoardConversation>], to held: [BoardConversation]) -> [BoardConversation]? {
        guard !patches.isEmpty else { return nil }
        var rows = held
        for patch in patches {
            guard let merged = patch.applied(to: rows, replacing: { previous, next in
                next.retainingMessages(from: previous)
            }) else { return nil }
            rows = merged
        }
        return rows
    }

    func setPinned(_ entry: BoardConversation, using store: DuduStore) async {
        await changeHome(entry, method: "board.pin", params: ["pinned": .bool(!entry.pinned)], using: store)
    }

    func toggleUnread(_ entry: BoardConversation, using store: DuduStore) async {
        guard let session = entry.sessionId else { return }
        await changeHome(entry, method: "board.read", params: [
            "unread": .bool(!entry.unread), "sessionId": .string(session), "seq": .number(Double(entry.readSeq)),
        ], using: store)
    }

    func receiveSessionActivity(_ activity: WatchedSessionActivity, using store: DuduStore) {
        guard activity.target.computerID == store.activeComputer?.id,
              activity.connection == store.connectionRevision else { return }
        var changed = false
        for scope in BoardTab.allCases {
            guard var rows = conversationsByTab[scope] else { continue }
            for index in rows.indices where rows[index].sessionId == activity.target.sessionID && rows[index].readSeq <= activity.seq && !changing.contains(rows[index].id) {
                // Watch activity owns work and sleep, not homepage read receipts. A stale
                // idle/unread snapshot must not undo a person's explicit read action.
                rows[index].sessionState = activity.state == .processing ? .processing : (rows[index].unread ? .unread : .idle)
                rows[index].deepSleep = activity.asleep
            }
            if rows != conversationsByTab[scope] { conversationsByTab[scope] = rows; changed = true }
        }
        guard changed else { return }
        mutationRevision += 1
        persist()
    }

    /// Clear a visible unread badge in the same main-actor turn as its read request. Do not
    /// wait for the five-second homepage poll, nor clear a later, unseen message's sequence.
    func receiveVisibleRead(_ receipt: VisibleSessionRead, using store: DuduStore) {
        guard receipt.target.computerID == store.activeComputer?.id,
              receipt.connection == store.connectionRevision else { return }
        let session = receipt.target.sessionID
        switch receipt.phase {
        case .pending:
            let previous = visibleReads[session]
            // Stream-prefix receipts at the same completed cut cannot improve this list's
            // feedback; retain the first request rather than replacing it on every delta.
            if let previous, previous.receipt.seq >= receipt.seq { return }
            var originals = previous?.originals ?? [:]
            var cleared = false
            for scope in BoardTab.allCases {
                guard var rows = conversationsByTab[scope] else { continue }
                var changed = false
                for index in rows.indices where rows[index].sessionId == session && rows[index].readSeq <= receipt.seq && rows[index].unread {
                    if originals[scope]?.contains(where: { $0.id == rows[index].id }) != true {
                        originals[scope, default: []].append(rows[index])
                    }
                    rows[index].unread = false
                    if rows[index].sessionState == .unread { rows[index].sessionState = .idle }
                    changed = true
                }
                if changed { conversationsByTab[scope] = rows; cleared = true }
            }
            guard cleared || previous != nil else { return }
            visibleReads[session] = VisibleRead(receipt: receipt, originals: originals)
            mutationRevision += 1 // An older in-flight list must not restore the red badge.
        case .saved, .failed:
            guard let pending = visibleReads[session], pending.receipt.id == receipt.id else { return }
            visibleReads[session] = nil
            mutationRevision += 1
            if receipt.phase == .failed {
                for (scope, originals) in pending.originals {
                    guard var rows = conversationsByTab[scope] else { continue }
                    for original in originals {
                        guard let index = rows.firstIndex(where: { $0.id == original.id && $0.sessionId == session && $0.readSeq == original.readSeq }) else { continue }
                        rows[index].unread = original.unread
                        if rows[index].sessionState == .idle { rows[index].sessionState = original.sessionState }
                    }
                    if rows != conversationsByTab[scope] { conversationsByTab[scope] = rows }
                }
            }
            refreshPending = true
            Task { await refresh(using: store) }
        }
        AppNotifications.shared.setUnreadCount(unreadCount)
        persist()
    }

    private func changeHome(_ entry: BoardConversation, method: String, params: [String: JSONValue], using store: DuduStore) async {
        guard store.status == .connected, !changing.contains(entry.id) else { return }
        let reset = resetID
        let computer = store.activeComputer?.id
        // A person's explicit mark supersedes feedback from an older read request.
        if method == "board.read", let session = entry.sessionId { visibleReads[session] = nil }
        changing.insert(entry.id)
        mutationRevision += 1
        let before = conversationsByTab
        let previousPins = pinOrder
        for scope in BoardTab.allCases {
            guard var entries = conversationsByTab[scope], let index = entries.firstIndex(where: { $0.id == entry.id }) else { continue }
            if method == "board.pin" { entries[index].pinned = !entry.pinned }
            else {
                entries[index].unread = !entry.unread
                if entries[index].sessionState != .processing { entries[index].sessionState = entry.unread ? .idle : .unread }
            }
            conversationsByTab[scope] = entries
        }
        if method == "board.pin" {
            pinOrder.removeAll { $0 == entry.id }
            if !entry.pinned { pinOrder.append(entry.id) }
        }
        AppNotifications.shared.setUnreadCount(unreadCount)
        defer { finishHomeChange(entry.id, reset: reset, using: store) }
        var request = params
        request["target"] = .string(entry.id)
        let answer = await creationRequest(IssueAnswer.self, method, request, using: store)
        guard reset == resetID, computer == store.activeComputer?.id else { return }
        mutationRevision += 1
        if answer?.outcome != "success" {
            // Restore only this entry; another row may have completed an independent edit.
            for scope in BoardTab.allCases {
                if let original = before[scope]?.first(where: { $0.id == entry.id }),
                   let index = conversationsByTab[scope]?.firstIndex(where: { $0.id == entry.id }) {
                    conversationsByTab[scope]?[index] = original
                }
            }
            if method == "board.pin" {
                pinOrder.removeAll { $0 == entry.id }
                if let index = previousPins.firstIndex(of: entry.id) { pinOrder.insert(entry.id, at: min(index, pinOrder.count)) }
            }
            report?(DuduToastMessage(text: L10n.text("更改没能保存"), kind: .error))
        }
    }

    private func finishHomeChange(_ key: String, reset: UUID, using store: DuduStore) {
        guard reset == resetID else { return }
        changing.remove(key)
        persist()
        if changing.isEmpty { Task { if reset == resetID { await refresh(using: store) } } }
    }

    func complete(_ issue: BoardIssue, using store: DuduStore) async {
        let key = "issue:\(issue.id)"
        guard store.status == .connected, !changing.contains(key) else { return }
        let reset = resetID
        changing.insert(key)
        defer { finishHomeChange(key, reset: reset, using: store) }
        guard let options = await creationOptions(using: store), reset == resetID,
              let done = options.statuses.first(where: { $0.type == "done" }) else {
            if reset == resetID { report?(DuduToastMessage(text: L10n.text("更改没能保存"), kind: .error)) }
            return
        }
        if await update(issue, patch: ["status": .string(done.id)], using: store) == nil, reset == resetID {
            report?(DuduToastMessage(text: L10n.text("更改没能保存"), kind: .error))
        }
    }

    /// The owner confirmed this exact row. Recheck it on the computer before submitting its single-use deletion token.
    func delete(_ issue: BoardIssue, using store: DuduStore) async {
        guard !deleting.contains(issue.id) else { return }
        let computer = store.activeComputer?.id
        let connection = store.connectionRevision
        let reset = resetID
        deleting.insert(issue.id)
        defer {
            if reset == resetID { deleting.remove(issue.id) }
        }
        do {
            let value = try await store.request("issue.delete", ["id": .number(Double(issue.id))])
            let preview = try await json.decode(IssueDeletionAnswer.self, from: value)
            guard !Task.isCancelled, computer == store.activeComputer?.id, connection == store.connectionRevision else { return }
            guard preview.outcome == "success", preview.preview == true, let token = preview.token,
                  preview.issue?.id == issue.id, preview.issue?.title == issue.title, preview.issue?.ref == issue.ref else {
                throw DuduFailure.remote(preview.code?.uppercased() ?? "REQUEST_FAILED")
            }
            let removed = try await store.request("issue.delete", ["id": .number(Double(issue.id)), "token": .string(token)])
            let answer = try await json.decode(IssueDeletionAnswer.self, from: removed)
            guard !Task.isCancelled, computer == store.activeComputer?.id, connection == store.connectionRevision else { return }
            guard answer.outcome == "success", answer.forgotten == true, answer.id == issue.id else {
                throw DuduFailure.remote(answer.code?.uppercased() ?? "REQUEST_FAILED")
            }
            mutationRevision += 1
            for scope in BoardTab.allCases {
                conversationsByTab[scope]?.removeAll { $0.issue?.id == issue.id }
            }
            pinOrder.removeAll { $0 == "issue:\(issue.id)" }
            persist()
            await store.refreshSessions(quiet: true)
            await refresh(using: store)
        } catch {
            guard !Task.isCancelled, computer == store.activeComputer?.id, connection == store.connectionRevision else { return }
            DuduLog.networkFailure("issue.delete.fail", error: error)
            report?(DuduToastMessage(text: L10n.text("更改没能保存"), kind: .error))
        }
    }

    /// The session of an issue, put back in DSH's sidebar when it was folded away, and found among the phone's own list.
    /// Nil when the issue has none the phone can open.
    func session(of issue: BoardIssue, using store: DuduStore) async -> SessionSummary? {
        guard let sessionId = issue.sessionId else { return nil }
        if let row = conversationsByTab[.all]?.first(where: { $0.id == "issue:\(issue.id)" && $0.sessionId == sessionId }),
           row.messageEntries?.isEmpty == false {
            if store.status == .connected {
                let connection = store.connectionRevision
                Task {
                    guard connection == store.connectionRevision else { return }
                    _ = await session(ofIssue: issue.id, using: store)
                }
            }
            return SessionSummary(id: sessionId, title: issue.title, updatedAt: row.receivedAt,
                                  status: row.sessionState == .processing ? "running" : "idle",
                                  agent: issue.sessionAgent, sessionState: row.sessionState, deepSleep: row.deepSleep)
        }
        return await session(ofIssue: issue.id, using: store)
    }

    func session(ofIssue id: Int, using store: DuduStore) async -> SessionSummary? {
        do {
            let value = try await store.request("issue.open", ["id": .number(Double(id))])
            let answer = try await json.decode(IssueAnswer.self, from: value)
            guard answer.outcome == "success", let sessionId = answer.sessionId else { return nil }
            return await store.findSession(sessionId)
        } catch {
            DuduLog.networkFailure("issue.open.fail", error: error)
            return nil
        }
    }

    /// The issue whose session is open, when it is still among the board's rows.
    func openedIssue(for session: SessionSummary?) -> BoardIssue? {
        guard let session else { return nil }
        for scope in [tab, .all, .active] {
            if let issue = conversationsByTab[scope]?.first(where: { $0.sessionId == session.id })?.issue {
                return issue
            }
        }
        return nil
    }

    func detail(of issue: BoardIssue, using store: DuduStore) async -> BoardIssue? {
        let computer = store.activeComputer?.id
        let connection = store.connectionRevision
        do {
            let value = try await store.request("issue.get", ["id": .number(Double(issue.id))])
            let answer = try await json.decode(IssueAnswer.self, from: value)
            guard !Task.isCancelled, computer == store.activeComputer?.id, connection == store.connectionRevision else { return nil }
            return answer.outcome == "success" ? answer.issue : nil
        } catch {
            if !Task.isCancelled { DuduLog.networkFailure("issue.get.fail", error: error) }
            return nil
        }
    }

    /// The open issues with a conversation and whether this computer accepts a note with the records.
    func forwardDestinations(using store: DuduStore) async -> (issues: [BoardIssue], supportsNote: Bool)? {
        do {
            let value = try await store.request("issue.pick", ["withSession": .bool(true)])
            let answer = try await json.decode(IssueAnswer.self, from: value)
            return answer.outcome == "success" ? (answer.items ?? [], answer.forwardNote == true) : nil
        } catch {
            DuduLog.networkFailure("issue.pick.fail", error: error)
            return nil
        }
    }

    func creationOptions(using store: DuduStore) async -> IssueCreationOptions? {
        await creationRequest(IssueCreationOptions.self, "issue.options", using: store)
    }

    func creationModels(agent: SessionAgent, project: IssueProject, using store: DuduStore) async -> IssueModelOptions? {
        await creationRequest(IssueModelOptions.self, "issue.models", [
            "agent": .string(agent.rawValue),
            "project": .object(["name": .string(project.name), "path": .string(project.path ?? "")]),
        ], using: store)
    }

    func update(_ issue: BoardIssue, patch: [String: JSONValue], using store: DuduStore) async -> BoardIssue? {
        await change("issue.update", issue: issue, params: ["patch": .object(patch)], using: store)
    }

    /// With a selection, the model and reasoning level too: another agent takes over the running session, the same agent changes its model.
    func assign(_ issue: BoardIssue, agent: SessionAgent, project: IssueProject, selection: IssueModelSelection? = nil, using store: DuduStore) async -> BoardIssue? {
        guard let path = project.path, !path.isEmpty else { return nil }
        var params: [String: JSONValue] = [
            "agent": .string(agent.rawValue), "project": .object(["name": .string(project.name), "path": .string(path)]),
        ]
        if let selection { params["selection"] = selection.parameters }
        return await change("issue.assign", issue: issue, params: params, using: store)
    }

    private func change(_ method: String, issue: BoardIssue, params: [String: JSONValue], using store: DuduStore) async -> BoardIssue? {
        var params = params
        params["id"] = .number(Double(issue.id))
        guard let answer = await creationRequest(IssueAnswer.self, method, params, using: store),
              answer.outcome == "success", let changed = answer.issue, changed.id == issue.id else { return nil }
        mutationRevision += 1
        // Keep the latest received message while changing issue metadata; workflow stays explicit.
        for scope in BoardTab.allCases {
            guard let entries = conversationsByTab[scope] else { continue }
            conversationsByTab[scope] = entries.compactMap { entry in
                guard entry.issue?.id == changed.id else { return entry }
                guard scope.includes(statusType: changed.statusType) else { return nil }
                var fresh = entry
                fresh.title = changed.title
                fresh.issue = changed
                if fresh.sessionId != changed.sessionId {
                    fresh.preview = ""; fresh.receivedAt = 0; fresh.unread = false; fresh.readSeq = -1
                    fresh.sessionState = changed.workState; fresh.deepSleep = changed.deepSleep == true
                }
                fresh.sessionId = changed.sessionId
                return fresh
            }
        }
        persist()
        await refresh(using: store)
        return changed
    }

    func parentIssues(query: String, using store: DuduStore) async -> [BoardIssue]? {
        guard let answer = await creationRequest(IssueAnswer.self, "issue.parents", ["q": .string(query)], using: store),
              answer.outcome == "success" else { return nil }
        return answer.items ?? []
    }

    func createProject(name: String, path: String, createDirectory: Bool, using store: DuduStore) async -> IssueProject? {
        var params: [String: JSONValue] = ["path": .string(path), "createDirectory": .bool(createDirectory)]
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { params["name"] = .string(trimmed) }
        guard let answer = await creationRequest(IssueAnswer.self, "issue.project.create", params, using: store),
              answer.outcome == "success" else { return nil }
        return answer.project
    }

    func createLabel(name: String, color: String, using store: DuduStore) async -> IssueLabel? {
        guard let answer = await creationRequest(IssueAnswer.self, "issue.label.create", ["name": .string(name), "color": .string(color)], using: store),
              answer.outcome == "success" else { return nil }
        return answer.label
    }

    /// The creation form keeps its choices on the computer it opened for, including while JSON is decoded off the main thread.
    private func creationRequest<T: Decodable & Sendable>(
        _ type: T.Type, _ method: String, _ params: [String: JSONValue] = [:], using store: DuduStore
    ) async -> T? {
        let computer = store.activeComputer?.id
        let connection = store.connectionRevision
        do {
            let value = try await store.request(method, params)
            let answer = try await json.decode(type, from: value)
            guard !Task.isCancelled, computer == store.activeComputer?.id, connection == store.connectionRevision else { return nil }
            return answer
        } catch {
            if !Task.isCancelled { DuduLog.networkFailure("\(method).fail", error: error) }
            return nil
        }
    }

    /// A new issue; with `record`, made of that collected record. Nil when it was not made.
    func create(_ draft: IssueCreationDraft, record: Int?, using store: DuduStore) async -> BoardIssue? {
        var params = draft.parameters
        if let record { params["record"] = .number(Double(record)) }
        guard let answer = await creationRequest(IssueAnswer.self, "issue.create", params, using: store),
              answer.outcome == "success", let issue = answer.issue else { return nil }
        await refresh(using: store)
        return issue
    }
}

// MARK: Collector

enum CollectorTab: String, CaseIterable, Identifiable, Sendable {
    case todo, done

    var id: String { rawValue }
    var title: String {
        switch self {
        case .todo: return L10n.text("待处理")
        case .done: return L10n.text("已处理")
        }
    }
}

struct CollectorIssue: Codable, Equatable, Sendable {
    var id: Int
    var ref: String?
    var title: String
    var status: String
    var statusType: String

    var reference: String { ref ?? "#\(id)" }
}

struct CollectorContext: Codable, Equatable, Sendable {
    var from: String?
    var at: Double?
    var text: String?
}

/// One message of a conversation record (`inbox.get`'s `record.messages`, split by the plugin from the text's one-line-per-message form): its time as the plugin wrote it, `MM-DD HH:mm`, who said it
/// and what. A phone that is given none shows the record's text as it is.
struct CollectorMessage: Codable, Equatable, Sendable {
    var at: String
    var from: String?
    var text: String

    /// `MM-DD`, the date of the divider the message sits under.
    var day: String { String(at.prefix(5)) }
    /// `HH:mm`.
    var time: String { String(at.dropFirst(6)) }
}

/// One collected record: what a collector brought back, without its words (those come with `inbox.get`). Codable because a card of 嘟嘟's chat keeps some (`QuickCard`).
struct CollectorRecord: Codable, Identifiable, Equatable, Sendable {
    var id: Int
    var ref: String?
    var connector: String
    var connectorName: String
    /// The icon key of the service the collector reads through, when it is one of the catalog's.
    var connectorIcon: String?
    var title: String
    var from: String?
    var at: Double?
    var url: String?
    var done: Bool?
    var revision: Int?
    var unread: Bool?
    /// What became of it: an issue made of it, or a note shared to one (`issue`, `note`).
    var verdict: String?
    var issue: CollectorIssue?
    var text: String?
    /// A conversation's messages one by one, when the plugin could tell them apart (only in `inbox.get`); an older plugin sends none and the text is shown as it is.
    var messages: [CollectorMessage]?
    var context: [CollectorContext]?
    /// The collector's session is going back to the source to read what is around this record (`inbox.complete`); `inbox.get` says it, and an older plugin says nothing.
    var completing: Bool?
    /// Why the last such completion failed, in the plugin's own words (English system text, which the plugin keeps ten minutes).
    var completeError: String?

    /// The line under the title: who it is from and which collector brought it. Its number (`r143`) is the second line of the column at the right, where a line that is cut short cannot take it
    /// away (owner, 2026-11-11, option A of `.local/designs/record-id-2026-11-11/`, on records that read alike: "设计一个 id 吧，不然我都不知道哪个是哪个"; 2026-11-18, the inbox redesign).
    var byLine: String { [from ?? "", connectorName].filter { !$0.isEmpty }.joined(separator: " · ") }
}

/// What the owner can do with a record without making an issue of it.
enum CollectorMark: String, Sendable {
    case done, delete, restore

    var toast: String? {
        switch self {
        case .done: return nil
        case .delete: return L10n.text("已删除")
        case .restore: return L10n.text("已恢复")
        }
    }
}

struct CollectorDraft: Decodable, Equatable, Sendable {
    var title: String
    var brief: String
}

private struct CollectorAnswer: Decodable, Sendable {
    var outcome: String
    var items: [CollectorRecord]?
    var nextCursor: String?
    var total: Int?
    var unreadCount: Int?
    var record: CollectorRecord?
    var draft: CollectorDraft?
    var changed: Int?
    var issue: CollectorShared?
    /// `inbox.complete`: whether a completion was begun; an answer that is not a success says why, in the plugin's own words.
    var started: Bool?
    var message: String?
    var delta: ListDelta<CollectorRecord>?
}

struct CollectorPage: Codable, Equatable, Sendable {
    var items: [CollectorRecord]
    var nextCursor: String?
    var total: Int
    var unreadCount: Int?
    var version: String?
}

private struct CollectorShared: Decodable, Sendable {
    var id: Int
    var ref: String?
}

@MainActor
final class CollectorModel: ObservableObject {
    @Published var tab: CollectorTab = .todo
    @Published private(set) var itemsByTab: [CollectorTab: [CollectorRecord]] = [:]
    @Published private(set) var totals: [CollectorTab: Int] = [:]
    @Published private(set) var unreadCount = 0
    @Published private(set) var states: [CollectorTab: BoardModel.LoadState] = [:]
    @Published private(set) var isLoadingMore = false
    @Published private(set) var changing: Set<Int> = []
    @Published var isSelecting = false
    @Published private(set) var selection: Set<Int> = []
    /// The records whose context the collector's session is completing and which this phone waits for: their button shows it, and cannot be pressed again.
    @Published private(set) var completing: Set<Int> = []
    /// Why a completion failed, in the plugin's own words ("" when it gave none): the record in full says it, or the page when that record is not open.
    @Published private(set) var completionProblems: [Int: String] = [:]
    /// The result of the last action, for the toast the page shows.
    var report: ((DuduToastMessage) -> Void)?

    private var cursors: [CollectorTab: String] = [:]
    private let json = DuduJSON()
    private var refreshing: Set<CollectorTab> = []
    private var pendingRefresh: Set<CollectorTab> = []
    private(set) var lastCountRefresh = Date.distantPast
    private var followers: [Int: Task<Void, Never>] = [:]
    private var resetID = UUID()
    private var readRevision = 0
    private var reading: Set<Int> = []

    var items: [CollectorRecord] { itemsByTab[tab] ?? [] }
    var state: BoardModel.LoadState { states[tab] ?? .loading }
    var waiting: Int { totals[.todo] ?? 0 }
    var hasMore: Bool { cursors[tab] != nil }
    var chosen: [CollectorRecord] { items.filter { selection.contains($0.id) } }
    var allSelected: Bool { !items.isEmpty && selection.count == items.count }

    /// Forget what was read: another computer has other records.
    func reset() {
        resetID = UUID()
        readRevision += 1
        reading = []
        refreshing = []
        pendingRefresh = []
        lastCountRefresh = .distantPast
        isLoadingMore = false
        itemsByTab = [:]
        totals = [:]
        unreadCount = 0
        states = [:]
        cursors = [:]
        changing = []
        tab = .todo
        stopSelecting()
        // The completions that were being waited for ran on the other computer.
        followers.values.forEach { $0.cancel() }
        followers = [:]
        completing = []
        completionProblems = [:]
    }

    func select(_ next: CollectorTab) {
        guard next != tab else { return }
        tab = next
        stopSelecting()
    }

    func startSelecting(with id: Int? = nil) {
        isSelecting = true
        if let id { selection = [id] }
    }

    func stopSelecting() {
        isSelecting = false
        selection = []
    }

    func toggle(_ id: Int) {
        if selection.contains(id) { selection.remove(id) } else { selection.insert(id) }
    }

    func selectAll() { selection = Set(items.map(\.id)) }

    func restorePages(using store: DuduStore) {
        for target in CollectorTab.allCases where itemsByTab[target] == nil {
            if let cached = store.inboxPages[target.rawValue] { apply(cached, to: target) }
        }
    }

    /// Apply an event to the first page, or read a versioned update after a missed event.
    func refresh(_ wanted: CollectorTab? = nil, using store: DuduStore, update: JSONValue? = nil) async {
        let target = wanted ?? tab
        guard !refreshing.contains(target) else {
            if update != nil { pendingRefresh.insert(target) }
            return
        }
        restorePages(using: store)
        guard store.status == .connected else {
            if itemsByTab[target] == nil { states[target] = .loading }
            return
        }
        let reset = resetID
        let revision = readRevision
        refreshing.insert(target)
        if target == .todo { lastCountRefresh = Date() }
        defer {
            if reset == resetID {
                refreshing.remove(target)
                if pendingRefresh.remove(target) != nil {
                    Task { if reset == resetID { await refresh(target, using: store) } }
                }
            }
        }
        if itemsByTab[target] == nil { states[target] = .loading }
        let computer = store.activeComputer?.id
        let connection = store.connectionRevision
        do {
            let cached = store.inboxPages[target.rawValue]
            let page = try await ReadRecovery.read(while: {
                reset == resetID && computer == store.activeComputer?.id && connection == store.connectionRevision
            }) {
                var parameters: [String: JSONValue] = ["tab": .string(target.rawValue)]
                let known = cached?.version
                if let known { parameters["known"] = .string(known) }
                var value: JSONValue
                if let update, let known, update["version"]?.stringValue != nil,
                   update["version"]?.stringValue == known || update["delta"]?["base"]?.stringValue == known {
                    if update["version"]?.stringValue == known { return nil as CollectorPage? }
                    value = update
                } else {
                    value = try await store.request("inbox.list", parameters)
                }
                if value["unchanged"]?.boolValue == true, value["version"]?.stringValue == known, known != nil { return nil }
                if let page = try await decodePage(value, replacing: cached) { return page }
                parameters["known"] = nil
                value = try await store.request("inbox.list", parameters)
                guard let page = try await decodePage(value, replacing: nil) else { throw DuduFailure.protocolError }
                return page
            }
            guard !Task.isCancelled, reset == resetID, revision == readRevision,
                  computer == store.activeComputer?.id, connection == store.connectionRevision else { return }
            guard let page else { states[target] = .loaded; return }
            let tail: [CollectorRecord]
            if let cached, cached.nextCursor == page.nextCursor {
                let firstPage = Set(cached.items.map(\.id))
                tail = (itemsByTab[target] ?? []).filter { !firstPage.contains($0.id) }
            } else {
                tail = []
            }
            apply(page, to: target, tail: tail)
            store.cacheInboxPage(page, tab: target)
        } catch {
            guard !Task.isCancelled, computer == store.activeComputer?.id, connection == store.connectionRevision else { return }
            DuduLog.networkFailure("inbox.load.fail", error: error)
            if itemsByTab[target] == nil { states[target] = .failed }
        }
    }

    private func decodePage(_ value: JSONValue, replacing cached: CollectorPage?) async throws -> CollectorPage? {
        if value["unchanged"]?.boolValue == true { return nil }
        let answer = try await json.decode(CollectorAnswer.self, from: value)
        guard answer.outcome == "success" else { throw DuduFailure.protocolError }
        let items: [CollectorRecord]
        if let delta = answer.delta {
            guard let cached, let version = cached.version, delta.base == version,
                  value["version"]?.stringValue != nil, let merged = delta.applied(to: cached.items) else { return nil }
            items = merged
        } else {
            guard let full = answer.items else { return nil }
            items = full
        }
        return CollectorPage(items: items, nextCursor: answer.nextCursor, total: answer.total ?? items.count,
                             unreadCount: answer.unreadCount, version: value["version"]?.stringValue)
    }

    private func apply(_ page: CollectorPage, to target: CollectorTab, tail: [CollectorRecord] = []) {
        let ids = Set(page.items.map(\.id))
        let fresh = page.items + tail.filter { !ids.contains($0.id) }
        if itemsByTab[target] != fresh { itemsByTab[target] = fresh }
        totals[target] = page.total
        if let count = page.unreadCount { unreadCount = max(0, count) }
        if tail.isEmpty { cursors[target] = page.nextCursor }
        states[target] = .loaded
        if target == tab { selection.formIntersection(Set(fresh.map(\.id))) }
    }

    /// The pending count, for the sidebar: read once the app is connected and again whenever a record changes.
    func refreshCount(using store: DuduStore) async {
        guard store.supportsBoardSync else { await refresh(.todo, using: store); return }
        guard store.status == .connected, !refreshing.contains(.todo) else { return }
        let asked = Date()
        lastCountRefresh = asked
        let connection = store.connectionRevision
        let reset = resetID
        let revision = readRevision
        do {
            let value = try await store.request("inbox.list", ["tab": .string("todo"), "summary": .bool(true)])
            let answer = try await json.decode(CollectorAnswer.self, from: value)
            guard !Task.isCancelled, connection == store.connectionRevision, reset == resetID, revision == readRevision,
                  lastCountRefresh == asked, answer.outcome == "success", let total = answer.total, let count = answer.unreadCount else { return }
            totals[.todo] = max(0, total)
            unreadCount = max(0, count)
        } catch {
            DuduLog.networkFailure("inbox.count.fail", error: error)
        }
    }

    func loadMore(using store: DuduStore) async {
        let wanted = tab
        guard let cursor = cursors[wanted], !isLoadingMore, store.status == .connected else { return }
        let reset = resetID
        let computer = store.activeComputer?.id
        let connection = store.connectionRevision
        let revision = readRevision
        isLoadingMore = true
        defer { if reset == resetID { isLoadingMore = false } }
        do {
            let value = try await store.request("inbox.list", ["tab": .string(wanted.rawValue), "cursor": .string(cursor)])
            let answer = try await json.decode(CollectorAnswer.self, from: value)
            guard !Task.isCancelled, reset == resetID, revision == readRevision,
                  computer == store.activeComputer?.id, connection == store.connectionRevision,
                  cursors[wanted] == cursor, answer.outcome == "success" else { return }
            let known = Set((itemsByTab[wanted] ?? []).map(\.id))
            itemsByTab[wanted, default: []] += (answer.items ?? []).filter { !known.contains($0.id) }
            cursors[wanted] = answer.nextCursor
        } catch {
            DuduLog.networkFailure("inbox.more.fail", error: error)
        }
    }

    /// One record in full: its words, what was around it, and what an issue made of it starts with.
    func detail(of record: CollectorRecord, using store: DuduStore) async -> (record: CollectorRecord, draft: CollectorDraft)? {
        await detail(id: record.id, using: store)
    }

    private func detail(id: Int, using store: DuduStore) async -> (record: CollectorRecord, draft: CollectorDraft)? {
        let reset = resetID
        let computer = store.activeComputer?.id
        let connection = store.connectionRevision
        do {
            let value = try await store.request("inbox.get", ["id": .number(Double(id))])
            let answer = try await json.decode(CollectorAnswer.self, from: value)
            guard !Task.isCancelled, reset == resetID, computer == store.activeComputer?.id,
                  connection == store.connectionRevision, answer.outcome == "success",
                  let full = answer.record, let draft = answer.draft else { return nil }
            return (full, draft)
        } catch {
            DuduLog.networkFailure("inbox.get.fail", error: error)
            return nil
        }
    }

    /// Only the visible record detail calls this. Fetching text to forward, create
    /// an issue or follow context completion is not an owner read.
    func acknowledgeVisible(_ record: CollectorRecord, using store: DuduStore) async {
        guard record.unread == true, let revision = record.revision,
              !reading.contains(record.id), store.status == .connected, !Task.isCancelled else { return }
        let reset = resetID
        let computer = store.activeComputer?.id
        let connection = store.connectionRevision
        reading.insert(record.id)
        readRevision += 1
        defer { if reset == resetID { reading.remove(record.id) } }
        do {
            let value = try await store.request("inbox.read", [
                "id": .number(Double(record.id)), "revision": .number(Double(revision)),
            ])
            let answer = try await json.decode(CollectorAnswer.self, from: value)
            guard !Task.isCancelled, reset == resetID, computer == store.activeComputer?.id,
                  connection == store.connectionRevision else { return }
            guard ["success", "no_op"].contains(answer.outcome), let saved = answer.record else {
                throw DuduFailure.protocolError
            }
            readRevision += 1 // An earlier list response cannot restore this badge.
            if let count = answer.unreadCount { unreadCount = max(0, count) }
            for tab in CollectorTab.allCases {
                if var page = store.inboxPages[tab.rawValue] {
                    page.items = page.items.map { row in
                        guard row.id == saved.id, row.revision == saved.revision else { return row }
                        var read = row
                        read.unread = saved.unread
                        return read
                    }
                    page.unreadCount = answer.unreadCount ?? page.unreadCount
                    store.cacheInboxPage(page, tab: tab)
                }
                guard var rows = itemsByTab[tab] else { continue }
                for index in rows.indices where rows[index].id == record.id && rows[index].revision == saved.revision {
                    rows[index].unread = saved.unread
                }
                if rows != itemsByTab[tab] { itemsByTab[tab] = rows }
            }
        } catch {
            if !Task.isCancelled, reset == resetID { DuduLog.networkFailure("inbox.read.fail", error: error) }
        }
    }

    /// Fill in the context of a record (`inbox.complete`): its collector's own session goes back to the source and reads the conversation around it. The busy mark is in at once, before the
    /// request goes. The work runs on the computer in the background and takes from ten seconds to a few minutes, so the record is read again every three seconds until the computer says it
    /// is over (and for four minutes at most), as the desktop's page does (`ui/collector/completion.js`). What it came to is the record in full's to read: more lines in `text` or `context`,
    /// and a failure in `completionProblems`.
    func complete(_ record: CollectorRecord, using store: DuduStore) {
        follow(record.id, asking: true, using: store)
    }

    /// A record the computer says is being completed already (a record in full that was opened in the middle of it): wait for its end in the same way, without asking again.
    func follow(_ record: CollectorRecord, using store: DuduStore) {
        follow(record.id, asking: false, using: store)
    }

    /// A failure that has been said (in the record in full, or by the page): it is not said again.
    func clearProblem(_ id: Int) {
        if completionProblems[id] != nil { completionProblems[id] = nil }
    }

    private func follow(_ id: Int, asking: Bool, using store: DuduStore) {
        guard !completing.contains(id) else { return }
        completing.insert(id)
        completionProblems[id] = nil
        let computer = store.activeComputer?.id
        followers[id] = Task { [weak self] in
            guard let self else { return }
            let problem = await self.waitForEnd(of: id, asking: asking, computer: computer, using: store)
            guard !Task.isCancelled else { return }
            self.followers[id] = nil
            // The failure is in before the mark goes, so that whoever shows the record sees both in the same update.
            if let problem { self.completionProblems[id] = problem }
            self.completing.remove(id)
        }
    }

    /// Ask (unless the computer is at it already) and wait for the end. Nil when it went well or when the waiting was cancelled; otherwise why it failed: what the plugin said, or "" when it
    /// said nothing (as the desktop does, a wait that is still not over after four minutes is a failure without a reason).
    private func waitForEnd(of id: Int, asking: Bool, computer: String?, using store: DuduStore) async -> String? {
        if asking {
            var started = false
            var message = ""
            do {
                let value = try await store.request("inbox.complete", ["id": .number(Double(id))])
                let answer = try await json.decode(CollectorAnswer.self, from: value)
                started = answer.outcome == "success" && answer.started == true
                message = answer.message ?? ""
            } catch {
                guard !Task.isCancelled else { return nil }
                DuduLog.networkFailure("inbox.complete.fail", error: error)
            }
            if !started {
                // Not started (the plugin says it is busy, or its answer did not come): one for this record may be running all the same, started on the desktop say. The record tells.
                let running = await detail(id: id, using: store)?.record.completing == true
                guard !Task.isCancelled else { return nil }
                guard running else { return message }
            }
        }
        let since = ContinuousClock.now
        while true {
            do { try await Task.sleep(for: .seconds(3)) } catch { return nil }
            guard computer == store.activeComputer?.id else { return nil }
            // A reading that says it is over is believed even when it comes late.
            if store.status == .connected, let full = await detail(id: id, using: store) {
                if Task.isCancelled { return nil }
                if full.record.completing != true {
                    guard let error = full.record.completeError, !error.isEmpty else { return nil }
                    return error
                }
            }
            if Task.isCancelled { return nil }
            if ContinuousClock.now - since >= .seconds(240) { return "" }
        }
    }

    /// A mark on one or several records. No undo (owner, 2026-11-12): a restore is the way back for a handled row, and a delete is for a row that is wrong.
    @discardableResult
    func mark(_ action: CollectorMark, _ records: [CollectorRecord], using store: DuduStore) async -> Bool {
        let ids = records.map(\.id)
        guard !ids.isEmpty, changing.isDisjoint(with: ids) else { return false }
        let computer = store.activeComputer?.id
        changing.formUnion(ids)
        defer { if computer == store.activeComputer?.id { changing.subtract(ids) } }
        let from = tab
        guard await send(action, ids: ids, using: store) else {
            report?(DuduToastMessage(text: L10n.text("更改没能保存"), kind: .error))
            return false
        }
        guard computer == store.activeComputer?.id else { return false }
        // They leave the list at once; the plugin's answer, a moment later, is what stays.
        itemsByTab[from] = (itemsByTab[from] ?? []).filter { !ids.contains($0.id) }
        stopSelecting()
        if let message = action.toast {
            report?(DuduToastMessage(text: message, kind: .success))
        }
        await refresh(from, using: store)
        await refreshCount(using: store)
        return true
    }

    private func send(_ action: CollectorMark, ids: [Int], using store: DuduStore) async -> Bool {
        do {
            let value = try await store.request("inbox.mark", [
                "action": .string(action.rawValue), "ids": .array(ids.map { .number(Double($0)) }),
            ])
            let answer = try await json.decode(CollectorAnswer.self, from: value)
            return answer.outcome == "success" || answer.outcome == "no_op"
        } catch {
            DuduLog.networkFailure("inbox.mark.fail", error: error)
            return false
        }
    }

    /// Records forwarded to the conversation of an issue: a message to its agent (owner, 2026-11-18: 转发, to conversations only; the note in an issue's activity is no longer offered on the phone).
    @discardableResult
    func share(_ records: [CollectorRecord], to issue: BoardIssue, note: String, using store: DuduStore) async -> Bool {
        let ids = records.map(\.id)
        guard !ids.isEmpty, changing.isDisjoint(with: ids) else { return false }
        let computer = store.activeComputer?.id
        changing.formUnion(ids)
        defer { if computer == store.activeComputer?.id { changing.subtract(ids) } }
        let method = note.isEmpty ? "inbox.share" : "inbox.forward"
        var params: [String: JSONValue] = ["ids": .array(ids.map { .number(Double($0)) }), "issue": .number(Double(issue.id))]
        if note.isEmpty { params["to"] = .string("session") } else { params["note"] = .string(note) }
        do {
            let value = try await store.request(method, params)
            let answer = try await json.decode(CollectorAnswer.self, from: value)
            guard computer == store.activeComputer?.id else { return false }
            guard answer.outcome == "success" || answer.outcome == "no_op" else {
                report?(DuduToastMessage(text: L10n.text("更改没能保存"), kind: .error))
                return false
            }
            stopSelecting()
            report?(DuduToastMessage(text: L10n.text("已转发到 {0}", "\(issue.reference)"), kind: .success))
            await refresh(tab, using: store)
            await refreshCount(using: store)
            return true
        } catch {
            DuduLog.networkFailure("inbox.share.fail", error: error)
            report?(DuduToastMessage(text: L10n.text("更改没能保存"), kind: .error))
            return false
        }
    }
}
