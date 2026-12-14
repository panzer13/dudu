import Combine
import Foundation

private struct CatalogResult: Decodable, Sendable {
    var models: [Choice]
    var providers: [SessionProvider]?
    var permissions: [Choice]
    /// Agent presets ("modes"); desktops that predate them send none.
    var presets: [Choice]?
}

private struct AssistantSkillsResult: Decodable, Sendable { var skills: [AssistantSkill] }
private struct AssistantRecipientsResult: Decodable, Sendable { var outcome: String; var items: [AssistantRecipient] }

@MainActor
final class DuduStore: ObservableObject {
    @Published var computers: [Computer] = []
    @Published var activeComputer: Computer? {
        didSet {
            if oldValue?.id != activeComputer?.id {
                resetForegroundFailureNotice()
                loadedConversationTarget = nil
                submissionComputerChanged()
                // What one computer's connection said (`isTextOnly`) is not another's, and a computer that is forgotten leaves nothing behind.
                isTextOnly = false
                relayImages = false
                configStatuses = nil
                configCache.invalidate()
            }
        }
    }
    @Published var sessions: [SessionSummary] = [] { didSet { sessionEdits &+= 1 } }
    /// The version the computer gave the list of sessions this phone holds (`sessions.version`), and the count of changes of `sessions` it was read at: a list the phone changed itself since (a rename, a
    /// pin) is read whole. The list is about 225 KB on a computer with a thousand sessions, and the sidebar asks for it every 5 seconds while it is open.
    private var sessionEdits = 0
    private var sessionsVersion: String?
    private var sessionsVersionEdits = -1
    /// The version the computer gave the archived conversations when they were last read (`sessions.archived`): nil when they were never read, or changed here since.
    private var archivedSessionsVersion: String?
    private var archivedLoadTask: Task<Void, Never>?
    private var archivedLoadID: UUID?
    @Published private(set) var inboxPages: [String: CollectorPage] = [:]
    @Published private(set) var archiveRevision = 0
    /// Who set the open session last (`select`: a row of a list, `detail`: what the computer answered, `cache`: what the app kept). The chat draws a turn as running or done by the status the session carries, so
    /// every change of it is written down with its source (owner, 2026-11-24: the phone said 已完成 while the desktop still ran the turn).
    private var sessionSource = "other"
    @Published var selectedSession: SessionSummary? {
        didSet {
            if oldValue?.id != selectedSession?.id {
                loadedConversationTarget = nil
                refreshSubmissionPresentation()
            }
            if oldValue?.id != selectedSession?.id || oldValue?.status != selectedSession?.status {
                let status = (selectedSession?.status ?? "none").filter { $0.isLetter || $0.isNumber }
                DuduLog.record("session.status", state: "\(sessionSource).\(status.prefix(16))")
            }
        }
    }
    @Published var messages: [ChatMessage] = []
    /// Structured chat from a transcript-capable desktop plugin; nil means render `messages`.
    @Published var transcript: Transcript?
    @Published var goal: SessionGoal?
    /// 待交接: another agent is chosen for the open conversation and no message has carried it yet (`SessionDetail.handoffPending`).
    @Published var handoffPending: TranscriptHandoff?
    /// The conversation's task list (DSH's "任务" panel); empty when it has none.
    @Published var todos: [TodoItem] = []
    @Published private(set) var queuedMessages: [QueuedMessage] = []
    @Published private(set) var acceptedSubmissions: [AcceptedSubmission] = []
    private var submissionsByTarget: [DraftTarget: [AcceptedSubmission]] = [:]
    private var canceledRequestIds: Set<String> = []
    private var sendingSubmissionIDs: Set<String> = []
    private var sendingDraftTargets: [UUID: DraftTarget] = [:]
    private var observedSendingSubmissionIDs: Set<String> = []
    /// Navigation and watch generations do not cancel delivery to another session on this computer.
    private var submissionComputerRevision = 0
    private var sendConnectionWaiters: [UUID: CheckedContinuation<Void, Error>] = [:]
    /// How long a confirmed send waits for the normal snapshot-driven retirement before `scheduleDeliveryFallback` does it anyway.
    /// Not private: a test shortens it to run the fallback in milliseconds instead of two minutes.
    var deliveryFallbackSeconds: Double = 120
    /// The first gap before a message the computer refused is sent again; it doubles up to 30 times this (tests shorten it).
    var refusedResendSeconds: Double = 1
    /// Empty local arrays do not establish that the computer's conversation is empty.
    @Published private var loadedConversationTarget: DraftTarget?
    @Published private var requiredPreview: BoardMessagePosition?
    var isAwaitingPreview: Bool {
        guard let requiredPreview, requiredPreview.sessionID == selectedSession?.id else { return false }
        return !requiredPreview.isCovered(by: transcript)
    }
    private var selectedDraftTarget: DraftTarget? {
        guard let computer = activeComputer?.id, let session = selectedSession?.id else { return nil }
        return DraftTarget(computerID: computer, sessionID: session)
    }
    var displayedQueuedMessages: [QueuedMessage] {
        guard !acceptedSubmissions.isEmpty else { return queuedMessages }
        return queuedMessages + acceptedSubmissions.filter { $0.placement == .queued }.map(\.queuedMessage)
    }
    var displayedTranscriptRows: [TranscriptRow] {
        guard !acceptedSubmissions.isEmpty else { return transcriptRows }
        return transcriptRows + acceptedSubmissions.filter { $0.placement == .transcript }.map(\.row)
    }
    @Published private(set) var updatingQueueItemID: String?
    private var queueRevision = 0
    @Published private(set) var questions: [ConversationQuestions] = []
    @Published private(set) var historyLoadTarget: DraftTarget?
    private var historyLoadID: UUID?
    private var answeredQuestionIDs: Set<String> = []
    @Published var planMode = false
    /// `transcript` folded into display rows; rebuilt only when its inputs change.
    @Published private(set) var transcriptRows: [TranscriptRow] = []
    @Published private(set) var conversationMarkdown = ConversationMarkdown.empty
    private(set) var transcriptTimeSeparators: [String: Double] = [:]
    /// Bumps whenever the visible conversation changes so views can follow the latest content.
    @Published private(set) var contentRevision = 0
    private let conversationProjector = ConversationProjector()
    private var transcriptRevision = 0
    private var detailApplicationRevision = 0
    private var lastConversationMetricsAt = -Double.greatestFiniteMagnitude
    @Published var workspaces: [WorkspaceSummary] = []
    @Published var plugins: [LibraryEntry] = []
    @Published var schedules: [LibraryEntry] = []
    @Published var models: [Choice] = []
    @Published private(set) var providers: [SessionProvider] = []
    @Published var permissions: [Choice] = []
    /// Agent presets DSH calls modes (标准模式, 创造模式, …).
    @Published var presets: [Choice] = []
    @Published var selectedModelId: String?
    @Published var selectedEffort: String?
    @Published private(set) var codexSpeed: CodexSpeed?
    @Published var selectedPermissionId: String?
    @Published var selectedPresetId: String?
    @Published private(set) var pendingSessionConfiguration: SessionConfiguration?
    /// DSH's new-task home: no conversation is open until a workspace is chosen.
    @Published private(set) var isChoosingWorkspace = false
    /// What DSH shows in its sidebar, conversation tabs and settings (see `Navigation.swift`).
    @Published private(set) var navigation = NavigationCatalog.empty
    /// The list in `navigation` as the computer sent it. It is kept with the conversation cache, so that the sidebar has DSH's entries as soon as the App starts, whether or not there is a network yet.
    private var navigationAnswer: JSONValue?
    @Published private(set) var navigationAvailability = NavigationAvailability.unknown
    @Published var context: [LibraryEntry] = []
    @Published var trace: [LibraryEntry] = []
    @Published var team: [LibraryEntry] = []
    @Published var approvals: [Approval] = []
    @Published var isRespondingApprovals: Set<String> = []
    @Published var status: ConnectionStatus = .disconnected {
        didSet {
            if status == .connected { resetForegroundFailureNotice() }
            resumeSendConnectionWaiters()
        }
    }
    /// The legacy Relay flag restricts videos, files, DSH pages and, unless negotiated, pictures.
    @Published private(set) var isTextOnly = false
    @Published private(set) var relayImages = false
    var allowsImages: Bool { !isTextOnly || relayImages }
    @Published var isLoading = false
    @Published private(set) var isLoadingSessions = false
    @Published private(set) var sessionsError: String?
    @Published private(set) var isLoadingCatalog = false
    @Published private(set) var catalogError: String?
    @Published private(set) var isLoadingSession = false
    @Published private(set) var isOpeningAssistant = false
    private var assistantRelayRetry: (signature: JSONValue, entryID: Int)?
    @Published private(set) var loadingLibrarySections: Set<String> = []
    @Published private(set) var libraryErrors: [String: String] = [:]
    @Published var isRestoring = true
    // Background suspension and reconnect attempts keep the current screen until failure is confirmed.
    @Published private(set) var showsConnectionGuide = false
    /// The computer of a first connection that failed, as the pairing link named it: nothing is saved then, and the page of the failure needs a row for it and a link to try again.
    /// In memory only (the link carries the pairing token): gone with the app, and when a computer is saved.
    @Published private(set) var failedPairing: PairingAttempt?
    @Published var isSending = false
    @Published private(set) var isChoosingProvider = false
    @Published private(set) var isStoppingSession = false
    @Published private(set) var isChangingPlanMode = false
    @Published var error: String?
    @Published var notice: String?
    @Published private(set) var connectionFailure: DuduFailure? {
        didSet {
            if let failure = connectionFailure {
                if !failure.shouldRetryConnection {
                    resetForegroundFailureNotice()
                } else if isForeground, !hasForegroundConnectionFailure, foregroundFailureNoticeTask == nil {
                    scheduleForegroundFailureNotice()
                }
            }
            resumeSendConnectionWaiters()
        }
    }
    /// Retain a confirmed failure across retries, but never infer one from lifecycle suspension.
    @Published private var hasForegroundConnectionFailure = false
    private(set) var foregroundFailureNoticeTask: Task<Void, Never>?
    /// A Mac that was asleep answers again, on its own reconnect retries, within a handful of seconds (measured
    /// 2026-11-27: two real wake-from-sleep gaps cleared in 7.8 s and 9.0 s). Only a failure that outlives this grace
    /// period, counted from when the streak first began (a retry that fails again while already waiting does not
    /// restart the clock, or a long real outage would never surface), becomes the "电脑未连接" banner, so an
    /// ordinary wake-up does not flash it. Not private: a test shortens it to run in milliseconds instead of 8 s.
    var foregroundFailureNoticeSeconds: Double = 8
    var foregroundFailureNoticeDelay: @MainActor (Double) async -> Void = { seconds in
        try? await Task.sleep(for: .seconds(seconds))
    }
    private func resetForegroundFailureNotice() {
        foregroundFailureNoticeTask?.cancel()
        foregroundFailureNoticeTask = nil
        if hasForegroundConnectionFailure { hasForegroundConnectionFailure = false }
    }

    private func scheduleForegroundFailureNotice() {
        foregroundFailureNoticeTask = Task { [weak self] in
            guard let delay = self?.foregroundFailureNoticeDelay,
                  let seconds = self?.foregroundFailureNoticeSeconds else { return }
            await delay(seconds)
            guard !Task.isCancelled, let self else { return }
            self.hasForegroundConnectionFailure = true
            self.foregroundFailureNoticeTask = nil
        }
    }
    var isComputerUnavailable: Bool {
        isForeground && activeComputer != nil && status != .connected
            && hasForegroundConnectionFailure && connectionFailure?.shouldRetryConnection != false
    }
    var messageDrafts: [DraftTarget: String] = [:] {
        didSet { scheduleConversationSave() }
    }
    /// The messages on their way to the computer in use (`PendingMessage`), kept in `outboxStorage`, and the deliveries working through them.
    private let outboxStorage: any DuduOutboxStorage
    private var outbox: [PendingMessage] = []
    private var outboxComputerID: String?
    private var outboxSave: Task<Void, Never>?
    private var deliveryTasks: [String: Task<Void, Never>] = [:]
    var connectionRevision: Int { generation }
    private var hasActiveWatch: Bool {
        status == .connected && currentWatchID != nil && !isLoadingSession
    }
    var canReadConversation: Bool {
        hasActiveWatch && !isAwaitingPreview
    }
    // The board's last text can itself be on an older page after a long run of tools.
    var earlierHistoryBoundary: Double? {
        guard hasActiveWatch, transcript?.hasMore == true, let before = transcript?.beforeSeq, before > 0 else { return nil }
        return before
    }

    private let repository: any DuduComputerStorage
    private let client: any DuduTransport
    private let conversationStorage: any DuduConversationStorage
    private let networkMonitor: (any ConnectionNetworkMonitoring)?
    private let beforeRemovingComputer: ((Computer, DuduStore) async -> Void)?
    private var networkChangeTask: Task<Void, Never>?
    private let conversationImages = ConversationImageCache()
    private var conversationComputerID: String?
    private var recentConversationDetails: [SessionDetail] = []
    private var conversationSaveTask: Task<Void, Never>?
    private var conversationWriteTask: Task<Void, Never>?
    private var isApplyingConversationCache = false
    private var unavailableSessionID: String?
    /// Opens the conversation on screen again after an open of it failed: quietly, at growing gaps, while it stays on screen (`scheduleWatchRetry`).
    private var watchRetryTask: Task<Void, Never>?
    private let json = DuduJSON()
    private var generation = 0
    private var sessionSelectionGeneration = 0 {
        didSet {
            isChoosingProvider = false
            pendingSessionConfiguration = nil
            canceledRequestIds = []
        }
    }
    private var loadingTokens: Set<UUID> = []
    private var operationHeld = false
    private var operationWaiters: [CheckedContinuation<Void, Never>] = []
    private var isForeground = false {
        didSet {
            if !isForeground { resetForegroundFailureNotice() }
            resumeSendConnectionWaiters()
        }
    }
    private var reconnectAttempt = 0
    private var reconnectTask: Task<Void, Never>?
    private var snapshotVersion = 0
    @Published private(set) var sessionReadPosition: SessionReadPosition?
    let visibleSessionReads = PassthroughSubject<VisibleSessionRead, Never>()
    let watchedSessionActivity = PassthroughSubject<WatchedSessionActivity, Never>()
    /// The computer says what the board shows has changed (a turn ended, something was read, an issue changed): read it again now. Once one has come, the computer is
    /// known to say so, and the board's own timer only has to be a safety net (`DuduRootView`).
    let boardChanges = PassthroughSubject<JSONValue?, Never>()
    let inboxChanges = PassthroughSubject<JSONValue, Never>()
    private var boardPushGeneration = -1
    @Published private(set) var supportsListUpdates = false
    private(set) var supportsBoardSync = false
    private(set) var supportsNativeConfig = false
    @Published private(set) var configStatuses: [IssueWorkflowStatus]?
    private let configCache = NativeConfigCache()
    private var supportsConversationSync = false
    private var conversationIsOpen = true
    var boardPushSeen: Bool { supportsBoardSync || supportsListUpdates || boardPushGeneration == generation }
    private var readPositionSessionID: String?
    private var lastAcknowledgedRead: (target: DraftTarget, position: SessionReadPosition)?
    private var readVisitID = UUID()
    private var pendingReads: [UUID: SessionReadPosition] = [:]
    private var answeredApprovalIDs: Set<String> = []
    private var lifecycleGeneration = 0
    private var currentWatchID: String?
    private var planCommandID: UUID?
    private var libraryLoadIDs: [String: UUID] = [:]
    private var sessionsLoadID: UUID?
    private var sessionsLoadTask: Task<Void, Never>?
    private var catalogLoadID: UUID?
    private var catalogLoadTask: Task<Void, Never>?
    /// The version of the catalog this phone holds (`catalog.version`): asked back, so that an unchanged catalog is not sent again (2026-12-11).
    private var catalogVersion: String?

    convenience init() {
        self.init(
            repository: ComputerRepository.shared, client: DuduHTTPClient(),
            conversationStorage: FileConversationStorage(), outboxStorage: FileOutboxStorage(), networkMonitor: ConnectionNetworkMonitor(),
            beforeRemovingComputer: { computer, store in await AppNotifications.shared.unregister(computer, using: store) }
        )
    }

    init(
        repository: any DuduComputerStorage,
        client: any DuduTransport,
        conversationStorage: any DuduConversationStorage = MemoryConversationStorage(),
        outboxStorage: any DuduOutboxStorage = MemoryOutboxStorage(),
        networkMonitor: (any ConnectionNetworkMonitoring)? = nil,
        beforeRemovingComputer: ((Computer, DuduStore) async -> Void)? = nil
    ) {
        self.repository = repository
        self.client = client
        self.conversationStorage = conversationStorage
        self.outboxStorage = outboxStorage
        self.networkMonitor = networkMonitor
        self.beforeRemovingComputer = beforeRemovingComputer
        self.networkMonitor?.start { [weak self] in
            Task { @MainActor [weak self] in self?.networkPathChanged() }
        }
    }

#if DEBUG && targetEnvironment(simulator)
    /// For the simulator's review of the 「连接嘟嘟」 page of a computer that cannot be reached: a failure that is tried again never shows the page in the app (the board's red bar is what the person sees),
    /// so `-dudu-review-guide-unreachable` puts the state on it (`SimulatorReviewFixture`).
    func reviewShowUnreachableGuide() {
        status = .disconnected
        isRestoring = false
        connectionFailure = .routesUnavailable(onlyLAN: true)
        showsConnectionGuide = true
    }
#endif

    func resume() {
        isForeground = true
        let resumedLifecycle = lifecycleGeneration
        Task { [weak self] in
            guard let self, self.isForeground,
                  self.lifecycleGeneration == resumedLifecycle else { return }
            await self.start(activating: false, reportsFailure: false)
        }
    }

    func start(activating: Bool = true, reportsFailure: Bool = true) async {
        if activating { isForeground = true }
        let startupLifecycle = lifecycleGeneration
        guard isForeground else { return }
        reconnectTask?.cancel()
        reconnectTask = nil
        await acquireOperation()
        var releaseOnExit = true
        defer { if releaseOnExit { releaseOperation() } }
        guard isForeground, startupLifecycle == lifecycleGeneration else { return }
        let loadingToken = beginLoading()
        defer {
            endLoading(loadingToken)
            if startupLifecycle == lifecycleGeneration { isRestoring = false }
        }
        do {
            let library = try await repository.load()
            guard isForeground, startupLifecycle == lifecycleGeneration else { return }
            apply(library)
            guard status != .connected else {
                isRestoring = false
                configCache.invalidate()
                Task { await refreshStatuses() }
                return
            }
            guard let computer = activeComputer
                    ?? computers.max(by: { $0.lastUsedAt < $1.lastUsedAt }) else {
                status = .disconnected
                isRestoring = false
                showsConnectionGuide = true
                return
            }
            let currentGeneration = nextGeneration()
            status = .connecting
            connectionFailure = nil
            if reportsFailure { error = nil }
            DuduLog.record("computer.restore.begin", level: "info", state: "connecting")
            do {
                try await connectSaved(computer, generation: currentGeneration, lifecycle: "restore")
            } catch {
                guard currentGeneration == generation else { return }
                status = .disconnected
                if error is CancellationError {
                    DuduLog.record("computer.restore.cancelled", state: "disconnected")
                    scheduleReconnect(generation: currentGeneration)
                    return
                }
                connectionFailure = safeFailure(for: error)
                if !safeFailure(for: error).shouldRetryConnection {
                    self.error = safeMessage(for: error)
                }
                showsConnectionGuide = needsConnectionGuide
                DuduLog.record(
                    "computer.restore.fail",
                    level: "warn",
                    state: "disconnected",
                    code: safeFailure(for: error).logCode
                )
                scheduleReconnect(generation: currentGeneration, after: safeFailure(for: error))
            }
            if currentGeneration == generation, status == .connected {
                releaseOperation()
                releaseOnExit = false
                await loadInitialData(generation: currentGeneration)
            }
        } catch {
            guard isForeground, startupLifecycle == lifecycleGeneration else { return }
            status = .disconnected
            connectionFailure = safeFailure(for: error)
            self.error = safeMessage(for: error)
            isRestoring = false
            showsConnectionGuide = true
        }
    }

    func pair(link: String, name: String = "") async throws {
        let scanned = try ConnectionEndpoint.parse(link, name: name)
        let queuedLifecycle = lifecycleGeneration
        await acquireOperation()
        var releaseOnExit = true
        defer { if releaseOnExit { releaseOperation() } }
        guard isForeground, queuedLifecycle == lifecycleGeneration else {
            throw CancellationError()
        }

        let endpoint = scanned
        let previous = activeComputer
        let currentGeneration = nextGeneration()
        resetForegroundFailureNotice()
        status = .connecting
        connectionFailure = nil
        error = nil
        clearConversation()
        DuduLog.record("pair.begin", state: "connecting")
        let attempt = PairingAttempt(link: link, endpoint: endpoint)

        do {
            let ready = try await client.connect(
                endpoint: endpoint,
                expectedComputerId: endpoint.computerId,
                generation: currentGeneration,
                onEvent: { [weak self] event in
                    await self?.consume(event, generation: currentGeneration)
                },
                onDisconnect: { [weak self] in
                    await self?.handleDisconnect(generation: currentGeneration)
                }
            )
            guard currentGeneration == generation else { throw DuduFailure.switchedComputer }
            let resolved = await client.resolvedEndpoint() ?? endpoint
            let library = try await repository.pairAuthenticated(endpoint: resolved, readyId: ready.id)
            guard currentGeneration == generation else { throw DuduFailure.switchedComputer }
            apply(library)
            await restoreConversation(for: activeComputer, generation: currentGeneration)
            guard currentGeneration == generation else { throw DuduFailure.switchedComputer }
            isTextOnly = resolved.textOnly
            relayImages = resolved.relayImages
            let listUpdates = await client.supportsListUpdates()
            let boardSync = await client.supportsBoardSync()
            let nativeConfig = await client.supportsNativeConfig()
            let conversationSync = await client.supportsConversationSync()
            guard currentGeneration == generation else { throw DuduFailure.switchedComputer }
            supportsListUpdates = listUpdates
            supportsBoardSync = boardSync
            useNativeConfig(nativeConfig)
            supportsConversationSync = conversationSync
            status = .connected
            resumeOutbox()
            connectionFailure = nil
            error = nil
            showsConnectionGuide = false
            reconnectAttempt = 0
            DuduLog.record("pair.ready", counts: ["computerCount": computers.count], state: "connected")
            releaseOperation()
            releaseOnExit = false
            await loadInitialData(generation: currentGeneration)
        } catch {
            let failure = safeFailure(for: error)
            guard currentGeneration == generation else { throw DuduFailure.switchedComputer }
            await client.disconnect(throughGeneration: currentGeneration)
            status = .disconnected
            connectionFailure = failure
            self.error = safeMessage(for: failure)
            DuduLog.record("pair.fail", level: "warn", state: "disconnected", code: failure.logCode)
            if let previous {
                await restore(previous, generation: currentGeneration)
            } else {
                failedPairing = attempt
                showsConnectionGuide = true
            }
            releaseOperation()
            releaseOnExit = false
            if status == .connected {
                await loadInitialData(generation: currentGeneration)
            }
            throw failure
        }
    }

    func selectComputer(_ computer: Computer) async {
        let queuedLifecycle = lifecycleGeneration
        await acquireOperation()
        var releaseOnExit = true
        defer { if releaseOnExit { releaseOperation() } }
        guard isForeground, queuedLifecycle == lifecycleGeneration else { return }
        guard computer.id != activeComputer?.id else { return }

        let previous = activeComputer
        let currentGeneration = nextGeneration()
        resetForegroundFailureNotice()
        status = .connecting
        connectionFailure = nil
        error = nil
        clearConversation()
        DuduLog.record(
            "computer.switch.begin",
            counts: ["computerCount": computers.count],
            state: "connecting"
        )
        do {
            try await connectSaved(computer, generation: currentGeneration, lifecycle: "switch")
            DuduLog.record("computer.switch.ready", state: "connected")
            reconnectAttempt = 0
            releaseOperation()
            releaseOnExit = false
            await loadInitialData(generation: currentGeneration)
        } catch {
            guard currentGeneration == generation else { return }
            let failure = safeFailure(for: error)
            status = .disconnected
            connectionFailure = failure
            self.error = safeMessage(for: failure)
            DuduLog.record("computer.switch.fail", level: "warn", state: "disconnected", code: failure.logCode)
            if let previous {
                await restore(previous, generation: currentGeneration)
            } else {
                showsConnectionGuide = true
            }
            releaseOperation()
            releaseOnExit = false
            if status == .connected {
                await loadInitialData(generation: currentGeneration)
            }
        }
    }

    func removeComputer(_ computer: Computer) async {
        let removalLifecycle = lifecycleGeneration
        await acquireOperation()
        var releaseOnExit = true
        defer { if releaseOnExit { releaseOperation() } }
        guard isForeground, removalLifecycle == lifecycleGeneration else { return }
        await beforeRemovingComputer?(computer, self)
        guard isForeground, removalLifecycle == lifecycleGeneration else { return }
        let wasActive = computer.id == activeComputer?.id
        let currentGeneration = wasActive ? nextGeneration() : generation
        if wasActive {
            resetForegroundFailureNotice()
            status = .disconnected
            clearConversation()
            await client.disconnect(throughGeneration: currentGeneration)
        }
        do {
            let library = try await repository.remove(computer.id)
            guard isForeground, removalLifecycle == lifecycleGeneration,
                  !wasActive || currentGeneration == generation else { return }
            apply(library)
            await removeConversationCache(for: computer.id)
            do { try await FileBoardStorage.shared.remove(for: computer.id) }
            catch { DuduLog.networkFailure("board.cache.remove.fail", error: error) }
            do {
                let vault = KeychainVault()
                try await vault.remove(BoardWakeRecord.key(for: computer.id, app: true))
                try await vault.remove(BoardWakeRecord.key(for: computer.id))
            } catch { DuduLog.networkFailure("board.wake.remove.fail", error: error) }
            BoardFilterStore().remove(for: computer.id)
            BoardDisplayStore().remove(for: computer.id)
            do { try await configCache.remove(computer: computer.id) }
            catch { DuduLog.networkFailure("config.cache.remove.fail", error: error) }
            await conversationImages.remove(for: computer.id)
            do { try await VideoPreviewStorage.shared.remove(for: computer.id) }
            catch { DuduLog.networkFailure("conversation.video.remove.fail", error: error) }
            guard isForeground, removalLifecycle == lifecycleGeneration,
                  !wasActive || currentGeneration == generation else { return }
            error = nil
            if wasActive,
               isForeground,
               let next = computers.max(by: { $0.lastUsedAt < $1.lastUsedAt }) {
                status = .connecting
                do {
                    try await connectSaved(next, generation: currentGeneration, lifecycle: "restore")
                    reconnectAttempt = 0
                    // The selected endpoint is committed; the next desktop can proceed while lists load.
                    releaseOperation()
                    releaseOnExit = false
                    await loadInitialData(generation: currentGeneration)
                    return
                } catch {
                    guard currentGeneration == generation else { return }
                    status = .disconnected
                    connectionFailure = safeFailure(for: error)
                    self.error = safeMessage(for: error)
                    showsConnectionGuide = needsConnectionGuide
                }
            } else if wasActive {
                showsConnectionGuide = true
            }
        } catch {
            guard isForeground, removalLifecycle == lifecycleGeneration,
                  !wasActive || currentGeneration == generation else { return }
            self.error = safeMessage(for: error)
            if wasActive { showsConnectionGuide = true }
        }
    }

    /// Reuse the plugin's computer-scoped identity so cached history opens before any network
    /// request. Only an unknown assistant needs resolution; the ordinary watch refreshes history.
    func assistantSession(position: BoardMessagePosition? = nil) async -> SessionSummary? {
        guard !isOpeningAssistant else { return nil }
        if let computerID = conversationComputerID, computerID == activeComputer?.id {
            let isAssistant: (SessionSummary) -> Bool = {
                $0.isAssistant == true && $0.id != self.unavailableSessionID
            }
            if let cached = sessions.first(where: isAssistant)
                ?? selectedSession.flatMap({ isAssistant($0) ? $0 : nil })
                ?? recentConversationDetails.lazy.map(\.session).first(where: isAssistant) {
                DuduLog.record("assistant.open.cached")
                return cached
            }
        }
        if let position, let time = position.entries.compactMap(\.time).max() {
            return SessionSummary(id: position.sessionID, title: L10n.text("嘟嘟"),
                                  updatedAt: time, status: "idle", isAssistant: true)
        }
        guard status == .connected else { return nil }
        let currentGeneration = generation
        let currentSelection = sessionSelectionGeneration
        isOpeningAssistant = true
        defer {
            if currentGeneration == generation { isOpeningAssistant = false }
        }
        do {
            let value = try await request("assistant.open")
            var session = try await json.decode(SessionSummary.self, from: value)
            session.isAssistant = true
            guard currentGeneration == generation,
                  currentSelection == sessionSelectionGeneration,
                  !Task.isCancelled else { return nil }
            return session
        } catch {
            if currentGeneration == generation, currentSelection == sessionSelectionGeneration {
                self.error = featureMessage(for: error)
            }
            return nil
        }
    }

    var isAssistantConversation: Bool { selectedSession?.isAssistant == true }

    /// The lines of 嘟嘟's thread that the owner hid, by the sequence number of their event: the interface leaves them out (the plugin's answers add the ones hidden on another screen). Only for the assistant's own thread.
    @Published private(set) var hiddenSeqs = Set<Double>()
    private var shownHidden: Set<Double> { isAssistantConversation ? hiddenSeqs : [] }

    func assistantSkills() async throws -> [AssistantSkill] {
        guard let session = selectedSession, isAssistantConversation else { throw DuduFailure.switchedComputer }
        let target = sessionSelectionGeneration
        let value = try await request("assistant.skills", ["sessionId": .string(session.id)])
        let result = try await json.decode(AssistantSkillsResult.self, from: value)
        guard target == sessionSelectionGeneration else { throw DuduFailure.switchedComputer }
        return result.skills
    }

    func assistantRecipients(_ query: String) async throws -> [AssistantRecipient] {
        guard let session = selectedSession, isAssistantConversation else { throw DuduFailure.switchedComputer }
        let target = sessionSelectionGeneration
        let value = try await request("assistant.recipients", ["sessionId": .string(session.id), "q": .string(query)])
        let result = try await json.decode(AssistantRecipientsResult.self, from: value)
        guard target == sessionSelectionGeneration else { throw DuduFailure.switchedComputer }
        guard result.outcome == "success" else { throw DuduFailure.remote("UPSTREAM_UNAVAILABLE") }
        return result.items
    }

    /// The owner's 删除 on lines of 嘟嘟's thread (owner, 2026-11-10: "删除只是在会话界面删除这个消息，实际是没有删除"): the plugin keeps which lines are hidden, and nothing else is removed (the session's log
    /// and what 嘟嘟 was told stay). The lines leave the thread at once; one the plugin cannot hide comes back with a message in the app's ordinary words.
    @discardableResult
    func assistantHide(_ seqs: [Double]) async -> Bool {
        guard let session = selectedSession, isAssistantConversation, !seqs.isEmpty else { return false }
        let currentGeneration = generation
        let target = sessionSelectionGeneration
        let numbers = seqs.map { JSONValue.number($0) }
        hiddenSeqs.formUnion(seqs)
        await reprojectRows()
        do {
            let value = try await request("assistant.hide", ["sessionId": .string(session.id), "seqs": .array(numbers)])
            guard currentGeneration == generation, target == sessionSelectionGeneration else { return false }
            guard value["outcome"]?.stringValue == "success" else { throw DuduFailure.remote("UPSTREAM_UNAVAILABLE") }
            return true
        } catch {
            if currentGeneration == generation, target == sessionSelectionGeneration {
                hiddenSeqs.subtract(seqs)
                await reprojectRows()
                self.error = featureMessage(for: error)
            }
            return false
        }
    }

    /// The rows of the transcript that is open, built again (the set of hidden lines changed).
    private func reprojectRows() async {
        let selection = sessionSelectionGeneration
        while true {
            let revision = transcriptRevision
            let projection = await conversationProjector.project(
                current: nil, incoming: transcript, currentRows: transcriptRows,
                isRunning: selectedSession?.status == "running", hidden: shownHidden
            )
            guard selection == sessionSelectionGeneration else { return }
            if revision != transcriptRevision { continue }
            apply(projection)
            return
        }
    }

    func selectSession(
        _ session: SessionSummary, position: BoardMessagePosition? = nil,
        openTrace: BoardOpenTrace? = nil, onPrepared: () -> Void = {}
    ) async {
        guard let computerID = activeComputer?.id else {
            error = DuduFailure.disconnected.localizedDescription
            return
        }
        // Returning from Home is a new read visit even when the retained watch and content are identical.
        // A manual unread mark must not be hidden by the last visit's local acknowledgement cache.
        readVisitID = UUID()
        lastAcknowledgedRead = nil
        pendingReads = [:]
        if let position, position.sessionID == session.id { requiredPreview = position }
        else if selectedSession?.id != session.id { requiredPreview = nil }
        if var current = selectedSession, current.id == session.id,
           currentWatchID != nil || status != .connected {
            let needsHistory = isAwaitingPreview
            if session.isAssistant == true, current.isAssistant != true {
                current.isAssistant = true
                selectedSession = current
            }
            openTrace?.record("cache", state: "retained")
            await showBoardMessages(position, openTrace: openTrace)
            guard selectedSession?.id == session.id, activeComputer?.id == computerID else { return }
            onPrepared()
            if needsHistory, status == .connected, !isLoadingSession {
                await refreshSessionWatch(sessionID: session.id, generation: generation, selection: sessionSelectionGeneration, openTrace: openTrace)
            }
            return
        }
        let startedAt = ProcessInfo.processInfo.systemUptime
        let currentGeneration = generation
        let previousSession = selectedSession
        rememberCurrentConversation()
        sessionSelectionGeneration &+= 1
        let currentSelection = sessionSelectionGeneration
        let watchID = UUID().uuidString
        // Reserve this selection while local history prepares. A reconnect that
        // finishes meanwhile must not replace it with a second selection.
        currentWatchID = watchID
        conversationCursor = nil
        let loadingToken = beginLoading()
        defer { endLoading(loadingToken) }
        isLoadingSession = true
        defer {
            if currentGeneration == generation, currentSelection == sessionSelectionGeneration {
                isLoadingSession = false
            }
        }
        sessionSource = "select"
        selectedSession = session
        unavailableSessionID = nil
        isStoppingSession = false
        planCommandID = nil
        isChangingPlanMode = false
        isChoosingWorkspace = false
        refreshSubmissionPresentation()
        error = nil
        if previousSession?.id != session.id {
            messages = []
            transcript = nil
            transcriptTimeSeparators = [:]
            transcriptRows = []
            conversationMarkdown = .empty
            transcriptRevision &+= 1
            goal = nil
            handoffPending = nil
            todos = []
            queuedMessages = []
            updatingQueueItemID = nil
            planMode = false
            selectedModelId = nil
            selectedEffort = nil
            codexSpeed = nil
            selectedPermissionId = nil
            selectedPresetId = nil
        }
        context = []
        trace = []
        team = []
        approvals = []
        questions = []
        historyLoadID = nil
        historyLoadTarget = nil
        isRespondingApprovals = []
        if previousSession?.id != session.id {
            answeredApprovalIDs = []
            answeredQuestionIDs = []
        }
        let openingSnapshotVersion = snapshotVersion
        if previousSession?.id != session.id,
           var cached = recentConversationDetails.first(where: { $0.session.id == session.id }) {
            openTrace?.record("cache", state: "hit")
            cached.session = session
            await apply(cached, openTrace: openTrace)
            guard activeComputer?.id == computerID, currentSelection == sessionSelectionGeneration else { return }
        } else {
            openTrace?.record("cache", state: previousSession?.id == session.id ? "retained" : "miss")
        }
        await showBoardMessages(position, openTrace: openTrace)
        guard activeComputer?.id == computerID, currentSelection == sessionSelectionGeneration else { return }
        scheduleConversationSave()
        // Cached history is ready to read. Start the page transition now and let the fresh watch update it in place.
        onPrepared()
        guard currentGeneration == generation, status == .connected else {
            if currentWatchID == watchID { currentWatchID = nil }
            DuduLog.record(
                "session.select.local",
                elapsedMs: (ProcessInfo.processInfo.systemUptime - startedAt) * 1_000,
                state: status.rawValue
            )
            // Use any cached history when no remote watch can refresh it.
            openTrace?.record("local", state: status.rawValue)
            return
        }
        do {
            // session.watch replaces the prior watch without waiting for its stream to close.
            let result = try await requestWatch(session, watchID: watchID, openTrace: openTrace)
            guard currentGeneration == generation,
                  currentSelection == sessionSelectionGeneration,
                  currentWatchID == watchID else { return }
            let detail = try await decodeWatch(result, openTrace: openTrace)
            guard currentGeneration == generation,
                  currentSelection == sessionSelectionGeneration,
                  currentWatchID == watchID else { return }
            guard detail.session.id == session.id else { throw DuduFailure.protocolError }
            if snapshotVersion == openingSnapshotVersion {
                await apply(detail, watched: true, openTrace: openTrace)
            } else {
                openTrace?.record("watch_skipped", state: "newer_snapshot")
            }
            error = nil
            DuduLog.record(
                "session.select.ready", requestId: openTrace?.id.uuidString,
                elapsedMs: (ProcessInfo.processInfo.systemUptime - startedAt) * 1_000,
                counts: ["messageCount": transcript == nil ? messages.count : transcriptRows.count]
            )
        } catch {
            guard currentGeneration == generation,
                  currentSelection == sessionSelectionGeneration,
                  currentWatchID == watchID else { return }
            currentWatchID = nil
            if case .remote("NOT_FOUND") = safeFailure(for: error) { unavailableSessionID = session.id }
            DuduLog.record(
                "session.select.fail", level: "warn", requestId: openTrace?.id.uuidString,
                elapsedMs: (ProcessInfo.processInfo.systemUptime - startedAt) * 1_000,
                code: safeFailure(for: error).logCode
            )
            // A conversation that did not open says nothing and leaves the connection alone (owner, 2026-12-14: 「什么都不需要提示」, and reconnecting is the connection's own
            // business, not a conversation's): what the phone has stays on screen and the conversation is opened again quietly. Only a request that never reached the computer is
            // the connection's.
            let failure = safeFailure(for: error)
            if supportsConversationSync && failure.isConnectionInterruption {
                await handleDisconnect(generation: currentGeneration, failure: failure)
            } else {
                scheduleWatchRetry(sessionID: session.id, generation: currentGeneration, selection: currentSelection)
            }
        }
        guard activeComputer?.id == computerID, currentSelection == sessionSelectionGeneration else { return }
    }

    func projectDirectory(path: String) async throws -> ProjectDirectory {
        try await projectFileRequest("files.list", path: path, as: ProjectDirectory.self)
    }

    func projectFile(path: String) async throws -> ProjectFileContent {
        try await projectFileRequest("files.read", path: path, as: ProjectFileContent.self)
    }

    private func projectFileRequest<T: Decodable & Sendable>(
        _ method: String, path: String, as type: T.Type
    ) async throws -> T {
        guard let sessionID = selectedSession?.id else { throw DuduFailure.disconnected }
        let connection = generation
        let selection = sessionSelectionGeneration
        let value = try await request(method, [
            "id": .string(sessionID), "path": .string(path)
        ])
        let result = try await json.decode(type, from: value)
        guard !Task.isCancelled,
              connection == generation, selection == sessionSelectionGeneration,
              selectedSession?.id == sessionID else { throw CancellationError() }
        return result
    }

    /// Starts a conversation, in `workspaceId` or else the project the open one belongs to. Tapping
    /// "new" while already on an empty conversation of that project keeps it instead of piling up
    /// blank rows, as DSH does.
    /// The "新会话" button: DSH's new-task home. Nothing is created until a workspace is picked.
    func beginNewTask() {
        guard status == .connected else {
            error = DuduFailure.disconnected.localizedDescription
            return
        }
        guard selectedSession != nil || !isChoosingWorkspace else { return }
        rememberCurrentConversation()
        stopConversationWatch()
        isStoppingSession = false
        planCommandID = nil
        isChangingPlanMode = false
        selectedSession = nil
        messages = []
        transcript = nil
        transcriptTimeSeparators = [:]
        transcriptRows = []
        conversationMarkdown = .empty
        transcriptRevision &+= 1
        goal = nil
        handoffPending = nil
        todos = []
        queuedMessages = []
        updatingQueueItemID = nil
        planMode = false
        selectedModelId = nil
        selectedEffort = nil
        codexSpeed = nil
        selectedPermissionId = nil
        selectedPresetId = nil
        context = []
        trace = []
        team = []
        approvals = []
        questions = []
        answeredQuestionIDs = []
        historyLoadID = nil
        historyLoadTarget = nil
        isRespondingApprovals = []
        isLoadingSession = false
        isSending = false
        error = nil
        isChoosingWorkspace = true
        scheduleConversationSave()
    }

    func setConversationOpen(_ open: Bool) {
        conversationIsOpen = open
        guard supportsConversationSync else { return }
        if open {
            Task { [weak self] in
                guard let self, self.conversationIsOpen, self.currentWatchID == nil,
                      self.status == .connected, let session = self.selectedSession else { return }
                await self.selectSession(session)
            }
        } else {
            stopConversationWatch()
        }
    }

    private func stopConversationWatch() {
        sessionSelectionGeneration &+= 1
        isLoadingSession = false
        let previousWatchID = currentWatchID
        let connection = generation
        currentWatchID = nil
        conversationCursor = nil
        guard let previousWatchID else { return }
        Task { [weak self] in
            guard let self, self.generation == connection else { return }
            if self.currentWatchID == nil { await self.client.confirmConversationCursor(nil, generation: connection) }
            do {
                _ = try await self.request("session.unwatch", ["watchId": .string(previousWatchID)])
            } catch {
                guard self.generation == connection else { return }
                DuduLog.networkFailure("session.unwatch.fail", error: error)
                if self.currentWatchID == nil {
                    await self.handleDisconnect(generation: connection, failure: self.safeFailure(for: error))
                }
            }
        }
    }

    /// A project's "+" button: a new task in that workspace, reusing its blank conversation.
    func startNewSession(workspaceId: String) async {
        if let current = selectedSession, isBlankSession, current.workspaceId == workspaceId { return }
        await startTask(in: workspaceId)
    }

    /// Picking a workspace on the new-task home (or a project's "+"): open its blank conversation, or
    /// create one with the mode chosen so far.
    func startTask(in workspaceId: String) async {
        let blank = blankSession(in: workspaceId)
        let model = isChoosingWorkspace ? selectedModelId ?? currentProvider?.defaultModelId : nil
        await createSession(
            workspaceId: workspaceId,
            agentPreset: isChoosingWorkspace && usesAgentPresets ? selectedPresetId : nil,
            reusing: blank?.id,
            modelId: model
        )
    }

    /// An empty conversation of a workspace, which a new task can reuse instead of adding another.
    func blankSession(in workspaceId: String) -> SessionSummary? {
        sessions.first { $0.blank == true && $0.workspaceId == workspaceId }
    }

    /// The mode picked on the new-task home; it is applied when the conversation is created.
    func chooseDraftPreset(_ presetId: String) {
        guard isChoosingWorkspace, usesAgentPresets, presets.contains(where: { $0.id == presetId }) else { return }
        selectedPresetId = presetId
    }

    func createSession(workspaceId: String? = nil, agentPreset: String? = nil, reusing blankId: String? = nil, modelId: String? = nil) async {
        let currentGeneration = generation
        let currentSelection = sessionSelectionGeneration
        var params: [String: JSONValue] = [:]
        if let workspaceId { params["workspaceId"] = .string(workspaceId) }
        if let agentPreset { params["agentPreset"] = .string(agentPreset) }
        if let blankId { params["reuse"] = .string(blankId) }
        if let modelId { params["modelId"] = .string(modelId) }
        do {
            let result = try await request("session.create", params)
            guard currentGeneration == generation,
                  currentSelection == sessionSelectionGeneration else { return }
            let session = try await json.decode(SessionSummary.self, from: result)
            guard currentGeneration == generation,
                  currentSelection == sessionSelectionGeneration else { return }
            if !sessions.contains(where: { $0.id == session.id }) { sessions.insert(session, at: 0) }
            await selectSession(session)
        } catch {
            if currentGeneration == generation,
               currentSelection == sessionSelectionGeneration {
                self.error = featureMessage(for: error)
            }
        }
    }

    /// The open conversation has nothing in it yet, so project and mode can still be chosen.
    var isBlankSession: Bool {
        if isAssistantConversation { return false }
        guard let session = selectedSession, !isLoadingSession, session.status == "idle",
              loadedConversationTarget != nil, loadedConversationTarget == selectedDraftTarget,
              session.blank != false, transcript?.hasMore != true else { return false }
        guard acceptedSubmissions.isEmpty, (transcript?.pendingInputs ?? []).isEmpty else { return false }
        return transcript != nil ? (transcript?.entries.isEmpty ?? true) : messages.isEmpty
    }

    /// The model the open conversation runs and its reasoning levels, when the host lists them.
    var currentModel: Choice? { models.first { $0.id == selectedModelId } }
    var currentProvider: SessionProvider? {
        if let selectedModelId, let provider = providers.first(where: { $0.modelIds.contains(selectedModelId) }) { return provider }
        if let agent = selectedSession?.agent, let provider = providers.first(where: { $0.id == agent.rawValue }) { return provider }
        return providers.first { $0.isDefault == true } ?? providers.first
    }
    var usesAgentPresets: Bool {
        (currentProvider?.id ?? selectedSession?.agent?.rawValue ?? "deepseek") == "deepseek"
    }
    var supportsPlanMode: Bool {
        guard let session = selectedSession, session.isAssistant != true else { return false }
        if let model = selectedModelId,
           let provider = providers.first(where: { $0.modelIds.contains(model) }) {
            return provider.id == SessionAgent.deepseek.rawValue
        }
        let route = selectedModelId?.split(separator: ":", maxSplits: 1).first.map(String.init) ?? session.providerId
        if SessionAgent.listed.contains(where: { $0.id == route && $0.id != SessionAgent.deepseek.rawValue }) {
            return false
        }
        return session.agent == nil || session.agent == .deepseek
    }
    var currentProviderModels: [Choice] {
        if isAssistantConversation {
            let ids = Set(providers.filter { $0.id == "deepseek" }.flatMap(\.modelIds))
            return models.filter { ids.contains($0.id) }
        }
        guard let provider = currentProvider else { return models }
        return models.filter { provider.modelIds.contains($0.id) }
    }
    var currentModelGroups: [ModelSourceGroup] { ModelSourceGroup.groups(currentProviderModels) }
    var currentModelName: String? {
        guard let currentModel else { return nil }
        let source = currentModelGroups.first { $0.id == currentModel.modelSourceID }?.name ?? currentModel.modelSourceName
        return currentProviderModels.filter { $0.name == currentModel.name }.count > 1
            ? "\(currentModel.name) · \(source)"
            : currentModel.name
    }

    func chooseProvider(_ id: String) async {
        guard !isChoosingProvider, !isSending, isChoosingWorkspace || isBlankSession,
              id != currentProvider?.id,
              let provider = providers.first(where: { $0.id == id }),
              models.contains(where: { $0.id == provider.defaultModelId }) else { return }
        if isChoosingWorkspace {
            selectedModelId = provider.defaultModelId
            selectedEffort = models.first { $0.id == provider.defaultModelId }?.defaultEffort
        } else {
            let currentGeneration = generation
            let currentSelection = sessionSelectionGeneration
            isChoosingProvider = true
            defer {
                if currentGeneration == generation, currentSelection == sessionSelectionGeneration {
                    isChoosingProvider = false
                }
            }
            await configure(modelId: provider.defaultModelId)
        }
    }
    var currentCodexSpeed: CodexSpeed? {
        guard !isAssistantConversation, selectedSession?.subagent == nil, codexSpeed?.modelId == selectedModelId else { return nil }
        return codexSpeed
    }
    var currentEfforts: [Choice] { currentModel?.efforts ?? [] }
    var effectiveEffort: String? { selectedEffort ?? currentModel?.defaultEffort }
    var effortName: String? {
        guard let effort = effectiveEffort else { return nil }
        return currentEfforts.first { $0.id == effort }?.name ?? effort
    }

    /// Project the open conversation belongs to.
    var currentWorkspaceName: String? {
        guard let session = selectedSession else { return nil }
        return workspaces.first { $0.id == session.workspaceId }?.name ?? session.workspaceName
    }

    /// Mode of the open conversation, or the host default while it is still unset.
    var currentPreset: Choice? {
        presets.first { $0.id == selectedPresetId } ?? presets.first { $0.isDefault == true }
    }

    /// A message leaves the box at once and stays in the conversation, turning, until the computer has taken it; nothing ever goes back into the box (owner, 2026-12-15:
    /// 「手机逻辑里面所有的“回到输入框”全都删掉，一个都不要留」). It is kept in the computer's outbox on the phone (`PendingMessage`), the messages of one conversation go to the computer one
    /// after the other in the order they were sent, and each is sent again with its own id (DSH keeps one message per id) after 1, 2, 4… up to 30 seconds while the computer refuses it,
    /// or as soon as the connection is back. Only an @ message that names no issue is refused here, before it leaves the box.
    func send(
        text: String, attachments: [UploadAttachment] = [], files: [UploadedFile] = [],
        assistantRecipient: AssistantRecipient? = nil, onSubmitted: (() -> Void)? = nil
    ) async throws {
        guard let selectedSession, let computerID = activeComputer?.id else { throw DuduFailure.disconnected }
        guard !isChoosingProvider else { throw DuduFailure.remote("BUSY") }
        let forward = isAssistantConversation && text.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("@")
        var recipientSession: String?
        if forward {
            guard let addressed = AssistantCompletion.address(text), !addressed.body.isEmpty else {
                let code = AssistantCompletion.address(text) == nil ? "recipient_unavailable" : "empty_request"
                error = AssistantRelayResult(outcome: "needs_clarification", code: code).errorText
                throw DuduFailure.remote("BAD_REQUEST")
            }
            if let assistantRecipient, assistantRecipient.address.lowercased() == addressed.id.lowercased() {
                recipientSession = assistantRecipient.session
            }
        }
        await ensureOutbox(for: computerID)
        guard activeComputer?.id == computerID, self.selectedSession?.id == selectedSession.id else { throw DuduFailure.switchedComputer }
        let message = PendingMessage(
            sessionID: selectedSession.id, requestId: UUID().uuidString, text: text, time: Date().timeIntervalSince1970 * 1_000,
            queued: !forward && selectedSession.status == "running", images: attachments,
            files: files.map { .init(receiptId: $0.receiptId, name: $0.name, bytes: $0.bytes) },
            forward: forward, recipientSession: recipientSession
        )
        onSubmitted?()
        let target = DraftTarget(computerID: computerID, sessionID: selectedSession.id)
        // The echo keeps the files as they were chosen (a video keeps its preview).
        let submission = AcceptedSubmission(
            requestId: message.requestId, text: text, time: message.time,
            placement: message.queued ? .queued : .transcript, images: attachments, files: files
        )
        setSubmissions(submissionsByTarget[target, default: []] + [submission], for: target)
        outbox.append(message)
        saveOutbox()
        DuduLog.record("message.delivery.pending", requestId: message.requestId, state: status.rawValue)
        if !attachments.isEmpty { await conversationImages.storeSubmission(submission, target: target) }
        deliver(message)
    }

    /// Waits until the outbox as it is now is saved (tests).
    func flushOutbox() async { await outboxSave?.value }

    /// Waits until every message on its way has been taken or has stopped waiting (tests).
    func waitForDeliveries() async {
        while let task = deliveryTasks.values.first { await task.value }
    }

    /// Reads the outbox of this computer once it is the one in use, before anything is added to it.
    private func ensureOutbox(for computerID: String) async {
        guard outboxComputerID != computerID else { return }
        let loaded: [PendingMessage]
        do {
            loaded = try await outboxStorage.load(for: computerID)
        } catch {
            DuduLog.record("message.outbox.load.fail", level: "warn", code: "CACHE_INVALID_DATA")
            loaded = []
        }
        guard activeComputer?.id == computerID, outboxComputerID != computerID else { return }
        outbox = loaded
        outboxComputerID = computerID
    }

    private func saveOutbox() {
        guard let computerID = outboxComputerID else { return }
        let messages = outbox
        let storage = outboxStorage
        let previous = outboxSave
        outboxSave = Task {
            _ = await previous?.value
            do {
                try await storage.save(messages, for: computerID)
            } catch {
                DuduLog.record("message.outbox.save.fail", level: "warn", code: "CACHE_LIMIT_EXCEEDED")
            }
        }
    }

    /// What was on its way to this computer when the App ended or another computer was chosen goes now, conversation by conversation, in its order, and shows in its conversation again.
    private func resumeOutbox() {
        guard let computerID = activeComputer?.id else { return }
        Task { [weak self] in
            guard let self else { return }
            await self.ensureOutbox(for: computerID)
            guard self.activeComputer?.id == computerID else { return }
            for message in self.outbox {
                let target = DraftTarget(computerID: computerID, sessionID: message.sessionID)
                if self.submissionsByTarget[target]?.contains(where: { $0.requestId == message.requestId }) != true {
                    let submission = message.submission
                    self.setSubmissions(self.submissionsByTarget[target, default: []] + [submission], for: target)
                    if !message.images.isEmpty { await self.conversationImages.storeSubmission(submission, target: target) }
                }
                self.deliver(message)
            }
        }
    }

    /// One delivery for the messages of a conversation, which keeps their order; an @ message goes to another issue's agent and waits for nobody.
    private func deliver(_ message: PendingMessage) {
        guard let computerID = outboxComputerID else { return }
        let key = message.forward ? "forward:\(message.requestId)" : "session:\(message.sessionID)"
        guard deliveryTasks[key] == nil else { return }
        let revision = submissionComputerRevision
        deliveryTasks[key] = Task { [weak self] in
            while let self, revision == self.submissionComputerRevision,
                  let next = message.forward
                    ? self.outbox.first(where: { $0.requestId == message.requestId })
                    : self.outbox.first(where: { !$0.forward && $0.sessionID == message.sessionID }) {
                guard await self.deliverUntilTaken(next, computerID: computerID, computerRevision: revision) else { break }
            }
            if let self, revision == self.submissionComputerRevision { self.deliveryTasks[key] = nil }
        }
    }

    /// Sends one message until the computer has taken it: true then, false when another computer was chosen or this one's connection cannot be used any more (pairing removed); the
    /// message then stays in that computer's outbox for the next connection. The computer answered and did not take it (owner, 2026-12-14: no prompt, nothing back in the box): it is sent
    /// again with the same id after a growing gap, the way a message waits while the computer cannot be reached.
    private func deliverUntilTaken(_ message: PendingMessage, computerID: String, computerRevision: Int) async -> Bool {
        let target = DraftTarget(computerID: computerID, sessionID: message.sessionID)
        let submission = submissionsByTarget[target]?.first { $0.requestId == message.requestId } ?? message.submission
        sendingSubmissionIDs.insert(message.requestId)
        defer {
            sendingSubmissionIDs.remove(message.requestId)
            observedSendingSubmissionIDs.remove(message.requestId)
        }
        var refusedDelay: UInt64 = 1
        do {
            let params: [String: JSONValue]
            if message.forward {
                guard let forwarded = try await forwardParams(message) else {
                    // An @ message that names no issue never leaves the box (`send`); one from an older outbox is dropped.
                    taken(message, submission: submission, target: target, retiring: true)
                    return true
                }
                params = forwarded
            } else {
                params = try await sendParams(message)
            }
            while true {
                try await waitForSendConnection(computerRevision: computerRevision, requestID: message.requestId)
                if observedSendingSubmissionIDs.contains(message.requestId) { break }
                let attemptGeneration = generation
                do {
                    DuduLog.record("message.delivery.attempt", requestId: message.requestId)
                    if message.forward {
                        if try await forwardOnce(params, computerID: computerID, requestID: message.requestId) { break }
                    } else {
                        let receipt = try await request("session.send", params)
                        guard computerRevision == submissionComputerRevision else { return false }
                        // Older plugins cannot reconcile an echo by its request identity.
                        if receipt["requestId"]?.stringValue != message.requestId { retire(submission, target: target) }
                        else { scheduleDeliveryFallback(submission, target: target) }
                        break
                    }
                } catch {
                    if observedSendingSubmissionIDs.contains(message.requestId) { break }
                    try Task.checkCancellation()
                    let failure = safeFailure(for: error)
                    guard computerRevision == submissionComputerRevision else { return false }
                    if failure.isConnectionInterruption || failure == .switchedComputer {
                        // A transport normally invalidates its failed route first. If it did not,
                        // hand the failure to the same reconnect lifecycle rather than retrying in a loop.
                        if generation == attemptGeneration, status == .connected {
                            await handleDisconnect(generation: attemptGeneration, failure: failure)
                        }
                        continue
                    }
                    DuduLog.record("message.delivery.retry", level: "warn", requestId: message.requestId, code: failure.logCode)
                }
                try await Task.sleep(nanoseconds: UInt64(Double(refusedDelay) * refusedResendSeconds * 1_000_000_000))
                refusedDelay = min(refusedDelay * 2, 30)
            }
        } catch {
            DuduLog.record("message.delivery.wait", requestId: message.requestId, code: safeFailure(for: error).logCode)
            return false
        }
        guard computerRevision == submissionComputerRevision else { return false }
        DuduLog.record("message.delivery.accepted", requestId: message.requestId)
        taken(message, submission: submission, target: target, retiring: message.forward)
        return true
    }

    /// The computer took it: it leaves the outbox; the echo of a message of the conversation goes when the conversation shows it, that of an @ message at once.
    private func taken(_ message: PendingMessage, submission: AcceptedSubmission, target: DraftTarget, retiring: Bool) {
        if retiring { retire(submission, target: target) }
        outbox.removeAll { $0.requestId == message.requestId }
        saveOutbox()
    }

    private func sendParams(_ message: PendingMessage) async throws -> [String: JSONValue] {
        var attachmentItems = try await json.encode(message.images).arrayValue ?? []
        attachmentItems += message.files.map { .object(["receiptId": .string($0.receiptId), "name": .string($0.name)]) }
        return [
            "id": .string(message.sessionID),
            "requestId": .string(message.requestId),
            "text": .string(message.text),
            "attachments": .array(attachmentItems)
        ]
    }

    /// An @ message goes to the desktop's routing action, without a turn in Dudu, with the chosen issue's session.
    private func forwardParams(_ message: PendingMessage) async throws -> [String: JSONValue]? {
        guard let addressed = AssistantCompletion.address(message.text), !addressed.body.isEmpty else { return nil }
        var params: [String: JSONValue] = [
            "sessionId": .string(message.sessionID), "id": .string(addressed.id), "text": .string(addressed.body),
            "attachments": try await json.encode(message.images),
        ]
        if let session = message.recipientSession { params["session"] = .string(session) }
        params["files"] = .array(message.files.map { .object(["name": .string($0.name), "receiptId": .string($0.receiptId)]) })
        params["requestId"] = .string(message.requestId)
        return params
    }

    /// One try of an @ message (`assistant.forward`): true once the plugin took it. One it refused is tried again like any message; a note it saved without delivering is tried again as
    /// that note (`retryEntry`).
    private func forwardOnce(_ base: [String: JSONValue], computerID: String, requestID: String) async throws -> Bool {
        var params = base
        var message = base
        message["requestId"] = nil
        let signature = JSONValue.object(["computerID": .string(computerID), "message": .object(message)])
        if let retry = assistantRelayRetry, retry.signature == signature {
            params["retryEntry"] = .number(Double(retry.entryID))
        }
        let value = try await request("assistant.forward", params, timeoutSeconds: 180)
        let result = try await json.decode(AssistantRelayResult.self, from: value)
        if result.succeeded {
            assistantRelayRetry = nil
            return true
        }
        if result.saved == true, let id = result.entryId { assistantRelayRetry = (signature, id) }
        DuduLog.record("message.forward.refused", level: "warn", requestId: requestID, code: "DELIVERY_FAILED")
        return false
    }

    /// Suspend a send without polling. Reconnect, foregrounding, confirmation or a destination
    /// change resumes it. Session navigation keeps delivery addressed to the original target;
    /// a genuine change of computer restores its unconfirmed drafts.
    private func waitForSendConnection(computerRevision: Int, requestID: String) async throws {
        while true {
            try Task.checkCancellation()
            guard computerRevision == submissionComputerRevision else { throw DuduFailure.switchedComputer }
            if observedSendingSubmissionIDs.contains(requestID) { return }
            if let failure = connectionFailure, !failure.shouldRetryConnection { throw failure }
            if isForeground, status == .connected { return }
            let id = UUID()
            try await withTaskCancellationHandler {
                try Task.checkCancellation()
                try await withCheckedThrowingContinuation { continuation in
                    sendConnectionWaiters[id] = continuation
                }
            } onCancel: {
                Task { @MainActor [weak self] in
                    self?.sendConnectionWaiters.removeValue(forKey: id)?.resume(throwing: CancellationError())
                }
            }
        }
    }

    private func resumeSendConnectionWaiters() {
        let waiters = sendConnectionWaiters.values
        sendConnectionWaiters.removeAll()
        for waiter in waiters { waiter.resume() }
    }

    private func submissionComputerChanged() {
        submissionComputerRevision &+= 1
        submissionsByTarget = [:]
        // What is on its way stays in the old computer's outbox and goes when the phone is connected to it again (`resumeOutbox`).
        for task in deliveryTasks.values { task.cancel() }
        deliveryTasks = [:]
        outbox = []
        outboxComputerID = nil
        sendingDraftTargets = [:]
        if !acceptedSubmissions.isEmpty { acceptedSubmissions = [] }
        isSending = false
        resumeSendConnectionWaiters()
    }

    private func refreshSubmissionPresentation() {
        let submissions = selectedDraftTarget.flatMap { submissionsByTarget[$0] } ?? []
        if acceptedSubmissions != submissions {
            acceptedSubmissions = submissions
            contentRevision &+= 1
        }
        let sending = selectedDraftTarget.map { sendingDraftTargets.values.contains($0) } ?? false
        if isSending != sending { isSending = sending }
    }

    private func setSubmissions(_ submissions: [AcceptedSubmission], for target: DraftTarget) {
        submissionsByTarget[target] = submissions.isEmpty ? nil : submissions
        refreshSubmissionPresentation()
    }

    /// A sent message stops being shown as an echo: its send failed, or the host answered without the request identity its snapshot would retire it by.
    private func retire(_ submission: AcceptedSubmission, target: DraftTarget) {
        guard let submissions = submissionsByTarget[target], submissions.contains(where: { $0.requestId == submission.requestId }) else { return }
        setSubmissions(submissions.filter { $0.requestId != submission.requestId }, for: target)
    }

    /// Normally a fresh snapshot names this request among its entries, pending inputs or queue within moments and
    /// `apply(_:)` retires the echo itself (2181-2188 there). But that only runs for the conversation currently open,
    /// and a connection that keeps dropping (owner, 2026-11-20: a message stayed "sending" for ten minutes although
    /// the computer already had it) can keep missing it. The plugin's own receipt, matched on this request's id, is
    /// proof enough that the message is not actually still sending; this backstops the snapshot path without racing
    /// ahead of it in the common case where the snapshot already arrives well inside this window.
    private func scheduleDeliveryFallback(_ submission: AcceptedSubmission, target: DraftTarget) {
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(deliveryFallbackSeconds))
            guard let self else { return }
            guard let submissions = self.submissionsByTarget[target],
                  submissions.contains(where: { $0.requestId == submission.requestId }) else { return }
            DuduLog.record("message.delivery.fallback", level: "warn", requestId: submission.requestId)
            self.retire(submission, target: target)
        }
    }

    func updateQueuedMessage(_ message: QueuedMessage, action: String, text: String? = nil) async throws {
        guard let session = selectedSession, updatingQueueItemID == nil,
              queuedMessages.contains(where: { $0.id == message.id }) else {
            throw DuduFailure.remote("NOT_FOUND")
        }
        let currentGeneration = generation
        let currentSelection = sessionSelectionGeneration
        let revision = queueRevision
        updatingQueueItemID = message.id
        defer {
            if currentGeneration == generation, currentSelection == sessionSelectionGeneration {
                updatingQueueItemID = nil
            }
        }
        var params: [String: JSONValue] = [
            "id": .string(session.id), "itemId": .string(message.id), "action": .string(action)
        ]
        if let text { params["text"] = .string(text) }
        let result = try await request("session.queue.update", params)
        guard currentGeneration == generation, currentSelection == sessionSelectionGeneration else {
            throw DuduFailure.switchedComputer
        }
        if let value = result["queuedMessages"], revision == queueRevision {
            let queue = try await json.decode([QueuedMessage].self, from: value)
            guard currentGeneration == generation, currentSelection == sessionSelectionGeneration,
                  revision == queueRevision else { return }
            queuedMessages = queue
            queueRevision &+= 1
            scheduleConversationSave()
        }
    }

    func stopSession() async {
        guard let selectedSession, !isStoppingSession else { return }
        let currentGeneration = generation
        let currentSelection = sessionSelectionGeneration
        isStoppingSession = true
        defer {
            if currentGeneration == generation, currentSelection == sessionSelectionGeneration {
                isStoppingSession = false
            }
        }
        do {
            _ = try await request("session.stop", ["id": .string(selectedSession.id)])
        } catch {
            if currentGeneration == generation,
               currentSelection == sessionSelectionGeneration {
                self.error = safeMessage(for: error)
            }
        }
    }

    // The queue and history assign different attachment IDs. Only the request ID
    // and the order among images survive both transitions (text and files also have block indices).
    private func submittedImageID(for attachmentID: String) -> String? {
        func match(_ requestId: String?, _ attachments: [TranscriptAttachment]?) -> String? {
            guard let requestId, let attachments,
                  let index = attachments.lazy.filter({ $0.kind == "image" }).enumerated()
                    .first(where: { $0.element.id == attachmentID })?.offset else { return nil }
            return AcceptedSubmission.imageID(requestId: requestId, index: index)
        }
        for message in queuedMessages + (transcript?.pendingInputs ?? []) {
            if let id = match(message.requestId, message.attachments) { return id }
        }
        if let transcript {
            for entry in transcript.entries.reversed() where entry.type == "user" && entry.attachments != nil {
                if let id = match(entry.requestId, entry.attachments) { return id }
            }
        }
        return nil
    }

    func conversationImage(
        _ attachment: TranscriptAttachment, target: DraftTarget, fullSize: Bool
    ) async -> PreparedPhotoImage? {
        guard let attachmentID = attachment.id, target.computerID == activeComputer?.id,
              target.sessionID == selectedSession?.id else { return nil }
        if attachmentID.hasPrefix("submission:") {
            for submission in acceptedSubmissions {
                if let index = submission.attachments.firstIndex(where: { $0.id == attachmentID }),
                   index < submission.images.count {
                    return await conversationImages.prepareSubmission(submission.images[index], fullSize: fullSize)
                }
            }
            return nil
        }
        guard let key = ConversationImageKey(target: target, attachment: attachment) else { return nil }
        let isMarkdown = attachment.kind == "markdown"
        let currentGeneration = generation
        do {
            var cached = try await conversationImages.load(key, fullSize: fullSize)
            if cached == nil, attachment.kind == "image", let id = submittedImageID(for: attachmentID) {
                let local = ConversationImageKey(target: target, attachmentID: id)
                cached = try? await conversationImages.load(local, fullSize: fullSize)
            }
            if let cached {
                guard !Task.isCancelled, currentGeneration == generation,
                      target.computerID == activeComputer?.id, target.sessionID == selectedSession?.id else { return nil }
                return cached
            }
            guard allowsImages else { return nil }
            guard !Task.isCancelled, canReadConversation, target.computerID == activeComputer?.id,
                  target.sessionID == selectedSession?.id else { return nil }
            var parameters: [String: JSONValue] = [
                "id": .string(target.sessionID),
                isMarkdown ? "source" : "attachmentId": .string(attachmentID)
            ]
            if let seq = attachment.seq { parameters["seq"] = .number(seq) }
            let value = try await request("session.attachment", parameters)
            let payload = try await json.decode(ConversationImagePayload.self, from: value)
            guard !Task.isCancelled, currentGeneration == generation,
                  target.computerID == activeComputer?.id, target.sessionID == selectedSession?.id else { return nil }
            return try await conversationImages.store(payload, for: key, fullSize: fullSize)
        } catch {
            guard !Task.isCancelled, currentGeneration == generation,
                  target.computerID == activeComputer?.id, target.sessionID == selectedSession?.id else { return nil }
            DuduLog.networkFailure("conversation.image.load.fail", error: error)
            self.error = error is ConversationStorageError
                ? DuduFailure.protocolError.localizedDescription : safeMessage(for: error)
            return nil
        }
    }

    /// Runs one allowlisted DSH command for the open session. Returns nil (and sets `error`) when the
    /// desktop could not be reached or does not know the command yet.
    /// An editor owns its failure display; other commands use the conversation's result overlay.
    func runCommand(
        _ command: SessionCommand, argument: String? = nil, onFailure: ((String) -> Void)? = nil
    ) async -> CommandOutcome? {
        guard let selectedSession else { return nil }
        guard command != .plan || (supportsPlanMode && !isChangingPlanMode) else { return nil }
        let currentGeneration = generation
        let currentSelection = sessionSelectionGeneration
        let sessionId = selectedSession.id
        let commandID = command == .plan ? UUID() : nil
        if let commandID {
            planCommandID = commandID
            isChangingPlanMode = true
        }
        defer {
            if let commandID, planCommandID == commandID {
                planCommandID = nil
                isChangingPlanMode = false
            }
        }
        var params: [String: JSONValue] = [
            "id": .string(sessionId),
            "command": .string(command.rawValue)
        ]
        if let argument, !argument.isEmpty { params["argument"] = .string(argument) }
        do {
            let value = try await request("session.command", params, timeoutSeconds: 120)
            guard currentGeneration == generation,
                  currentSelection == sessionSelectionGeneration,
                  self.selectedSession?.id == sessionId else { return nil }
            guard let object = value.objectValue, let kind = object["kind"]?.stringValue,
                  ["success", "error"].contains(kind), let text = object["text"]?.stringValue else {
                throw DuduFailure.protocolError
            }
            DuduLog.record("session.command", state: command.rawValue)
            let outcome = CommandOutcome(
                isError: kind == "error", text: text
            )
            if command == .plan, !outcome.isError {
                planMode = argument?.trimmingCharacters(in: .whitespacesAndNewlines) != "off"
                scheduleConversationSave()
                await refreshSessionWatch(sessionID: sessionId, generation: currentGeneration, selection: currentSelection)
            }
            return outcome
        } catch {
            if currentGeneration == generation,
               currentSelection == sessionSelectionGeneration,
               self.selectedSession?.id == sessionId {
                let message = featureMessage(for: error)
                if let onFailure { onFailure(message) }
                else { self.error = message }
            }
            return nil
        }
    }

    private var conversationCursor: String?

    private func showBoardMessages(_ position: BoardMessagePosition?, openTrace: BoardOpenTrace?) async {
        guard let position, !position.entries.isEmpty, selectedSession?.id == position.sessionID else { return }
        let startedAt = ProcessInfo.processInfo.systemUptime
        defer { openTrace?.measure("preview", since: startedAt) }
        let selection = sessionSelectionGeneration
        let connection = generation
        while selectedSession?.id == position.sessionID {
            let revision = transcriptRevision
            let seeded = Transcript.includingBoardMessages(position.entries, in: transcript)
            guard seeded != transcript else { return }
            let prepared = await conversationProjector.project(
                current: nil, incoming: seeded, currentRows: transcriptRows,
                isRunning: selectedSession?.status == "running",
                hidden: selectedSession?.isAssistant == true ? hiddenSeqs : []
            )
            guard selection == sessionSelectionGeneration, connection == generation else { return }
            if revision != transcriptRevision { continue }
            apply(prepared)
            return
        }
    }

    private func watchParameters(_ session: SessionSummary, watchID: String) -> [String: JSONValue] {
        var parameters = session.historyParameters
        parameters["watchId"] = .string(watchID)
        parameters["transcript"] = .bool(true)
        let preview = requiredPreview.flatMap { $0.sessionID == session.id ? $0 : nil }
        let boardSeeds = transcript?.entries.filter { $0.fromBoard == true }.compactMap(\.seq) ?? []
        if transcript?.synchronized == true, let through = transcript?.throughSeq {
            let earliest = boardSeeds.min().map { $0 - 1 }
            parameters["since"] = .number(min(through, earliest ?? through))
        }
        if let preview, let seq = preview.seq, !preview.isCovered(by: transcript) || boardSeeds.contains(Double(seq)) {
            parameters["anchor"] = .number(Double(seq))
        } else if let seq = boardSeeds.max() {
            parameters["anchor"] = .number(seq)
        }
        return parameters
    }

    private func requestWatch(_ session: SessionSummary, watchID: String, openTrace: BoardOpenTrace?) async throws -> JSONValue {
        let startedAt = ProcessInfo.processInfo.systemUptime
        defer { openTrace?.measure("watch", since: startedAt) }
        return try await request("session.watch", watchParameters(session, watchID: watchID))
    }

    private func decodeWatch(_ result: JSONValue, openTrace: BoardOpenTrace?) async throws -> SessionDetail {
        let startedAt = ProcessInfo.processInfo.systemUptime
        defer { openTrace?.measure("decode", since: startedAt) }
        return try await json.decode(SessionDetail.self, from: result)
    }

    private func refreshSessionWatch(
        sessionID: String, generation currentGeneration: Int, selection currentSelection: Int,
        openTrace: BoardOpenTrace? = nil, retriesOnFailure: Bool = true
    ) async {
        let watchID = UUID().uuidString
        currentWatchID = watchID
        conversationCursor = nil
        let openingSnapshotVersion = snapshotVersion
        do {
            guard let session = selectedSession, session.id == sessionID else { return }
            let result = try await requestWatch(session, watchID: watchID, openTrace: openTrace)
            let detail = try await decodeWatch(result, openTrace: openTrace)
            guard currentGeneration == generation, currentSelection == sessionSelectionGeneration,
                  currentWatchID == watchID, selectedSession?.id == sessionID else { return }
            guard detail.session.id == sessionID else { throw DuduFailure.protocolError }
            if snapshotVersion == openingSnapshotVersion {
                await apply(detail, watched: true, openTrace: openTrace)
            } else {
                openTrace?.record("watch_skipped", state: "newer_snapshot")
            }
        } catch {
            guard currentGeneration == generation, currentSelection == sessionSelectionGeneration,
                  currentWatchID == watchID, selectedSession?.id == sessionID else { return }
            DuduLog.networkFailure("session.watch.refresh.fail", error: error, requestId: openTrace?.id.uuidString)
            currentWatchID = nil
            let failure = safeFailure(for: error)
            if failure.isConnectionInterruption {
                await handleDisconnect(generation: currentGeneration, failure: failure)
            } else if retriesOnFailure {
                scheduleWatchRetry(sessionID: sessionID, generation: currentGeneration, selection: currentSelection)
            }
        }
    }

    /// Opens the conversation on screen again after it did not open: after 1, 2, 4, 8, 16 and then every 30 seconds, as long as the same conversation stays on screen
    /// on the same connection. Nothing is shown meanwhile; what the phone has of it stays.
    private func scheduleWatchRetry(sessionID: String, generation retryGeneration: Int, selection: Int) {
        watchRetryTask?.cancel()
        watchRetryTask = Task { [weak self] in
            var delay: UInt64 = 1
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
                guard let self, !Task.isCancelled else { return }
                // A conversation left is opened afresh when it is shown again; a reconnect opens it itself.
                guard retryGeneration == self.generation, selection == self.sessionSelectionGeneration,
                      self.selectedSession?.id == sessionID, self.currentWatchID == nil, self.conversationIsOpen else { return }
                if self.status == .connected {
                    DuduLog.record("session.watch.retry", counts: ["afterMs": Int(delay * 1_000)])
                    await self.refreshSessionWatch(sessionID: sessionID, generation: retryGeneration, selection: selection, retriesOnFailure: false)
                    if self.currentWatchID != nil { return }
                }
                delay = min(delay * 2, 30)
            }
        }
    }

    /// Stages a file from the phone on the desktop for the next prompt of the open session.
    func uploadFile(_ file: PickedFile) async throws -> UploadedFile {
        guard let selectedSession, status == .connected else { throw DuduFailure.disconnected }
        // The composer does not offer files through Relay; this is the computer's own answer, should one get here.
        guard !isTextOnly else { throw DuduFailure.remote("FORBIDDEN") }
        let currentGeneration = generation
        let currentSelection = sessionSelectionGeneration
        let sessionId = selectedSession.id
        do {
            let value = try await client.uploadFile(file, sessionID: sessionId)
            guard currentGeneration == generation,
                  currentSelection == sessionSelectionGeneration,
                  self.selectedSession?.id == sessionId else { throw DuduFailure.switchedComputer }
            guard let object = value.objectValue,
                  let receiptId = object["receiptId"]?.stringValue, !receiptId.isEmpty,
                  let bytes = object["bytes"]?.numberValue, bytes == Double(file.bytes) else {
                throw DuduFailure.protocolError
            }
            DuduLog.record("file.upload", counts: ["payloadBytes": file.bytes])
            return UploadedFile(
                receiptId: receiptId,
                name: object["name"]?.stringValue ?? file.name,
                bytes: file.bytes
            )
        } catch {
            let failure = safeFailure(for: error)
            if currentGeneration == generation,
               currentSelection == sessionSelectionGeneration,
               self.selectedSession?.id == sessionId {
                self.error = featureMessage(for: failure)
            }
            throw failure
        }
    }

    /// Older desktop plugins answer unknown methods with these codes.
    private func featureMessage(for error: Error) -> String {
        if case let .remote(code) = safeFailure(for: error),
           ["UNSUPPORTED", "METHOD_NOT_ALLOWED"].contains(code) {
            return L10n.text("请更新电脑端的 Dudu 插件")
        }
        return safeMessage(for: error)
    }

    func respondToApproval(_ approval: Approval, allow: Bool) async {
        guard approval.sessionId == selectedSession?.id,
              approvals.contains(where: { $0.id == approval.id }),
              !isRespondingApprovals.contains(approval.id) else { return }
        let currentGeneration = generation
        let currentSelection = sessionSelectionGeneration
        isRespondingApprovals.insert(approval.id)
        DuduLog.record(allow ? "approval.allow" : "approval.deny")
        defer {
            if currentGeneration == generation, currentSelection == sessionSelectionGeneration {
                isRespondingApprovals.remove(approval.id)
            }
        }
        do {
            _ = try await request("approval.respond", [
                "id": .string(approval.id),
                "sessionId": .string(approval.sessionId),
                "decision": .string(allow ? "allow" : "deny")
            ])
            guard currentGeneration == generation,
                  currentSelection == sessionSelectionGeneration else { return }
            answeredApprovalIDs.insert(approval.id)
            approvals.removeAll { $0.id == approval.id }
        } catch {
            if currentGeneration == generation, currentSelection == sessionSelectionGeneration {
                self.error = safeMessage(for: error)
            }
        }
    }

    /// A row of the list brought up to date from the computer's own answer (a conversation's detail, its read state) is still the computer's list, so the version the list was kept with stays good (2026-12-10).
    /// Without this, every conversation the person opened would make the next start read the whole list again. A list edited here for any other reason, such as a conversation started on the phone, is not that list any more.
    private func patchingSessionsFromTheComputer(_ patch: () -> Void) {
        let held = sessionsVersionEdits == sessionEdits
        patch()
        if held { sessionsVersionEdits = sessionEdits }
    }

    /// The archived conversations, which a computer that knows `sessions.archived` sends only when asked: read when the person wants them in the sidebar, or when a conversation that is not in the list is
    /// looked for, and kept on the phone with the version the computer gave them, so that the next read is only "unchanged" (2026-12-10: 744 of the 896 rows of the list were archived).
    func loadArchivedSessions() async {
        if let archivedLoadTask { return await archivedLoadTask.value }
        guard status == .connected else { return }
        let current = generation
        let loadID = UUID()
        archivedLoadID = loadID
        let task = Task { @MainActor in await self.performArchivedLoad(generation: current, loadID: loadID) }
        archivedLoadTask = task
        await task.value
    }

    private func performArchivedLoad(generation currentGeneration: Int, loadID: UUID) async {
        defer {
            if archivedLoadID == loadID {
                archivedLoadID = nil
                archivedLoadTask = nil
            }
        }
        do {
            var parameters: [String: JSONValue] = ["archived": .bool(true)]
            if let held = archivedSessionsVersion { parameters["known"] = .string(held) }
            var result = try await request("session.list", parameters)
            guard currentGeneration == generation, !Task.isCancelled else { return }
            if result["unchanged"]?.boolValue == true { return }
            var values: [SessionSummary]
            if let sent = result["delta"],
               let applied = await appliedSessionDelta(sent, base: archivedSessionsVersion, to: sessions.filter { $0.archived == true }) {
                values = applied
            } else {
                if result["delta"] != nil {
                    DuduLog.record("sessions.delta.refused", level: "warn")
                    parameters["known"] = nil
                    result = try await request("session.list", parameters)
                    guard currentGeneration == generation, !Task.isCancelled else { return }
                }
                values = try await json.decode([SessionSummary].self, from: result["sessions"] ?? result)
            }
            guard currentGeneration == generation, !Task.isCancelled else { return }
            // Only the archived rows count, whatever else a computer that does not know the split sent with them.
            let archived = values.filter { $0.archived == true }
            let archivedIDs = Set(archived.map(\.id))
            let live = sessions.filter { $0.archived != true }
            let retained = live.filter { !archivedIDs.contains($0.id) }
            let ordered = retained + archived
            if sessions != ordered {
                if retained != live { sessionsVersion = nil }
                patchingSessionsFromTheComputer { sessions = ordered }
            }
            archivedSessionsVersion = result["version"]?.stringValue
            scheduleConversationSave()
        } catch {
            // Without them the sidebar shows what it has; the next time the person asks is another try.
            if !Task.isCancelled, currentGeneration == generation { DuduLog.networkFailure("sessions.archived.fail", error: error) }
        }
    }

    /// The rows a `delta` makes of the rows the phone holds, or nil when it is not relative to the version the phone holds or does not make a list of the rows it says.
    private func appliedSessionDelta(_ value: JSONValue, base held: String?, to rows: [SessionSummary]) async -> [SessionSummary]? {
        guard let delta = try? await json.decode(ListDelta<SessionSummary>.self, from: value), delta.base == held else { return nil }
        return delta.applied(to: rows)
    }

    /// A linked conversation can be opened before the archived list has ever been read.
    func findSession(_ id: String) async -> SessionSummary? {
        if let held = sessions.first(where: { $0.id == id }) { return held }
        let current = generation
        do {
            let value = try await request("session.summary", ["id": .string(id)])
            let found = try await json.decode(SessionSummary.self, from: value)
            return !Task.isCancelled && generation == current && found.id == id ? found : nil
        } catch {
            guard generation == current, !Task.isCancelled,
                  case let .remote(code) = safeFailure(for: error),
                  ["UNSUPPORTED", "METHOD_NOT_ALLOWED"].contains(code) else { return nil }
            // An older plugin supplies archived sessions with its ordinary list.
            await refreshSessions(requiringNewRequest: true)
            guard generation == current, !Task.isCancelled else { return nil }
            return sessions.first(where: { $0.id == id })
        }
    }

    func cacheInboxPage(_ page: CollectorPage, tab: CollectorTab) {
        if inboxPages[tab.rawValue] == page { return }
        inboxPages[tab.rawValue] = page
        scheduleConversationSave()
    }

    /// A conversation the person archived or brought back, as the computer now has it: the row is moved at once, and the archived list the phone holds is no longer the computer's.
    private func markSession(_ id: String, archived: Bool) {
        archivedSessionsVersion = nil
        archiveRevision &+= 1
        guard let index = sessions.firstIndex(where: { $0.id == id }) else { return }
        sessions[index].archived = archived ? true : nil
    }

    func refreshSessions(requiringNewRequest: Bool = false, quiet: Bool = false) async {
        let currentGeneration = generation
        if let sessionsLoadTask {
            await sessionsLoadTask.value
            guard requiringNewRequest, currentGeneration == generation else { return }
        }
        let loadID = UUID()
        sessionsLoadID = loadID
        if !quiet {
            isLoadingSessions = true
            sessionsError = nil
        }
        let task = Task { @MainActor in
            await self.performSessionRefresh(generation: currentGeneration, loadID: loadID, quiet: quiet)
        }
        sessionsLoadTask = task
        await task.value
    }

    private func performSessionRefresh(generation currentGeneration: Int, loadID: UUID, quiet: Bool) async {
        let loadingToken = quiet ? nil : beginLoading()
        defer {
            if let loadingToken { endLoading(loadingToken) }
            if sessionsLoadID == loadID {
                sessionsLoadID = nil
                sessionsLoadTask = nil
                isLoadingSessions = false
            }
        }
        do {
            // The conversations that are not archived: all the sidebar shows unless the person asks for the archived ones (`sessions.archived`, 2026-12-10). A computer that does not know it ignores
            // `archived` and sends every row, which is handled below.
            var parameters: [String: JSONValue] = ["archived": .bool(false)]
            if let held = sessionsVersion, sessionsVersionEdits == sessionEdits { parameters["known"] = .string(held) }
            var result = try await request("session.list", parameters)
            guard currentGeneration == generation,
                  sessionsLoadID == loadID,
                  !Task.isCancelled else { return }
            // `unchanged`: the computer's list is the one this phone holds. A computer that knows `sessions.version` answers an object with the list in it, any other the array itself.
            if result["unchanged"]?.boolValue == true { sessionsError = nil; return }
            // `delta` (`sessions.delta`): only what changed since the list this phone holds. When it does not make a list out of the rows the phone holds, the whole list is read.
            var values: [SessionSummary]
            if let sent = result["delta"], sessionsVersionEdits == sessionEdits,
               let applied = await appliedSessionDelta(sent, base: sessionsVersion, to: sessions.filter { $0.archived != true }) {
                values = applied
            } else {
                if result["delta"] != nil {
                    DuduLog.record("sessions.delta.refused", level: "warn")
                    parameters["known"] = nil
                    result = try await request("session.list", parameters)
                    guard currentGeneration == generation,
                          sessionsLoadID == loadID,
                          !Task.isCancelled else { return }
                }
                values = try await json.decode([SessionSummary].self, from: result["sessions"] ?? result)
            }
            guard currentGeneration == generation,
                  sessionsLoadID == loadID,
                  !Task.isCancelled else { return }
            installSessionList(values, answer: result)
        } catch is CancellationError {
            return
        } catch {
            if currentGeneration == generation,
               sessionsLoadID == loadID,
               !Task.isCancelled {
                sessionsError = safeMessage(for: error)
            }
        }
    }

    private func installSessionList(_ rows: [SessionSummary], answer: JSONValue) {
        let live = rows.filter { $0.archived != true }
        let previousArchive = sessions.filter { $0.archived == true }
        let liveIDs = Set(live.map(\.id))
        let split = answer["archived"]?.boolValue == false || answer["delta"] != nil
        if split, sessions.contains(where: { $0.archived != true && !liveIDs.contains($0.id) }) {
            archiveRevision &+= 1
        }
        let archive = split ? previousArchive.filter { !liveIDs.contains($0.id) } : rows.filter { $0.archived == true }
        let version = answer["version"]?.stringValue
        // Preserve the computer's ordering within each feed for the anchors in the next delta.
        let combined = live + archive
        let changed = sessions != combined || sessionsVersion != version
        if sessions != combined { sessions = combined }
        if !split || archive != previousArchive { archivedSessionsVersion = nil }
        sessionsVersion = version
        sessionsVersionEdits = sessionEdits
        sessionsError = nil
        if changed { scheduleConversationSave() }
    }

    private func applyPushedSessions(_ update: JSONValue, generation current: Int) async {
        guard status == .connected else { return }
        if let held = sessionsVersion, sessionsVersionEdits == sessionEdits, update["version"]?.stringValue == held { return }
        let version = sessionsVersion
        let edits = sessionEdits
        if sessionsLoadTask == nil, sessionsVersionEdits == edits, let version,
           update["version"]?.stringValue != nil, let delta = update["delta"],
           let rows = await appliedSessionDelta(delta, base: version, to: sessions.filter { $0.archived != true }),
           generation == current, sessionsLoadTask == nil, sessionEdits == edits, sessionsVersion == version {
            installSessionList(rows, answer: update)
            return
        }
        if generation == current { await refreshSessions(requiringNewRequest: true, quiet: true) }
    }

    func conversationRequest(
        _ method: String, parameters: [String: JSONValue] = [:], target: DraftTarget
    ) async throws -> JSONValue {
        guard activeComputer?.id == target.computerID, selectedSession?.id == target.sessionID,
              status == .connected else { throw DuduFailure.disconnected }
        let requestGeneration = generation
        let selection = sessionSelectionGeneration
        var params = parameters
        params["id"] = .string(target.sessionID)
        let result = try await request(method, params)
        guard requestGeneration == generation, selection == sessionSelectionGeneration,
              activeComputer?.id == target.computerID, selectedSession?.id == target.sessionID else {
            throw DuduFailure.switchedComputer
        }
        return result
    }

    private func conversationVideo<Value>(
        _ parameters: [String: JSONValue], target: DraftTarget,
        cleanup: (Value) async -> Void = { _ in },
        request: ([String: JSONValue]) async throws -> Value
    ) async throws -> Value {
        guard activeComputer?.id == target.computerID, selectedSession?.id == target.sessionID,
              status == .connected else { throw DuduFailure.disconnected }
        // Videos, and their covers, do not go through Relay either; the thumbnail shows its empty tile instead of asking.
        guard !isTextOnly else { throw DuduFailure.remote("FORBIDDEN") }
        let requestGeneration = generation
        let selection = sessionSelectionGeneration
        var params = parameters
        params["id"] = .string(target.sessionID)
        let result = try await request(params)
        guard requestGeneration == generation, selection == sessionSelectionGeneration,
              activeComputer?.id == target.computerID, selectedSession?.id == target.sessionID else {
            await cleanup(result)
            throw DuduFailure.switchedComputer
        }
        return result
    }

    func downloadConversationVideo(_ parameters: [String: JSONValue], target: DraftTarget) async throws -> URL {
        try await conversationVideo(parameters, target: target, cleanup: { await VideoPreviewStorage.shared.removeDownload($0) }) {
            try await client.downloadVideo($0)
        }
    }

    func openConversationVideo(_ parameters: [String: JSONValue], target: DraftTarget) async throws -> URL {
        try await conversationVideo(parameters, target: target) { try await client.videoStream($0) }
    }

    func conversationVideoCover(_ parameters: [String: JSONValue], key: ConversationVideoKey) async throws -> PreparedPhotoImage? {
        let imageKey = ConversationImageKey(target: key.target, attachmentID: "video-cover:\(key.attachmentID)")
        if let cached = try? await conversationImages.load(imageKey, fullSize: false) { return cached }
        guard canReadConversation else { throw DuduFailure.disconnected }
        let payload = try await conversationVideo(parameters, target: key.target) { try await client.videoCover($0) }
        try Task.checkCancellation()
        guard let payload else { return nil }
        return try await conversationImages.store(payload, for: imageKey, fullSize: false)
    }

    /// `beforeApply` runs once the page is in hand and before it is worked into the conversation: the history view uses it to wait until it is at rest.
    /// `willApply` runs in the same turn as `apply`, with nothing in between: the history view raises its flag there, so that no layout between the wait and the page can lower it.
    func loadEarlierHistory(target: DraftTarget, beforeApply: (() async -> Void)? = nil, willApply: (() -> Void)? = nil) async throws {
        guard target == selectedDraftTarget, historyLoadTarget != target, let before = earlierHistoryBoundary else { return }
        let identifier = UUID()
        historyLoadID = identifier
        historyLoadTarget = target
        let selection = sessionSelectionGeneration
        let connection = generation
        let watchID = currentWatchID
        defer {
            if historyLoadID == identifier {
                historyLoadID = nil
                historyLoadTarget = nil
            }
        }
        var params: [String: JSONValue] = ["beforeSeq": .number(before)]
        let through = transcript?.throughSeq
        if let through { params["throughSeq"] = .number(through) }
        if let watchID { params["watchId"] = .string(watchID) }
        let result = try await conversationRequest("session.page", parameters: params, target: target)
        let page = try await json.decode(ConversationPage.self, from: result)
        guard !Task.isCancelled, connection == generation, watchID == currentWatchID,
              selection == sessionSelectionGeneration, transcript != nil,
              activeComputer?.id == target.computerID, selectedSession?.id == target.sessionID else { return }
        guard let previous = page.transcript.beforeSeq, previous < before else { throw DuduFailure.protocolError }
        await beforeApply?()
        while true {
            guard transcript?.beforeSeq == before, (transcript?.throughSeq ?? -1) >= (through ?? -1) else { return }
            let revision = transcriptRevision
            let projection = await conversationProjector.project(
                current: transcript, incoming: page.transcript, currentRows: transcriptRows,
                isRunning: selectedSession?.status == "running", prepending: true,
                additionalMarkdown: questions.flatMap { $0.questions.compactMap(\.detail) } +
                    approvals.compactMap(\.detail),
                hidden: shownHidden
            )
            guard !Task.isCancelled, connection == generation, watchID == currentWatchID,
                  selection == sessionSelectionGeneration,
                  activeComputer?.id == target.computerID, selectedSession?.id == target.sessionID else { return }
            guard revision == transcriptRevision else { continue }
            willApply?()
            apply(projection)
            if requiredPreview?.isCovered(by: transcript) == true { requiredPreview = nil }
            DuduLog.record("chat.history.page", counts: [
                "itemCount": page.transcript.entries.count, "rowCount": transcriptRows.count,
                "hasMore": transcript?.hasMore == true ? 1 : 0, "awaitingPreview": isAwaitingPreview ? 1 : 0
            ])
            break
        }
        scheduleConversationSave()
    }

    func answerQuestions(_ batch: ConversationQuestions, answers: [ConversationAnswer], target: DraftTarget) async throws {
        guard batch.sessionId == target.sessionID, questions.contains(where: { $0.id == batch.id }) else {
            throw DuduFailure.remote("STALE_APPROVAL")
        }
        let encoded = try await json.encode(answers)
        _ = try await conversationRequest("question.answer", parameters: [
            "callId": .string(batch.id), "answers": encoded
        ], target: target)
        answeredQuestionIDs.insert(batch.id)
        questions.removeAll { $0.id == batch.id }
    }

    func searchSessions(_ query: String) async throws -> SessionSearchPage {
        let result = try await request("session.search", ["query": .string(query)])
        return try await json.decode(SessionSearchPage.self, from: result)
    }

    func refreshCatalog() async {
        if let catalogLoadTask {
            await catalogLoadTask.value
            return
        }
        let currentGeneration = generation
        let loadID = UUID()
        catalogLoadID = loadID
        isLoadingCatalog = true
        catalogError = nil
        let task = Task { @MainActor in
            await self.performCatalogLoad(generation: currentGeneration, loadID: loadID)
        }
        catalogLoadTask = task
        await task.value
    }

    func loadLibrary(_ section: String) async {
        let currentGeneration = generation
        let loadID = UUID()
        libraryLoadIDs[section] = loadID
        loadingLibrarySections.insert(section)
        libraryErrors[section] = nil
        defer {
            if libraryLoadIDs[section] == loadID {
                loadingLibrarySections.remove(section)
            }
        }
        do {
            let method: String
            let params: [String: JSONValue] = [:]
            switch section {
            case "plugins": method = "plugins.list"
            case "schedule": method = "schedule.list"
            default: throw DuduFailure.unsupportedRequest
            }
            let result = try await request(method, params)
            guard currentGeneration == generation, libraryLoadIDs[section] == loadID, !Task.isCancelled else { return }
            let entries = try await json.decode([LibraryEntry].self, from: result)
            guard currentGeneration == generation, libraryLoadIDs[section] == loadID, !Task.isCancelled else { return }
            switch section {
            case "plugins": plugins = entries
            case "schedule": schedules = entries
            default: break
            }
        } catch is CancellationError {
            return
        } catch {
            if currentGeneration == generation, libraryLoadIDs[section] == loadID, !Task.isCancelled {
                libraryErrors[section] = safeMessage(for: error)
            }
        }
    }

    @discardableResult
    func configure(
        modelId: String? = nil,
        permissionId: String? = nil,
        reasoningEffort: String? = nil,
        speedTier: String? = nil,
        agentPreset: String? = nil,
        onFailure: ((String) -> Void)? = nil
    ) async -> Bool {
        guard let selectedSession, pendingSessionConfiguration == nil else { return false }
        guard modelId != nil || permissionId != nil || reasoningEffort != nil || agentPreset != nil || speedTier != nil else { return false }
        let currentGeneration = generation
        let currentSelection = sessionSelectionGeneration
        let sessionId = selectedSession.id
        let speedModelId = currentCodexSpeed?.modelId
        let configuration = SessionConfiguration(
            modelId: modelId, permissionId: permissionId, reasoningEffort: reasoningEffort, agentPreset: agentPreset
        )
        pendingSessionConfiguration = configuration
        defer {
            if pendingSessionConfiguration?.id == configuration.id { pendingSessionConfiguration = nil }
        }
        var params: [String: JSONValue] = ["id": .string(sessionId)]
        if let modelId {
            params["modelId"] = .string(modelId)
            if isAssistantConversation, modelId == selectedModelId, reasoningEffort == nil, let effort = effectiveEffort {
                params["reasoningEffort"] = .string(effort)
            }
        }
        if let permissionId { params["permissionId"] = .string(permissionId) }
        if let reasoningEffort { params["reasoningEffort"] = .string(reasoningEffort) }
        if let agentPreset { params["agentPreset"] = .string(agentPreset) }
        do {
            if let speedTier {
                guard let speedModelId, let speed = currentCodexSpeed,
                      speedTier == "standard" || speed.tiers.contains(speedTier) else { return false }
                _ = try await request("session.codexSpeed", ["id": .string(sessionId),
                    "modelId": .string(speedModelId), "tier": .string(speedTier)])
            } else {
                _ = try await request("session.configure", params)
            }
            guard currentGeneration == generation,
                  currentSelection == sessionSelectionGeneration,
                  self.selectedSession?.id == sessionId else { return false }
            if let modelId {
                let preserveEffort = isAssistantConversation && modelId == selectedModelId
                selectedModelId = modelId
                // A new model starts at its own default level.
                if !preserveEffort { selectedEffort = models.first { $0.id == modelId }?.defaultEffort }
            }
            if let speedTier, currentCodexSpeed?.modelId == speedModelId { codexSpeed?.tier = speedTier }
            if let reasoningEffort { selectedEffort = reasoningEffort }
            if let permissionId { selectedPermissionId = permissionId }
            if let agentPreset { selectedPresetId = agentPreset }
            error = nil
            scheduleConversationSave()
            await refreshSessionWatch(sessionID: sessionId, generation: currentGeneration, selection: currentSelection)
            return currentGeneration == generation && currentSelection == sessionSelectionGeneration
                && self.selectedSession?.id == sessionId
        } catch {
            if currentGeneration == generation,
               currentSelection == sessionSelectionGeneration,
               self.selectedSession?.id == sessionId {
                let message = featureMessage(for: error)
                if let onFailure { onFailure(message) }
                else { self.error = message }
            }
            return false
        }
    }

    private func refusesRelayRequest(_ method: String, _ params: [String: JSONValue]) -> Bool {
        guard isTextOnly else { return false }
        switch method {
        case "session.file", "file.upload":
            return true
        case "session.attachment", "assistant.reply.image":
            return !allowsImages || params["kind"]?.stringValue == "video"
        case "session.send", "assistant.forward", "issue.create":
            let attachments = params["attachments"]?.arrayValue ?? []
            return (method == "assistant.forward" && params["files"]?.arrayValue?.isEmpty == false)
                || attachments.contains { !allowsImages || $0["receiptId"] != nil }
        default:
            return method.hasPrefix("web.")
        }
    }

    func request(
        _ method: String,
        _ params: [String: JSONValue] = [:],
        timeoutSeconds: UInt64 = 30
    ) async throws -> JSONValue {
        guard status == .connected else { throw DuduFailure.disconnected }
        if refusesRelayRequest(method, params) {
            throw DuduFailure.remote("FORBIDDEN")
        }
        let currentGeneration = generation
        let value = try await client.request(method, params: params, timeoutSeconds: timeoutSeconds)
        guard currentGeneration == generation, status == .connected else {
            throw DuduFailure.switchedComputer
        }
        return value
    }

    private func useNativeConfig(_ supported: Bool) {
        supportsNativeConfig = supported
        if !supported { configStatuses = nil }
    }

    func restoreStatuses() async {
        guard let computer = activeComputer?.id, configStatuses == nil,
              status != .connected || supportsNativeConfig,
              let statuses = await configCache.cached(computer: computer),
              computer == activeComputer?.id, configStatuses == nil,
              status != .connected || supportsNativeConfig else { return }
        configStatuses = statuses
    }

    private func refreshStatuses() async {
        guard supportsNativeConfig, let computer = activeComputer?.id else { return }
        let connection = generation
        do {
            let statuses = try await ReadRecovery.read(while: { connection == generation && status == .connected && isForeground }) {
                try await configCache.read(computer: computer) { known in
                    guard connection == self.generation, computer == self.activeComputer?.id else { throw DuduFailure.switchedComputer }
                    return try await self.request("config.get", known.map { ["v": .string($0)] } ?? [:])
                }
            }
            if connection == generation, !Task.isCancelled, configStatuses != statuses { configStatuses = statuses }
        } catch is CancellationError { } catch {
            if connection == generation, !Task.isCancelled { DuduLog.networkFailure("config.statuses.fail", error: error) }
        }
    }

    func confirmBoardCursor(_ cursor: String, connection: Int) async {
        guard connection == generation, supportsBoardSync else { return }
        await client.confirmBoardCursor(cursor, generation: connection)
    }

    func reconnect(automatically: Bool = false) async {
        guard status != .connecting else { return }
        let reconnectLifecycle = lifecycleGeneration
        let reconnectGeneration = nextGeneration()
        status = .connecting
        connectionFailure = nil
        await client.disconnect(throughGeneration: reconnectGeneration)
        guard isForeground, reconnectLifecycle == lifecycleGeneration else { return }
        await start(activating: false, reportsFailure: !automatically)
    }

    private func networkPathChanged() {
        networkChangeTask?.cancel()
        guard isForeground, activeComputer != nil else { return }
        networkChangeTask = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
            // Only the debounce is cancellable by another callback. Cancelling this
            // task after connect begins aborts probes and produces a false failure.
            guard let self else { return }
            self.networkChangeTask = nil
            guard self.isForeground, self.status != .connecting else { return }
            DuduLog.record("network.path.changed")
            await self.reconnect(automatically: true)
        }
    }

    func suspend() {
        persistConversation()
        isForeground = false
        lifecycleGeneration &+= 1
        reconnectTask?.cancel()
        reconnectTask = nil
        networkChangeTask?.cancel()
        networkChangeTask = nil
        let suspendedGeneration = nextGeneration()
        sessionSelectionGeneration &+= 1
        refreshSubmissionPresentation()
        isRespondingApprovals = []
        status = .disconnected
        Task { await client.disconnect(throughGeneration: suspendedGeneration) }
        DuduLog.record("network.suspend", state: "disconnected")
    }

    private func connectSaved(
        _ computer: Computer,
        generation currentGeneration: Int,
        lifecycle: String
    ) async throws {
        let endpoint = try ConnectionEndpoint.saved(computer)
        if let savedId = computer.computerId,
           let qrId = endpoint.computerId,
           savedId != qrId {
            throw DuduFailure.identityMismatch
        }
        let expectedId = computer.computerId ?? endpoint.computerId
        await restoreConversation(for: computer, generation: currentGeneration)
        guard currentGeneration == generation else { throw DuduFailure.switchedComputer }
        isRestoring = false
        let ready = try await client.connect(
            endpoint: endpoint,
            expectedComputerId: expectedId,
            generation: currentGeneration,
            onEvent: { [weak self] event in
                await self?.consume(event, generation: currentGeneration)
            },
            onDisconnect: { [weak self] in
                await self?.handleDisconnect(generation: currentGeneration)
            }
        )
        guard currentGeneration == generation else { throw DuduFailure.switchedComputer }
        let library: ComputerLibrary
        let resolved = await client.resolvedEndpoint() ?? endpoint
        do {
            library = try await repository.activateAuthenticated(localId: computer.id, readyId: ready.id, endpoint: resolved)
        } catch {
            await client.disconnect(throughGeneration: currentGeneration)
            throw error
        }
        guard currentGeneration == generation else {
            await client.disconnect(throughGeneration: currentGeneration)
            throw DuduFailure.switchedComputer
        }
        apply(library)
        // Before the status says connected: whatever starts asking for pictures at that moment already knows.
        isTextOnly = resolved.textOnly
        relayImages = resolved.relayImages
        let listUpdates = await client.supportsListUpdates()
        let boardSync = await client.supportsBoardSync()
        let nativeConfig = await client.supportsNativeConfig()
        let conversationSync = await client.supportsConversationSync()
        guard currentGeneration == generation else { throw DuduFailure.switchedComputer }
        supportsListUpdates = listUpdates
        supportsBoardSync = boardSync
        useNativeConfig(nativeConfig)
        supportsConversationSync = conversationSync
        status = .connected
        resumeOutbox()
        connectionFailure = nil
        error = nil
        showsConnectionGuide = false
        reconnectAttempt = 0
        reconnectTask?.cancel()
        reconnectTask = nil
        DuduLog.record(
            "computer.\(lifecycle).ready",
            counts: ["computerCount": computers.count],
            state: "connected"
        )
    }

    private func restore(_ computer: Computer, generation currentGeneration: Int) async {
        guard currentGeneration == generation else { return }
        resetForegroundFailureNotice()
        status = .connecting
        connectionFailure = nil
        DuduLog.record("computer.restore.begin", state: "connecting")
        do {
            try await connectSaved(computer, generation: currentGeneration, lifecycle: "restore")
            DuduLog.record("computer.restore.ready", state: "connected")
        } catch {
            guard currentGeneration == generation else { return }
            status = .disconnected
            if error is CancellationError {
                DuduLog.record("computer.restore.cancelled", state: "disconnected")
                scheduleReconnect(generation: currentGeneration)
                return
            }
            connectionFailure = safeFailure(for: error)
            if !safeFailure(for: error).shouldRetryConnection {
                self.error = safeMessage(for: error)
            }
            showsConnectionGuide = needsConnectionGuide
            DuduLog.record(
                "computer.restore.fail",
                level: "warn",
                state: "disconnected",
                code: safeFailure(for: error).logCode
            )
            scheduleReconnect(generation: currentGeneration, after: safeFailure(for: error))
        }
    }

    private func loadInitialData(generation currentGeneration: Int) async {
        guard currentGeneration == generation else { return }
        Task { await refreshStatuses() }
        if supportsBoardSync {
            async let navigation: Void = refreshNavigation()
            if !isChoosingWorkspace, conversationIsOpen || !supportsConversationSync, let selectedSession {
                await selectSession(selectedSession)
            }
            await navigation
            return
        }
        let initialSelection = sessionSelectionGeneration
        async let workspaceLoad: Void = loadWorkspaces(generation: currentGeneration)
        async let catalogLoad: Void = refreshCatalog()
        async let navigationLoad: Void = refreshNavigation()
        async let sessionListLoad: Void = refreshSessions()
        var openedSessionID: String?
        // Resume live history before a slow sidebar refresh can leave accepted messages invisible.
        if !isChoosingWorkspace, let selectedSession {
            openedSessionID = selectedSession.id
            await selectSession(selectedSession)
        }
        await sessionListLoad
        guard currentGeneration == generation else { return }
        if initialSelection == sessionSelectionGeneration, !isChoosingWorkspace,
           let target = selectedSession?.subagent != nil ? selectedSession
                : sessions.first(where: { $0.id == selectedSession?.id }) ?? selectedSession ?? sessions.first {
            openedSessionID = target.id
            await selectSession(target)
        }
        guard currentGeneration == generation else { return }
        if sessionSelectionGeneration == initialSelection &+ 1,
           let openedSessionID, unavailableSessionID == openedSessionID, sessionsError == nil {
            if let replacement = sessions.first(where: { $0.id != openedSessionID }) {
                await selectSession(replacement)
            } else {
                beginNewTask()
            }
        }

        _ = await (workspaceLoad, catalogLoad, navigationLoad)
    }

    /// The entries DSH shows, from the plugin. A plugin without `navigation.get` leaves the lists empty
    /// (the app never lists DSH's features itself), and a failed read keeps the last good copy. The version of the list this phone holds goes with the request (`known`): a plugin
    /// that has the same list still answers `unchanged` and the list is kept, instead of being sent again (the sidebar and the settings ask each time they open). A plugin
    /// that does not know `navigation.version` ignores `known` and sends the list, as it always did.
    func refreshNavigation() async {
        let currentGeneration = generation
        guard status == .connected else { return }
        do {
            let held = navigation.version
            let value = try await request("navigation.get", held.map { ["known": .string($0)] } ?? [:])
            if value["unchanged"]?.boolValue == true {
                // Nothing to apply: what this phone holds is the plugin's list. (If another read replaced the list meanwhile, the answer is for the older version and is dropped.)
                guard currentGeneration == generation, navigation.version == held else {
                    DuduLog.record("navigation.dropped", state: "unchanged")
                    return
                }
                DuduLog.record("navigation.kept", counts: ["itemCount": navigation.sidebar.count])
                navigationAvailability = navigation.available ? .ready : .waiting
                return
            }
            let catalog = try await json.decode(NavigationCatalog.self, from: value)
            guard currentGeneration == generation else {
                DuduLog.record("navigation.dropped", state: "generation")
                return
            }
            if navigation != catalog { navigation = catalog }
            DuduLog.record("navigation.applied", counts: ["itemCount": catalog.sidebar.count])
            navigationAvailability = catalog.available ? .ready : .waiting
            if navigationAnswer != value {
                navigationAnswer = value
                scheduleConversationSave()
            }
        } catch {
            guard currentGeneration == generation else { return }
            if case let .remote(code) = safeFailure(for: error), ["UNSUPPORTED", "METHOD_NOT_ALLOWED"].contains(code) {
                navigationAvailability = .unsupported
            }
            DuduLog.networkFailure("navigation.load.fail", error: error)
        }
    }

    /// What the lists show: exactly what DSH reported.
    var activeNavigation: NavigationCatalog { navigation }

    /// Workspaces, as DSH lists them (names, paths and their order).
    func refreshWorkspaces() async {
        await loadWorkspaces(generation: generation)
    }

    /// Rename a workspace on the desktop; true when DSH accepted the new name.
    @discardableResult
    func renameWorkspace(_ id: String, to title: String) async -> Bool {
        let currentGeneration = generation
        let name = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return false }
        do {
            _ = try await request("workspace.rename", ["id": .string(id), "title": .string(name)])
            guard currentGeneration == generation else { return false }
            await refreshWorkspaces()
            await refreshSessions()
            return true
        } catch {
            if currentGeneration == generation { self.error = featureMessage(for: error) }
            return false
        }
    }

    /// Remove a workspace's registration. The directory and its conversations stay, under "未分组".
    @discardableResult
    func deleteWorkspace(_ id: String) async -> Bool {
        let currentGeneration = generation
        do {
            _ = try await request("workspace.delete", ["id": .string(id)])
            guard currentGeneration == generation else { return false }
            await refreshWorkspaces()
            await refreshSessions()
            return true
        } catch {
            if currentGeneration == generation { self.error = featureMessage(for: error) }
            return false
        }
    }

    /// Bring an archived conversation back; DSH does not open an archived one.
    @discardableResult
    func unarchiveSession(_ id: String) async -> Bool {
        let currentGeneration = generation
        do {
            _ = try await request("session.unarchive", ["id": .string(id)])
            guard currentGeneration == generation else { return false }
            markSession(id, archived: false)
            await refreshSessions()
            return true
        } catch {
            if currentGeneration == generation { self.error = featureMessage(for: error) }
            return false
        }
    }

    /// Rename a conversation on the desktop; true when DSH accepted the new title.
    @discardableResult
    func renameSession(_ id: String, to title: String) async -> Bool {
        let name = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return false }
        return await changeSession("session.rename", ["id": .string(id), "title": .string(name)])
    }

    /// Pin a conversation to the top of its workspace, or take it off the top again.
    @discardableResult
    func setSessionPinned(_ id: String, _ pinned: Bool) async -> Bool {
        await changeSession("session.pin", ["id": .string(id), "pinned": .bool(pinned)])
    }

    /// Archive a conversation. DSH never deletes one; an archived conversation stays recoverable.
    @discardableResult
    func archiveSession(_ id: String) async -> Bool {
        await changeSession("session.archive", ["id": .string(id)]) { self.markSession(id, archived: true) }
    }

    /// One change to a conversation on the desktop, then the list as DSH now has it.
    private func changeSession(_ method: String, _ params: [String: JSONValue], afterwards: (() -> Void)? = nil) async -> Bool {
        let currentGeneration = generation
        do {
            _ = try await request(method, params)
            guard currentGeneration == generation else { return false }
            afterwards?()
            await refreshSessions()
            return true
        } catch {
            if currentGeneration == generation { self.error = featureMessage(for: error) }
            return false
        }
    }

    private func loadWorkspaces(generation currentGeneration: Int) async {
        do {
            let workspaceResult = try await request("workspace.list")
            let nextWorkspaces = try await json.decode([WorkspaceSummary].self, from: workspaceResult)
            guard currentGeneration == generation else { return }
            workspaces = nextWorkspaces
            scheduleConversationSave()
        } catch {
            if currentGeneration == generation, !Task.isCancelled { self.error = safeMessage(for: error) }
        }
    }

    private func performCatalogLoad(generation currentGeneration: Int, loadID: UUID) async {
        defer {
            if catalogLoadID == loadID {
                catalogLoadID = nil
                catalogLoadTask = nil
                isLoadingCatalog = false
            }
        }
        guard currentGeneration == generation else { return }
        do {
            // Asked again each time a conversation opens. A computer that knows `catalog.version` answers "unchanged" while the catalog held is its own; an older one sends it whole, as before.
            var parameters: [String: JSONValue] = [:]
            if let catalogVersion, !models.isEmpty { parameters["known"] = .string(catalogVersion) }
            let catalogResult = try await request("catalog.get", parameters)
            guard currentGeneration == generation,
                  catalogLoadID == loadID,
                  !Task.isCancelled else { return }
            if catalogResult["unchanged"]?.boolValue == true, !models.isEmpty {
                catalogError = nil
                return
            }
            let catalog = try await json.decode(CatalogResult.self, from: catalogResult)
            guard currentGeneration == generation,
                  catalogLoadID == loadID,
                  !Task.isCancelled else { return }
            catalogVersion = catalogResult["version"]?.stringValue
            models = catalog.models
            providers = catalog.providers ?? []
            permissions = catalog.permissions.map(PermissionLabels.localized)
            presets = catalog.presets ?? []
            catalogError = nil
            scheduleConversationSave()
        } catch is CancellationError {
            return
        } catch {
            if currentGeneration == generation,
               catalogLoadID == loadID,
               !Task.isCancelled {
                catalogError = safeMessage(for: error)
            }
        }
    }

    private func consume(_ event: JSONValue, generation eventGeneration: Int) async {
        guard eventGeneration == generation, event["type"]?.stringValue == "event" else { return }
        let topic = event["topic"]?.stringValue
        let updates = event["params"]?["updates"]
        if topic == "config.changed", supportsNativeConfig {
            configCache.invalidate()
            Task { await refreshStatuses() }
            return
        }
        if topic == "board.sync", supportsBoardSync {
            boardChanges.send(event["params"])
            return
        }
        if topic == "board.changed", !supportsBoardSync {
            boardPushGeneration = eventGeneration
            boardChanges.send(updates?["board"])
        }
        if topic == "board.changed" || topic == "sessions.changed" {
            if let update = updates?["sessions"] { await applyPushedSessions(update, generation: eventGeneration) }
            return
        }
        if topic == "inbox.changed" {
            if let updates { inboxChanges.send(updates) }
            return
        }
        if event["topic"]?.stringValue == "routes.changed" {
            if status == .connected, let params = event["params"],
               let active = activeComputer,
               let readyID = active.computerId,
               var endpoint = try? ConnectionEndpoint.saved(active),
               let payload = try? await json.decode(SyncedRoutesPayload.self, from: params),
               eventGeneration == generation,
               (try? endpoint.syncRoutes(from: payload.addresses, relayHostID: payload.relay?.hostId, relayEnabled: payload.relayEnabled)) != nil,
               let library = try? await repository.activateAuthenticated(localId: active.id, readyId: readyID, endpoint: endpoint),
               eventGeneration == generation {
                apply(library)
            }
            return
        }
        if event["topic"]?.stringValue == "navigation.changed" {
            do {
                guard let params = event["params"] else { throw DuduFailure.protocolError }
                let catalog = try await json.decode(NavigationCatalog.self, from: params)
                guard eventGeneration == generation else { return }
                navigation = catalog
                navigationAnswer = params
                scheduleConversationSave()
                navigationAvailability = catalog.available ? .ready : .waiting
            } catch {
                DuduLog.networkFailure("navigation.event.decode.fail", error: DuduFailure.protocolError)
                await handleDisconnect(generation: eventGeneration, failure: .protocolError)
            }
            return
        }
        guard let topic = event["topic"]?.stringValue,
              ["session.snapshot", "session.sync", "session.watch.failed"].contains(topic),
              let watchID = currentWatchID else { return }
        if topic == "session.sync" {
            guard let cursor = conversationCursor, event["params"]?["syncBase"]?.stringValue == cursor else { return }
            if event["params"]?["reset"]?.boolValue == true {
                if let sessionID = selectedSession?.id {
                    await refreshSessionWatch(sessionID: sessionID, generation: eventGeneration, selection: sessionSelectionGeneration)
                }
                return
            }
        }
        guard let params = event["params"], let eventWatchID = params["watchId"]?.stringValue else {
            DuduLog.networkFailure("session.event.decode.fail", error: DuduFailure.protocolError)
            await handleDisconnect(generation: eventGeneration, failure: .protocolError)
            return
        }
        guard eventWatchID == watchID else { return }
        if topic == "session.watch.failed" {
            let failure = DuduFailure.remoteCode(params["code"]?.stringValue)
            DuduLog.networkFailure("session.watch.fail", error: failure)
            // The computer said so on the connection, so the connection works: only this conversation is opened again, quietly (2026-12-14).
            guard eventGeneration == generation, let sessionID = selectedSession?.id else { return }
            if case .remote("NOT_FOUND") = failure { unavailableSessionID = sessionID }
            currentWatchID = nil
            conversationCursor = nil
            scheduleWatchRetry(sessionID: sessionID, generation: eventGeneration, selection: sessionSelectionGeneration)
            return
        }
        let currentSelection = sessionSelectionGeneration
        let detail: SessionDetail
        do {
            detail = try await json.decode(SessionDetail.self, from: params)
        } catch {
            guard eventGeneration == generation, currentSelection == sessionSelectionGeneration,
                  currentWatchID == watchID else { return }
            DuduLog.networkFailure("session.event.decode.fail", error: DuduFailure.protocolError)
            await handleDisconnect(generation: eventGeneration, failure: .protocolError)
            return
        }
        guard eventGeneration == generation,
              currentSelection == sessionSelectionGeneration, currentWatchID == watchID else { return }
        guard detail.session.id == selectedSession?.id else {
            DuduLog.networkFailure("session.event.identity.fail", error: DuduFailure.protocolError)
            await handleDisconnect(generation: eventGeneration, failure: .protocolError)
            return
        }
        snapshotVersion &+= 1
        await apply(detail, watched: true)
    }

    private func handleDisconnect(generation eventGeneration: Int, failure: DuduFailure = .disconnected) async {
        guard eventGeneration == generation else { return }
        let disconnectedGeneration = nextGeneration()
        status = .disconnected
        refreshSubmissionPresentation()
        updatingQueueItemID = nil
        isRespondingApprovals = []
        connectionFailure = failure
        if !failure.shouldRetryConnection { error = failure.localizedDescription }
        showsConnectionGuide = needsConnectionGuide
        scheduleReconnect(generation: disconnectedGeneration, after: failure)
        await client.disconnect(throughGeneration: disconnectedGeneration)
    }

    private func apply(_ library: ComputerLibrary) {
        computers = library.computers.sorted { $0.lastUsedAt > $1.lastUsedAt }
        activeComputer = computers.first { $0.id == library.activeId }
        if !computers.isEmpty { failedPairing = nil }
    }

    private func apply(_ detail: SessionDetail, watched: Bool = false, openTrace: BoardOpenTrace? = nil) async {
        let preparationStartedAt = ProcessInfo.processInfo.systemUptime
        detailApplicationRevision &+= 1
        let application = detailApplicationRevision
        let selection = sessionSelectionGeneration
        let connection = generation
        let watchID = currentWatchID
        var prepared: ConversationProjection
        while true {
            let revision = transcriptRevision
            prepared = await conversationProjector.project(
                current: transcript, incoming: detail.transcript, currentRows: transcriptRows,
                isRunning: detail.session.status == "running", messages: detail.messages,
                additionalMarkdown: detail.questions.flatMap { $0.questions.compactMap(\.detail) } +
                    detail.approvals.compactMap(\.detail),
                hidden: detail.session.isAssistant == true ? hiddenSeqs : []
            )
            guard application == detailApplicationRevision, selection == sessionSelectionGeneration,
                  connection == generation, watchID == currentWatchID else { return }
            if revision == transcriptRevision { break }
        }
        let commitStartedAt = ProcessInfo.processInfo.systemUptime
        if selectedSession != detail.session {
            sessionSource = "detail"
            selectedSession = detail.session
        }
        if loadedConversationTarget != selectedDraftTarget { loadedConversationTarget = selectedDraftTarget }
        if messages != detail.messages {
            messages = detail.messages
            contentRevision &+= 1
        }
        apply(prepared)
        readPositionSessionID = detail.session.id
        if sessionReadPosition != detail.readPosition { sessionReadPosition = detail.readPosition }
        if let state = detail.session.sessionState, let position = detail.readPosition,
           let computer = activeComputer?.id {
            watchedSessionActivity.send(WatchedSessionActivity(
                target: DraftTarget(computerID: computer, sessionID: detail.session.id),
                connection: connection, seq: position.seq, state: state, asleep: detail.session.deepSleep == true
            ))
        }
        if goal != detail.goal { goal = detail.goal }
        if handoffPending != detail.handoffPending { handoffPending = detail.handoffPending }
        let tasks = detail.todos ?? []
        if todos != tasks { todos = tasks }
        if queuedMessages != detail.queuedMessages {
            queuedMessages = detail.queuedMessages
            queueRevision &+= 1
        }
        canceledRequestIds = Set(detail.canceledRequestIds)
        let observed = observedSubmissionIds
        observedSendingSubmissionIDs.formUnion(observed.intersection(sendingSubmissionIDs))
        if !observedSendingSubmissionIDs.isEmpty { resumeSendConnectionWaiters() }
        if let target = selectedDraftTarget, let submissions = submissionsByTarget[target],
           submissions.contains(where: { observed.contains($0.requestId) }) {
            setSubmissions(submissions.filter { !observed.contains($0.requestId) }, for: target)
        }
        if planMode != detail.planMode { planMode = detail.planMode }
        if selectedModelId != detail.modelId { selectedModelId = detail.modelId }
        if codexSpeed != detail.codexSpeed { codexSpeed = detail.codexSpeed }
        if selectedEffort != detail.reasoningEffort { selectedEffort = detail.reasoningEffort }
        if selectedPermissionId != detail.permissionId { selectedPermissionId = detail.permissionId }
        if selectedPresetId != detail.agentPreset { selectedPresetId = detail.agentPreset }
        if context != detail.context { context = detail.context }
        if trace != detail.trace { trace = detail.trace }
        if team != detail.team { team = detail.team }
        answeredApprovalIDs.formIntersection(Set(detail.approvals.map(\.id)))
        let pendingApprovals = detail.approvals.filter { !answeredApprovalIDs.contains($0.id) }
        if approvals != pendingApprovals { approvals = pendingApprovals }
        answeredQuestionIDs.formIntersection(Set(detail.questions.map(\.id)))
        let pendingQuestions = detail.questions.filter { !answeredQuestionIDs.contains($0.id) }
        if questions != pendingQuestions { questions = pendingQuestions }
        if let index = sessions.firstIndex(where: { $0.id == detail.session.id }),
           sessions[index] != detail.session {
            patchingSessionsFromTheComputer { sessions[index] = detail.session }
        }
        scheduleConversationSave()
        let completedAt = ProcessInfo.processInfo.systemUptime
        // Bound live-update sampling separately from the two snapshots of a board press.
        if openTrace != nil || completedAt - lastConversationMetricsAt >= 10 {
            lastConversationMetricsAt = completedAt
            let source = watched ? "watch" : "cache"
            DuduLog.record(
                "chat.snapshot.prepare", requestId: openTrace?.id.uuidString,
                elapsedMs: (commitStartedAt - preparationStartedAt) * 1_000,
                counts: ["messageCount": transcriptRows.count + messages.count,
                         "hasMore": transcript?.hasMore == true ? 1 : 0, "awaitingPreview": isAwaitingPreview ? 1 : 0], state: source
            )
            DuduLog.record(
                "chat.snapshot.apply", requestId: openTrace?.id.uuidString,
                elapsedMs: (completedAt - commitStartedAt) * 1_000, state: source
            )
        }
        if watched {
            if requiredPreview?.entries.isEmpty != false || requiredPreview?.isCovered(by: transcript) == true {
                requiredPreview = nil
            }
            if let cursor = detail.conversationCursor {
                conversationCursor = cursor
                await client.confirmConversationCursor(cursor, generation: connection)
            }
        }
    }

    /// Called only by an uncovered history after its latest rendered content is visible.
    func acknowledgeVisibleConversation(_ position: SessionReadPosition, target: DraftTarget) async {
        guard isForeground, canReadConversation, activeComputer?.id == target.computerID,
              selectedSession?.id == target.sessionID, readPositionSessionID == target.sessionID,
              let currentPosition = sessionReadPosition, currentPosition.seq == position.seq,
              position.stream == nil || position.stream == currentPosition.stream,
              let watchID = currentWatchID else { return }
        if lastAcknowledgedRead?.target == target, lastAcknowledgedRead?.position == position { return }
        let visit = readVisitID
        guard pendingReads[visit] != position else { return }
        pendingReads[visit] = position
        defer { if pendingReads[visit] == position { pendingReads.removeValue(forKey: visit) } }
        let selection = sessionSelectionGeneration
        let connection = generation
        var feedback = VisibleSessionRead(id: UUID(), target: target, connection: connection, seq: position.seq, phase: .pending)
        visibleSessionReads.send(feedback)
        do {
            let stream = position.stream.map {
                JSONValue.object(["turn": .number(Double($0.turn)), "step": .number(Double($0.step)), "digest": .string($0.digest)])
            }
            var value: [String: JSONValue] = ["seq": .number(Double(position.seq))]
            if let stream { value["stream"] = stream }
            let result = try await request("session.read", [
                "id": .string(target.sessionID), "watchId": .string(watchID), "position": .object(value)
            ])
            feedback.phase = .saved
            visibleSessionReads.send(feedback)
            guard visit == readVisitID, selection == sessionSelectionGeneration, watchID == currentWatchID,
                  connection == generation, activeComputer?.id == target.computerID,
                  sessionReadPosition == currentPosition else { return }
            lastAcknowledgedRead = (target, position)
            if let raw = result.objectValue?["sessionState"]?.stringValue,
               let state = SessionActivityState(rawValue: raw) {
                selectedSession?.sessionState = state
                if let index = sessions.firstIndex(where: { $0.id == target.sessionID }) {
                    patchingSessionsFromTheComputer { sessions[index].sessionState = state }
                }
                watchedSessionActivity.send(WatchedSessionActivity(
                    target: target, connection: connection, seq: position.seq,
                    state: state, asleep: selectedSession?.deepSleep == true
                ))
            }
        } catch {
            feedback.phase = .failed
            visibleSessionReads.send(feedback)
            DuduLog.networkFailure("session.read.fail", error: error)
        }
    }

    private func apply(_ projection: ConversationProjection) {
        if conversationMarkdown !== projection.markdown { conversationMarkdown = projection.markdown }
        if projection.transcriptChanged {
            transcript = projection.transcript
            transcriptRevision &+= 1
        }
        transcriptTimeSeparators = projection.timeSeparators
        if projection.rowsChanged {
            transcriptRows = projection.rows
            contentRevision &+= 1
        }
    }

    private var observedSubmissionIds: Set<String> {
        canceledRequestIds
            .union((transcript?.entries ?? []).filter { $0.type == "user" }.compactMap(\.requestId))
            .union((transcript?.pendingInputs ?? []).compactMap(\.requestId))
            .union(queuedMessages.compactMap(\.requestId))
    }

    private var needsConnectionGuide: Bool {
        selectedSession == nil && !isChoosingWorkspace
            && (activeComputer == nil || connectionFailure?.shouldRetryConnection == false)
    }

    private func restoreConversation(for computer: Computer?, generation currentGeneration: Int) async {
        guard let computer, currentGeneration == generation,
              conversationComputerID != computer.id else { return }
        if conversationComputerID != nil { clearConversation() }
        await conversationWriteTask?.value
        guard currentGeneration == generation else { return }
        let snapshot: ConversationSnapshot?
        do {
            snapshot = try await conversationStorage.load(for: computer.id)
        } catch {
            snapshot = nil
            DuduLog.networkFailure("conversation.cache.restore.fail", error: error)
        }
        guard currentGeneration == generation else { return }
        activeComputer = computer
        conversationComputerID = computer.id
        guard let snapshot, snapshot.computerID == computer.id, snapshot.version == 1 else { return }
        // DSH's entries the computer sent last time: the sidebar has them as soon as the App starts, without a network, and the first read asks whether they changed.
        var cachedNavigation: NavigationCatalog?
        if let cached = snapshot.navigation { cachedNavigation = try? await json.decode(NavigationCatalog.self, from: cached) }
        guard currentGeneration == generation else { return }
        isApplyingConversationCache = true
        defer { isApplyingConversationCache = false }
        sessions = snapshot.sessions
        inboxPages = snapshot.inboxPages ?? [:]
        // The list is the one the computer sent when this version was kept, so the first read can ask whether it changed instead of reading all of it again.
        sessionsVersion = snapshot.sessionsVersion
        sessionsVersionEdits = snapshot.sessionsVersion == nil ? -1 : sessionEdits
        archivedSessionsVersion = snapshot.archivedSessionsVersion
        if let cachedNavigation {
            navigation = cachedNavigation
            navigationAnswer = snapshot.navigation
            navigationAvailability = cachedNavigation.available ? .ready : .waiting
        }
        workspaces = snapshot.workspaces
        models = snapshot.models
        providers = snapshot.providers ?? []
        permissions = snapshot.permissions.map(PermissionLabels.localized)
        presets = snapshot.presets
        messageDrafts = messageDrafts.filter { $0.key.computerID != computer.id }
        for (sessionID, text) in snapshot.drafts {
            messageDrafts[DraftTarget(computerID: computer.id, sessionID: sessionID)] = text
        }
        isChoosingWorkspace = snapshot.isChoosingWorkspace
        recentConversationDetails = Array((snapshot.recentDetails ?? []).prefix(12)).map { detail in
            var safe = detail
            safe.approvals = []
            safe.questions = []
            return safe
        }
        if !snapshot.isChoosingWorkspace, var detail = snapshot.detail {
            detail.approvals = []
            detail.questions = []
            await apply(detail)
        } else {
            if !snapshot.isChoosingWorkspace {
                sessionSource = "cache"
                selectedSession = snapshot.selection
            }
            selectedPresetId = snapshot.selectedPresetID
        }
        DuduLog.record(
            "conversation.cache.restore",
            counts: ["messageCount": transcript == nil ? messages.count : transcriptRows.count]
        )
    }

    private func scheduleConversationSave() {
        guard !isApplyingConversationCache, conversationComputerID != nil else { return }
        conversationSaveTask?.cancel()
        conversationSaveTask = Task { [weak self] in
            do {
                try await Task.sleep(nanoseconds: 350_000_000)
            } catch {
                return
            }
            self?.persistConversation()
        }
    }

    private func persistConversation() {
        conversationSaveTask?.cancel()
        conversationSaveTask = nil
        guard !isApplyingConversationCache, let computerID = conversationComputerID,
              computerID == activeComputer?.id else { return }
        let detail = currentConversationDetail
        rememberCurrentConversation()
        // Only what is still being written: a message that left the box is in the outbox, never in a draft (owner, 2026-12-15).
        let drafts = Dictionary(uniqueKeysWithValues: messageDrafts.compactMap { target, text in
            target.computerID == computerID ? (target.sessionID, text) : nil
        })
        let snapshot = ConversationSnapshot(
            computerID: computerID, sessions: sessions, workspaces: workspaces, detail: detail,
            isChoosingWorkspace: isChoosingWorkspace, drafts: drafts,
            models: models, permissions: permissions, presets: presets, selectedPresetID: selectedPresetId,
            providers: providers,
            recentDetails: recentConversationDetails.filter { $0.session.id != detail?.session.id },
            selection: selectedSession,
            // The version belongs to the list as the computer sent it: once the list was edited here it is no longer that list.
            sessionsVersion: sessionsVersionEdits == sessionEdits ? sessionsVersion : nil,
            navigation: navigationAnswer,
            archivedSessionsVersion: archivedSessionsVersion,
            inboxPages: inboxPages.isEmpty ? nil : inboxPages
        )
        let precedingWrite = conversationWriteTask
        let storage = conversationStorage
        conversationWriteTask = Task {
            await precedingWrite?.value
            do {
                try await storage.save(snapshot)
            } catch {
                DuduLog.networkFailure("conversation.cache.save.fail", error: error)
            }
        }
    }

    private var currentConversationDetail: SessionDetail? {
        guard loadedConversationTarget != nil, loadedConversationTarget == selectedDraftTarget else { return nil }
        return selectedSession.map {
            SessionDetail(
                session: $0, messages: messages, modelId: selectedModelId, permissionId: selectedPermissionId,
                context: context, trace: trace, team: team, transcript: transcript, goal: goal, todos: todos,
                queuedMessages: queuedMessages,
                planMode: planMode, reasoningEffort: selectedEffort, codexSpeed: codexSpeed, agentPreset: selectedPresetId
            )
        }
    }

    private func rememberCurrentConversation() {
        guard let detail = currentConversationDetail else { return }
        recentConversationDetails.removeAll { $0.session.id == detail.session.id }
        recentConversationDetails.insert(detail, at: 0)
        if recentConversationDetails.count > 12 { recentConversationDetails.removeLast() }
    }

    func flushConversationCache() async {
        persistConversation()
        await conversationWriteTask?.value
    }

    private func removeConversationCache(for computerID: String) async {
        messageDrafts = messageDrafts.filter { $0.key.computerID != computerID }
        let precedingWrite = conversationWriteTask
        let storage = conversationStorage
        let removal = Task {
            await precedingWrite?.value
            do {
                try await storage.remove(for: computerID)
            } catch {
                DuduLog.networkFailure("conversation.cache.remove.fail", error: error)
            }
        }
        conversationWriteTask = removal
        await removal.value
    }

    private func clearConversation() {
        persistConversation()
        assistantRelayRetry = nil
        isStoppingSession = false
        planCommandID = nil
        isChangingPlanMode = false
        conversationComputerID = nil
        recentConversationDetails = []
        unavailableSessionID = nil
        sessionSelectionGeneration &+= 1
        currentWatchID = nil
        requiredPreview = nil
        sessions = []
        sessionsVersion = nil
        archivedSessionsVersion = nil
        archivedLoadTask?.cancel()
        archivedLoadTask = nil
        archivedLoadID = nil
        inboxPages = [:]
        selectedSession = nil
        isChoosingWorkspace = false
        messages = []
        transcript = nil
        transcriptTimeSeparators = [:]
        transcriptRows = []
        conversationMarkdown = .empty
        transcriptRevision &+= 1
        goal = nil
        handoffPending = nil
        todos = []
        queuedMessages = []
        updatingQueueItemID = nil
        planMode = false
        context = []
        trace = []
        team = []
        plugins = []
        schedules = []
        models = []
        catalogVersion = nil
        providers = []
        permissions = []
        presets = []
        hiddenSeqs = []
        navigation = .empty
        navigationAnswer = nil
        navigationAvailability = .unknown
        selectedModelId = nil
        selectedEffort = nil
        codexSpeed = nil
        selectedPermissionId = nil
        selectedPresetId = nil
        workspaces = []
        approvals = []
        questions = []
        answeredQuestionIDs = []
        historyLoadID = nil
        historyLoadTarget = nil
        isRespondingApprovals = []
        answeredApprovalIDs = []
        loadingTokens.removeAll()
        isLoading = false
        isLoadingSession = false
        isOpeningAssistant = false
        libraryLoadIDs.removeAll()
        loadingLibrarySections = []
        libraryErrors = [:]
        sessionsLoadID = nil
        sessionsLoadTask?.cancel()
        sessionsLoadTask = nil
        isLoadingSessions = false
        sessionsError = nil
        catalogLoadID = nil
        catalogLoadTask?.cancel()
        catalogLoadTask = nil
        isLoadingCatalog = false
        catalogError = nil
        isSending = false
    }

    @discardableResult
    private func beginLoading() -> UUID {
        let token = UUID()
        loadingTokens.insert(token)
        isLoading = true
        return token
    }

    private func endLoading(_ token: UUID) {
        loadingTokens.remove(token)
        isLoading = !loadingTokens.isEmpty
    }

    private func nextGeneration() -> Int {
        generation &+= 1
        configCache.invalidate()
        supportsListUpdates = false
        supportsBoardSync = false
        supportsNativeConfig = false
        supportsConversationSync = false
        conversationCursor = nil
        archivedLoadTask?.cancel()
        archivedLoadTask = nil
        archivedLoadID = nil
        isChoosingProvider = false
        pendingSessionConfiguration = nil
        isStoppingSession = false
        planCommandID = nil
        isChangingPlanMode = false
        currentWatchID = nil
        isLoadingSession = false
        isOpeningAssistant = false
        sessionsLoadID = nil
        sessionsLoadTask?.cancel()
        sessionsLoadTask = nil
        isLoadingSessions = false
        sessionsError = nil
        catalogLoadID = nil
        catalogLoadTask?.cancel()
        catalogLoadTask = nil
        isLoadingCatalog = false
        catalogError = nil
        reconnectTask?.cancel()
        reconnectTask = nil
        return generation
    }

    private func scheduleReconnect(generation expectedGeneration: Int, after failure: DuduFailure? = nil) {
        guard failure?.shouldRetryConnection != false,
              isForeground, activeComputer != nil, reconnectTask == nil else { return }
        reconnectAttempt += 1
        let delay = min(30, 1 << min(reconnectAttempt - 1, 5))
        reconnectTask = Task { [weak self] in
            do {
                try await Task.sleep(nanoseconds: UInt64(delay) * 1_000_000_000)
            } catch {
                return
            }
            guard let self,
                  self.isForeground,
                  self.generation == expectedGeneration else { return }
            self.reconnectTask = nil
            await self.start(activating: false, reportsFailure: false)
        }
    }

    private func safeFailure(for error: Error) -> DuduFailure {
        error as? DuduFailure ?? .connectionFailed
    }

    private func safeMessage(for error: Error) -> String {
        safeFailure(for: error).localizedDescription
    }

    private func acquireOperation() async {
        if !operationHeld {
            operationHeld = true
            return
        }
        await withCheckedContinuation { continuation in
            operationWaiters.append(continuation)
        }
    }

    private func releaseOperation() {
        if operationWaiters.isEmpty {
            operationHeld = false
        } else {
            operationWaiters.removeFirst().resume()
        }
    }
}
