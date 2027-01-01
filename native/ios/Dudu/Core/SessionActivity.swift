import Foundation

enum SessionActivityPanel: String, Identifiable {
    /// `tasks`: the scheduled tasks that go into the conversation (`SessionTasksSheet`; it reads the task list, not `session.team` or `session.jobs`).
    case team, jobs, tasks
    var id: String { rawValue }
    var title: String {
        switch self {
        case .team: return L10n.text("子智能体")
        case .jobs: return L10n.text("后台任务")
        case .tasks: return L10n.text("定时任务")
        }
    }
}

struct SessionActivityRequest: Identifiable {
    let id = UUID()
    let panel: SessionActivityPanel
    let computerID: String
    let session: SessionSummary
}

struct SessionTeamMember: Decodable, Equatable, Identifiable, Sendable {
    let id: String
    let session: SessionSummary
    let name: String
    let modelId: String?
    let state: String
    let canOpen: Bool
    let activity: String?
    let timing: SessionSubagentTiming?

    var displayName: String { subagentDisplayName(name, id: id) }
    var isRunning: Bool { activity.map { $0 == "running" } ?? (state == "working" && session.backgroundOnly != true) }
    var isCompleted: Bool { activity.map { $0 == "completed" } ?? (state == "completed") }
    /// What the sheet lists at once: it runs, or it waits for an answer. The others are folded into 已结束.
    var isCurrent: Bool { isRunning || (state == "blocked" && !isCompleted) }

    func elapsed(at now: Date) -> String? {
        timing.map { TranscriptTitles.duration(milliseconds: $0.elapsed(at: now, running: isRunning)) }
    }

    var statusText: String {
        switch state {
        case "working": return L10n.text("工作中")
        case "completed": return L10n.text("已完成")
        case "failed": return L10n.text("失败")
        case "blocked": return L10n.text("需要你")
        default: return L10n.text("空闲中")
        }
    }
}

func subagentDisplayName(_ name: String, id: String) -> String {
    let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
    return title.isEmpty ? L10n.text("子智能体") : title
}

struct SessionSubagentTiming: Decodable, Equatable, Sendable {
    struct Active: Decodable, Equatable, Sendable {
        let since: Double
        let through: Double
    }
    let settledMs: Double
    let active: Active?

    func elapsed(at now: Date, running: Bool) -> Double {
        guard let active else { return max(0, settledMs) }
        let end = running ? now.timeIntervalSince1970 * 1000 : active.through
        return max(0, settledMs) + max(0, end - active.since)
    }
}

struct SessionSharedTask: Decodable, Equatable, Identifiable, Sendable {
    let id: String
    let subject: String
    let description: String
    let status: String
    let ownerId: String?
    let ownerName: String?
    let ready: Bool

    var isRunning: Bool { status == "in_progress" }
    var isCompleted: Bool { status == "completed" }
    var isPending: Bool { !isRunning && !isCompleted }
    var isBlocked: Bool { status == "pending" && !ready }
    var owner: String { ownerName ?? ownerId ?? L10n.text("未分配") }
}

struct SessionBackgroundJob: Decodable, Equatable, Identifiable, Sendable {
    let id: String
    let title: String
    let status: String
    let startedAt: Double
    let finishedAt: Double?
    let detail: String?

    var isLive: Bool { status == "running" || status == "stopping" }
    var statusText: String {
        switch status {
        case "running", "stopping": return L10n.text("运行中")
        case "completed": return L10n.text("已完成")
        case "killed": return L10n.text("已停止")
        default: return L10n.text("失败")
        }
    }

    func elapsed(at now: Date) -> String {
        let seconds = max(0, Int(((finishedAt ?? now.timeIntervalSince1970 * 1000) - startedAt) / 1000))
        if seconds >= 3600 { return L10n.text("{0}小时{1}分", "\(seconds / 3600)", "\(seconds % 3600 / 60)") }
        if seconds >= 60 { return L10n.text("{0}分{1}秒", "\(seconds / 60)", "\(seconds % 60)") }
        return L10n.text("{0}秒", "\(seconds)")
    }

    var startTime: String {
        Date(timeIntervalSince1970: startedAt / 1000).formatted(
            .dateTime.month().day().hour().minute().locale(L10n.locale)
        )
    }
}

struct SessionTeamAnswer: Decodable, Sendable {
    let members: [SessionTeamMember]
    let tasks: [SessionSharedTask]?

    // The API includes the current session for older clients.
    func subagents(of sessionID: String) -> [SessionTeamMember] {
        members.filter { $0.id != sessionID }
    }
}
/// What the computer last said of a conversation, kept while the App runs: the menu and the sheets show it at once and read again behind it.
@MainActor
private enum SessionActivityMemory {
    struct Answer {
        var subagents: [SessionTeamMember]?
        var sharedTasks: [SessionSharedTask]?
        var jobs: [SessionBackgroundJob]?
    }
    private static let limit = 20
    private static var answers: [String: Answer] = [:]
    private static var order: [String] = []

    private static func key(_ computerID: String, _ sessionID: String) -> String { "\(computerID)/\(sessionID)" }

    static func answer(computerID: String, sessionID: String) -> Answer? { answers[key(computerID, sessionID)] }

    static func keep(computerID: String, sessionID: String, _ change: (inout Answer) -> Void) {
        let key = key(computerID, sessionID)
        change(&answers[key, default: Answer()])
        order.removeAll { $0 == key }
        order.append(key)
        if order.count > limit { answers[order.removeFirst()] = nil }
    }
}

private struct SessionJobsAnswer: Decodable, Sendable { let jobs: [SessionBackgroundJob] }
private struct SessionJobOutput: Decodable, Sendable { let job: SessionBackgroundJob; let text: String }

/// Reads only while its sheet or menu is visible and the computer is connected.
@MainActor
final class SessionActivityModel: ObservableObject {
    @Published private(set) var subagents: [SessionTeamMember]?
    @Published private(set) var sharedTasks: [SessionSharedTask]?
    @Published private(set) var jobs: [SessionBackgroundJob] = []
    @Published private(set) var output = ""
    @Published private(set) var hasJobs = false
    @Published private(set) var hasOutput = false
    @Published private(set) var isLoading = true
    @Published private(set) var failure: String?
    @Published private(set) var stoppingID: String?
    private let json = DuduJSON()
    private var refreshRevision = 0
    private var outputJobID: String?

    init(computerID: String, sessionID: String) {
        guard let last = SessionActivityMemory.answer(computerID: computerID, sessionID: sessionID) else { return }
        subagents = last.subagents
        sharedTasks = last.sharedTasks
        jobs = last.jobs ?? []
        hasJobs = last.jobs != nil
    }

    func read(_ request: SessionActivityRequest, jobID: String?, using store: DuduStore) async {
        guard store.status == .connected else { return }
        let connection = store.connectionRevision
        failure = nil
        isLoading = true
        if outputJobID != jobID {
            output = ""
            hasOutput = false
            outputJobID = jobID
        }
        while !Task.isCancelled {
            guard store.status == .connected, connection == store.connectionRevision,
                  request.computerID == store.activeComputer?.id,
                  request.session.id == store.selectedSession?.id else { return }
            do {
                try await ReadRecovery.read(while: {
                    request.computerID == store.activeComputer?.id && request.session.id == store.selectedSession?.id
                        && connection == store.connectionRevision
                }, onRetry: { self.isLoading = true }) {
                    try await refresh(request, jobID: jobID, using: store)
                }
                guard !Task.isCancelled else { return }
                isLoading = false
                if let jobID, jobs.first(where: { $0.id == jobID })?.isLive == false { return }
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, store.status == .connected, connection == store.connectionRevision else { return }
                DuduLog.networkFailure(
                    "session.activity.read.fail", error: error,
                    method: jobID != nil ? "session.job.output" : request.panel == .team ? "session.team" : "session.jobs"
                )
                failure = error.localizedDescription
                isLoading = false
                return
            }
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
        }
    }

    private func refresh(_ request: SessionActivityRequest, jobID: String?, using store: DuduStore) async throws {
        refreshRevision &+= 1
        let revision = refreshRevision
        var parameters: [String: JSONValue] = ["id": .string(request.session.id)]
        if let jobID {
            parameters["jobId"] = .string(jobID)
            let value = try await store.request("session.job.output", parameters)
            let answer = try await json.decode(SessionJobOutput.self, from: value)
            try checkCurrent(request, using: store)
            guard revision == refreshRevision else { return }
            guard answer.job.id == jobID else { throw DuduFailure.protocolError }
            if output != answer.text { output = answer.text }
            hasOutput = true
            if let index = jobs.firstIndex(where: { $0.id == jobID }) { jobs[index] = answer.job }
        } else if request.panel == .team {
            if let subagent = request.session.subagent { parameters["subagent"] = subagent.json }
            let value = try await store.request("session.team", parameters)
            let answer = try await json.decode(SessionTeamAnswer.self, from: value)
            try checkCurrent(request, using: store)
            guard revision == refreshRevision else { return }
            let children = answer.subagents(of: request.session.id)
            if subagents != children { subagents = children }
            let tasks = answer.tasks ?? []
            if sharedTasks != tasks { sharedTasks = tasks }
            SessionActivityMemory.keep(computerID: request.computerID, sessionID: request.session.id) {
                $0.subagents = children
                $0.sharedTasks = tasks
            }
        } else {
            let value = try await store.request("session.jobs", parameters)
            let answer = try await json.decode(SessionJobsAnswer.self, from: value)
            try checkCurrent(request, using: store)
            guard revision == refreshRevision else { return }
            let ordered = answer.jobs.sorted {
                if $0.isLive != $1.isLive { return $0.isLive }
                if $0.isLive { return $0.startedAt < $1.startedAt }
                return ($0.finishedAt ?? $0.startedAt) > ($1.finishedAt ?? $1.startedAt)
            }
            if jobs != ordered { jobs = ordered }
            hasJobs = true
            SessionActivityMemory.keep(computerID: request.computerID, sessionID: request.session.id) { $0.jobs = ordered }
        }
    }

    private func checkCurrent(_ request: SessionActivityRequest, using store: DuduStore) throws {
        try Task.checkCancellation()
        guard request.computerID == store.activeComputer?.id,
              request.session.id == store.selectedSession?.id else { throw CancellationError() }
    }

    func stop(_ job: SessionBackgroundJob, request: SessionActivityRequest, using store: DuduStore) async {
        guard stoppingID == nil, job.status == "running",
              request.computerID == store.activeComputer?.id,
              request.session.id == store.selectedSession?.id else { return }
        stoppingID = job.id
        failure = nil
        // An observation started before Stop must not overwrite the newer result.
        refreshRevision &+= 1
        defer { stoppingID = nil }
        do {
            _ = try await store.request("session.job.stop", ["id": .string(request.session.id), "jobId": .string(job.id)])
            try checkCurrent(request, using: store)
            try await refresh(request, jobID: job.id, using: store)
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            DuduLog.networkFailure("session.job.stop.fail", error: error)
            isLoading = true
            TopToast.shared.show(DuduToastMessage(text: L10n.text("停止失败，请重试。"), kind: .error, duration: .seconds(5), showsClose: false))
        }
    }
}
