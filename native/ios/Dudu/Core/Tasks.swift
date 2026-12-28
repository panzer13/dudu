import Foundation

// The phone's scheduled tasks (owner, 2026-11-10: "侧边栏选 b … 手机上可以新建和编辑，定时任务页列表选 b"), as the plugin serves them: `tasks.*` of the native bridge, which is the desktop's own
// service (`host/assistant/tasks`). The words are the desktop's (`host/dudu-plugin/ui/strings.js`, `tasks`); this file holds plain rows and no markup.

// MARK: Rule

/// The rule of a task as the plugin stores it; each end writes it in its own words (the desktop's `scheduleLabel`, `ui/tasks/format.js`).
struct TaskSchedule: Codable, Equatable, Sendable {
    var kind: String
    var time: String?
    var timezone: String?
    var date: String?
    var expression: String?
    var day: Int?
    var minutes: Double?
    var weekdays: [Int]?

    /// The seven kinds in the desktop's order, and its words for them.
    static let kinds = ["daily", "workdays", "weekly", "monthly", "interval", "once", "cron"]
    private static let kindNames = [
        "daily": L10n.text("每天"), "workdays": L10n.text("周一至周五"), "weekly": L10n.text("每周"), "monthly": L10n.text("每月"), "interval": L10n.text("间隔"), "once": L10n.text("仅一次"), "cron": "Cron",
    ]
    static func kindName(_ kind: String) -> String { kindNames[kind] ?? kind }
    /// Sunday is 0, as in the plugin; the desktop's buttons start on Monday.
    private static let weekdayNames = [L10n.text("周日"), L10n.text("周一"), L10n.text("周二"), L10n.text("周三"), L10n.text("周四"), L10n.text("周五"), L10n.text("周六")]
    static let weekdayOrder = [1, 2, 3, 4, 5, 6, 0]
    static func weekdayName(_ day: Int) -> String { weekdayNames[((day % 7) + 7) % 7] }

    /// The rule as the desktop's task pages write it: 每天 09:00, 每周 周一和周三 18:00, 每月 15 09:00, 间隔 30分, 仅一次 2026-11-12 09:00.
    var label: String {
        let base = Self.kindNames[kind]
        if kind == "interval" {
            let amount = minutes.map { $0.rounded() == $0 ? String(Int($0)) : String($0) } ?? ""
            return L10n.text("{0} {1}分", "\(base ?? "")", "\(amount)")
        }
        if kind == "cron" { return expression ?? "" }
        var parts: [String] = []
        if let base { parts.append(base) }
        if let date, !date.isEmpty { parts.append(date) }
        if kind == "monthly", let day { parts.append(String(day)) }
        if kind == "weekly", let weekdays, !weekdays.isEmpty {
            parts.append(Self.list(weekdays.map(Self.weekdayName)))
        }
        if let time, !time.isEmpty { parts.append(time) }
        return parts.joined(separator: " ")
    }

    /// Chinese list of names: 周一和周三, 周一、周三和周五 (what `Intl.ListFormat` gives the desktop).
    static func list(_ items: [String]) -> String {
        L10n.list(items)
    }

    /// The line under a task's name: the rule, then 下次运行 and its time in the task's own time zone (only for a task that has a next run).
    func line(nextRunAt: Double?) -> String {
        var parts: [String] = []
        if !label.isEmpty { parts.append(label) }
        if let nextRunAt { parts.append(L10n.text("下次运行 {0}", "\(Self.stamp(nextRunAt, timezone: timezone))")) }
        return parts.joined(separator: " · ")
    }

    /// `11月10日 18:00`, the desktop's `stamp` in Chinese.
    static func stamp(_ milliseconds: Double, timezone: String?) -> String {
        L10n.date(Date(timeIntervalSince1970: milliseconds / 1_000), template: "MMMdHHmm",
                  timezone: timezone.flatMap(TimeZone.init(identifier:)) ?? .current)
    }

    /// `Asia/Shanghai · UTC+8`, as the desktop's time zone list writes them.
    static func timezoneLabel(_ identifier: String) -> String {
        guard let zone = TimeZone(identifier: identifier) else { return identifier }
        let seconds = zone.secondsFromGMT()
        let sign = seconds < 0 ? "-" : "+"
        let hours = abs(seconds) / 3_600
        let minutes = abs(seconds) % 3_600 / 60
        return "\(identifier) · UTC\(sign)\(hours)\(minutes > 0 ? String(format: ":%02d", minutes) : "")"
    }

    /// The rule a change of kind starts from, with what that kind needs (the desktop's form fills them the same way).
    static func starting(_ kind: String, from old: TaskSchedule) -> TaskSchedule {
        var schedule = TaskSchedule(kind: kind, timezone: old.timezone)
        switch kind {
        case "cron":
            schedule.expression = "0 9 * * *"
        case "interval":
            schedule.minutes = 60
        default:
            schedule.time = old.time ?? "09:00"
            if kind == "once" {
                let formatter = DateFormatter()
                formatter.locale = Locale(identifier: "en_CA")
                formatter.timeZone = old.timezone.flatMap(TimeZone.init(identifier:)) ?? .current
                formatter.dateFormat = "yyyy-MM-dd"
                schedule.date = formatter.string(from: Date())
            }
            if kind == "weekly" { schedule.weekdays = [1] }
            if kind == "monthly" { schedule.day = 1 }
        }
        return schedule
    }

    /// What the plugin would refuse: a rule that lacks what its kind needs.
    var isComplete: Bool {
        guard Self.kinds.contains(kind), timezone?.isEmpty == false else { return false }
        switch kind {
        case "interval": return (minutes ?? 0) >= 1
        case "cron": return expression?.trimmingCharacters(in: .whitespaces).isEmpty == false
        default: break
        }
        guard let time, time.range(of: #"^([01]\d|2[0-3]):[0-5]\d$"#, options: .regularExpression) != nil else { return false }
        if kind == "once", date?.range(of: #"^\d{4}-\d{2}-\d{2}$"#, options: .regularExpression) == nil { return false }
        if kind == "weekly", weekdays?.isEmpty != false { return false }
        if kind == "monthly", !(1...31).contains(day ?? 0) { return false }
        return true
    }

    /// The plain object the plugin takes: only what the kind has.
    var json: JSONValue {
        var object: [String: JSONValue] = ["kind": .string(kind), "timezone": .string(timezone ?? "")]
        if let time { object["time"] = .string(time) }
        if let date { object["date"] = .string(date) }
        if let expression { object["expression"] = .string(expression) }
        if let day { object["day"] = .number(Double(day)) }
        if let minutes { object["minutes"] = .number(minutes) }
        if let weekdays { object["weekdays"] = .array(weekdays.map { .number(Double($0)) }) }
        return .object(object)
    }
}

// MARK: Tasks

/// Who does a task (a task's `agent`, a provider's `id`): 嘟嘟 itself, which the plugin calls `dudu` and which works in a folder of its own, so it has no workspace and makes a conversation for each run (owner,
/// 2026-11-11: one more choice in the 供应商 list, first), or one of DSH's agents.
enum TaskAgent: Equatable, Sendable {
    case dudu
    case agent(SessionAgent)

    static let duduID = "dudu"

    init?(id: String) {
        if id == Self.duduID {
            self = .dudu
        } else if let agent = SessionAgent(rawValue: id) {
            self = .agent(agent)
        } else {
            return nil
        }
    }

    /// The name the app writes for it: 嘟嘟, and the agents' own.
    var name: String {
        switch self {
        case .dudu: return L10n.text("嘟嘟")
        case .agent(let agent): return agent.name
        }
    }
}

/// A DSH workspace a task can work in (`options.projects`), and the project a task holds (the plugin keeps the folder it was made for).
struct TaskProject: Codable, Identifiable, Equatable, Hashable, Sendable {
    var name: String
    var path: String
    var workspaceId: String?

    var id: String { path }
    private enum CodingKeys: String, CodingKey { case name, path, workspaceId = "id" }

    var json: JSONValue {
        var object: [String: JSONValue] = ["name": .string(name), "path": .string(path)]
        if let workspaceId { object["id"] = .string(workspaceId) }
        return .object(object)
    }
}

/// Where a run goes: a conversation made once and reused, a new one each time, or a conversation that is named.
struct TaskTarget: Codable, Equatable, Sendable {
    /// `reuse`, `new` or `existing`.
    var mode: String
    var sessionId: String?

    static let modes = ["reuse", "new", "existing"]
    private static let names = ["reuse": L10n.text("新建对话并复用"), "new": L10n.text("每次新建对话"), "existing": L10n.text("已有会话")]
    static func name(_ mode: String) -> String { names[mode] ?? mode }

    /// The choices of the 执行位置 list of whoever does the task. 嘟嘟 makes a conversation of its own for a run and has none that is named, so it has two, the one it starts from first (as the approved drawing
    /// lists them); the agents have the three.
    static func choices(for agent: String) -> [String] { agent == TaskAgent.duduID ? ["new", "reuse"] : modes }
}

struct TaskLastRun: Codable, Equatable, Sendable {
    var id: String
    var at: Double
    var status: String
}

struct ScheduledTask: Codable, Identifiable, Equatable, Sendable {
    var id: String
    var revision: Int
    /// `active`, `paused` or `ended`.
    var status: String
    var title: String
    var prompt: String
    var agent: String
    var model: String?
    /// The route of the model (one id can be on an account's route and on an API key's) and its thinking level, with the names the computer has for the model and the level. An older plugin has none of them.
    var modelProvider: String?
    var reasoningEffort: String?
    var modelName: String?
    var effortName: String?
    /// The pre-check command: the computer runs it when the task falls due, and an output that did not change skips the run.
    var probe: String?
    /// The workspace the task works in. A task of 嘟嘟 has none (`null`): it works in 嘟嘟's own folder.
    var project: TaskProject?
    var target: TaskTarget
    var schedule: TaskSchedule
    var nextRunAt: Double?
    var sessionId: String?
    var lastRun: TaskLastRun?
    /// Where the task was made from, as the plugin records it: `app`, `assistant` (嘟嘟) or `session` (a conversation, with its own cron tools). A task made before that was recorded has none.
    var origin: String?

    var isActive: Bool { status == "active" }
    /// The model and, behind it, its thinking level.
    var modelText: String {
        guard let model else { return L10n.text("默认模型") }
        return [modelName ?? model, effortName ?? reasoningEffort].compactMap { $0 }.joined(separator: "  ")
    }
    /// The 任务 list is not for the tasks a conversation made for itself (owner, 2026-11-26): they are in that conversation's own list (`SessionTasksSheet`), which reads all of them.
    var isListed: Bool { origin != "session" }
    var taskAgent: TaskAgent? { TaskAgent(id: agent) }
    /// 已开启 / 已暂停 / 已结束, the desktop's words.
    var statusText: String { Self.statusName(status) }
    static func statusName(_ status: String) -> String {
        switch status {
        case "active": return L10n.text("已开启")
        case "paused": return L10n.text("已暂停")
        default: return L10n.text("已结束")
        }
    }

    /// The line under the name: the rule and, while it is on, when it runs next.
    var line: String { schedule.line(nextRunAt: isActive ? nextRunAt : nil) }
    /// The conversation the task's runs go to: the one it names, or the one it made and reuses.
    var linkedSessionId: String? { target.mode == "existing" ? target.sessionId : sessionId }

    func belongs(toSession id: String) -> Bool {
        switch target.mode {
        case "existing": return target.sessionId == id
        case "reuse": return sessionId == id
        default: return false
        }
    }
}

/// A delivery of a task (`history`): the fact that its prompt was handed to a conversation, never that the agent finished.
struct TaskRun: Codable, Identifiable, Equatable, Sendable {
    var id: String
    var seq: Int?
    var at: Double
    var manual: Bool?
    /// `delivering`, `delivered`, `failed` or `uncertain`.
    var status: String
    var sessionId: String?

    var statusText: String {
        switch status {
        case "delivered": return L10n.text("已投递")
        case "delivering": return L10n.text("正在投递")
        case "failed": return L10n.text("投递失败")
        default: return L10n.text("待确认")
        }
    }
}

struct TaskHistoryPage: Equatable, Sendable {
    var runs: [TaskRun]
    var nextCursor: Int?
}

// MARK: Options and draft

struct TaskProvider: Codable, Identifiable, Equatable, Sendable {
    var id: String
    var name: String
    var available: Bool
    var models: [String]
    /// The models with their names, routes and thinking levels. An older plugin sends the ids alone.
    var modelChoices: [IssueModelChoice]?

    var taskAgent: TaskAgent? { TaskAgent(id: id) }
}

struct TaskSession: Codable, Identifiable, Equatable, Sendable {
    struct Issue: Codable, Equatable, Sendable {
        var id: Int
        var title: String
        var ref: String?
        var parent: BoardIssueParent
    }
    var id: String
    var title: String
    var issue: Issue?
    var workspaceId: String?
    /// The session's own provider and model (owner, 2026-11-22: picking a session sets the task's own provider/model to
    /// match, instead of leaving a mismatch for `validate`'s `session_model_mismatch` to reject later); nil for an older
    /// plugin that does not send them yet.
    var agent: String?
    var model: String?
    var modelProvider: String?
    var updatedAt: Double?
}

/// What a task can be made of: the providers and their models, the DSH workspaces, the conversations (only when asked for), and this computer's time zone.
struct TaskOptions: Decodable, Equatable, Sendable {
    var outcome: String
    var providers: [TaskProvider]
    var projects: [TaskProject]
    var sessions: [TaskSession]?
    var timezone: String?
    /// A task may have a pre-check command. An older plugin does not say so and refuses one.
    var probe: Bool?
}

/// The values of the editor, for a new task or an existing one.
struct TaskDraft: Equatable {
    var title = ""
    var prompt = ""
    var agent = "deepseek"
    /// The model, the route it is on and its thinking level go together (`choose(model:)`); no model is the provider's default, which has no level of its own.
    var model: String?
    var modelProvider: String?
    var reasoningEffort: String?
    var project: TaskProject?
    var target = TaskTarget(mode: "reuse")
    var schedule: TaskSchedule
    /// The pre-check command, empty for none, and whether the task had one (it is sent then even when it was emptied).
    var probe = ""
    private var hadProbe = false

    /// A new task starts as the desktop's does: the first available provider (嘟嘟 when the plugin offers it: no workspace, a new conversation for each run), else the first workspace and one conversation
    /// that is reused, every day at 09:00 in this computer's time zone. The editor is drawn before the computer has said what it offers (`options` is nil then; owner, 2026-11-24: the choices are the
    /// computer's values, the editor itself is the app's), so a task starts as it will most often end up, 嘟嘟 doing it; what is read then confirms that or replaces it.
    init(options: TaskOptions?) {
        agent = options.map { $0.providers.first(where: \.available)?.id ?? "deepseek" } ?? TaskAgent.duduID
        if agent == TaskAgent.duduID {
            target = TaskTarget(mode: "new")
        } else {
            project = options?.projects.first
        }
        schedule = TaskSchedule(kind: "daily", time: "09:00", timezone: options?.timezone ?? TimeZone.current.identifier)
    }

    init(task: ScheduledTask) {
        title = task.title
        prompt = task.prompt
        agent = task.agent
        model = task.model
        modelProvider = task.modelProvider
        reasoningEffort = task.reasoningEffort
        project = task.project
        target = task.target
        schedule = task.schedule
        probe = task.probe ?? ""
        hadProbe = !probe.isEmpty
    }

    var isDudu: Bool { agent == TaskAgent.duduID }

    /// The editor of a new task is drawn before the computer has said what it offers, with the start `init(options: nil)` gave it (`placeholder`); once the choices are read they replace that start. What was typed
    /// and the rule as it was set stay, and a time zone nobody chose (this phone's, there until the computer's was known) becomes the computer's.
    func started(with options: TaskOptions, placeholder: TaskDraft) -> TaskDraft {
        let blank = TaskDraft(options: options)
        var start = blank
        start.title = title
        start.prompt = prompt
        start.schedule = schedule
        if options.probe == true { start.probe = probe }
        if schedule.timezone == placeholder.schedule.timezone { start.schedule.timezone = blank.schedule.timezone }
        return start
    }

    /// Choosing who does the task in the editor. A change between 嘟嘟 and an agent starts the new one's own way: 嘟嘟 has no workspace and makes a new conversation for each run; an agent works in a workspace (the first
    /// one, as a blank task takes it) and reuses one conversation. So a choice the new one cannot have (a workspace for 嘟嘟, a conversation that is named) never stays. A change between agents leaves the
    /// workspace and the target as they are, as it always did; the model belongs to the agent and is cleared.
    mutating func choose(agent id: String, projects: [TaskProject]) {
        guard id != agent else { return }
        let wasDudu = isDudu
        agent = id
        choose(model: nil)
        guard wasDudu != isDudu else { return }
        if isDudu {
            project = nil
            target = TaskTarget(mode: "new")
        } else {
            project = projects.first
            target = TaskTarget(mode: "reuse")
        }
    }

    mutating func choose(model selection: IssueModelSelection?) {
        model = selection?.model
        modelProvider = selection?.provider
        reasoningEffort = selection?.reasoningEffort
    }

    /// Where a run goes. A conversation that is named keeps its own level, as its model.
    mutating func choose(target mode: String) {
        guard mode != target.mode else { return }
        target = TaskTarget(mode: mode, sessionId: mode == "existing" ? "" : nil)
        if mode == "existing" { reasoningEffort = nil }
    }

    /// The draft's model among the computer's. A task that names no route is on the first one that has the model, as the plugin takes it.
    func choice(in choices: [IssueModelChoice]) -> IssueModelChoice? {
        choices.first { $0.model == model && (modelProvider == nil || $0.provider == modelProvider) }
    }

    /// What the plugin would refuse is not sent. 嘟嘟 needs no workspace.
    var isComplete: Bool {
        !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && (isDudu || project != nil)
            && schedule.isComplete
            && (target.mode != "existing" || target.sessionId?.isEmpty == false)
    }

    /// The editable fields of a task, as `tasks.create` takes them and `tasks.update` takes them as a patch. A task of 嘟嘟 is sent with no project.
    var json: JSONValue {
        var targetObject: [String: JSONValue] = ["mode": .string(target.mode)]
        if target.mode == "existing" { targetObject["sessionId"] = .string(target.sessionId ?? "") }
        var fields: [String: JSONValue] = [
            "title": .string(title.trimmingCharacters(in: .whitespacesAndNewlines)),
            "prompt": .string(prompt.trimmingCharacters(in: .whitespacesAndNewlines)),
            "agent": .string(agent),
            "model": model.map(JSONValue.string) ?? .null,
            "project": isDudu ? JSONValue.null : (project?.json ?? JSONValue.null),
            "target": .object(targetObject),
            "schedule": schedule.json,
        ]
        // Only a plugin that knows levels gave the route: an older one refuses a field it does not know.
        if model != nil, let modelProvider {
            fields["modelProvider"] = .string(modelProvider)
            fields["reasoningEffort"] = reasoningEffort.map(JSONValue.string) ?? .null
        }
        // Sent only when there is one or was one: a plugin that does not know the field refuses it.
        let command = probe.trimmingCharacters(in: .whitespacesAndNewlines)
        if !command.isEmpty || hadProbe { fields["probe"] = command.isEmpty ? .null : .string(command) }
        return .object(fields)
    }

    /// A command as it was typed: iOS turns two hyphens into a dash and straight quotes into curly ones, which no program takes.
    static func command(_ typed: String) -> String {
        [("—", "--"), ("“", "\""), ("”", "\""), ("‘", "'"), ("’", "'")].reduce(typed) { $0.replacingOccurrences(of: $1.0, with: $1.1) }
    }

    /// Why a task was not saved: the plugin's code, or the sentence of the collectors for a pre-check command it refused.
    static func problem(_ code: String) -> String {
        switch code {
        case "probe_missing": L10n.text("预检命令无法运行。")
        case "probe_quote": L10n.text("预检命令中的引号未闭合。")
        default: code
        }
    }
}

// MARK: Tabs

/// The desktop's status filter: all of them, then the three states.
enum TaskTab: String, CaseIterable, Identifiable, Sendable {
    case all, active, paused, ended

    var id: String { rawValue }
    var status: String? { self == .all ? nil : rawValue }
    var title: String {
        switch self {
        case .all: return L10n.text("全部")
        case .active: return L10n.text("已开启")
        case .paused: return L10n.text("已暂停")
        case .ended: return L10n.text("已结束")
        }
    }
}

// MARK: Model

private struct TasksAnswer: Decodable, Sendable {
    var outcome: String
    var code: String?
    var tasks: [ScheduledTask]?
    var task: ScheduledTask?
    var runs: [TaskRun]?
    var nextCursor: Int?
}

enum TaskAction: String, Sendable {
    case pause, resume, run, delete
}

enum TaskSaveResult: Equatable {
    case saved(ScheduledTask)
    /// The plugin's code (`conflict`, `invalid_project`, …), or nil when the computer could not be asked.
    case failed(String?)
}

@MainActor
final class TasksModel: ObservableObject {
    enum LoadState { case loading, loaded, failed }

    @Published private(set) var tasks: [ScheduledTask] = []
    @Published private(set) var state: LoadState = .loading
    @Published var tab: TaskTab = .all
    /// The tasks with a request on its way: their rows show it.
    @Published private(set) var busy: Set<String> = []
    /// The root's "+" asks for the editor of a new task; the page presents it.
    @Published var isMaking = false
    /// The result of the last action, for the toast the page shows.
    var report: ((DuduToastMessage) -> Void)?

    private let json = DuduJSON()
    private var refreshing = false

    var items: [ScheduledTask] { tasks.filter { $0.isListed && (tab.status == nil || $0.status == tab.status) } }
    /// The number behind the sidebar's row: the tasks of the list that are on.
    var enabled: Int { tasks.filter { $0.isListed && $0.isActive }.count }

    /// Forget what was read: another computer has other tasks.
    func reset() {
        tasks = []
        state = .loading
        tab = .all
        busy = []
    }

    func select(_ next: TaskTab) {
        guard next != tab else { return }
        tab = next
    }

    func task(id: String) -> ScheduledTask? { tasks.first { $0.id == id } }

    /// Read the list again, keeping what is on screen meanwhile.
    func refresh(using store: DuduStore) async {
        guard !refreshing else { return }
        guard store.status == .connected else {
            if tasks.isEmpty, state != .loaded { state = .loading }
            return
        }
        refreshing = true
        defer { refreshing = false }
        if tasks.isEmpty, state != .loaded { state = .loading }
        let computer = store.activeComputer?.id
        let connection = store.connectionRevision
        do {
            let answer = try await ReadRecovery.read(while: {
                computer == store.activeComputer?.id && connection == store.connectionRevision
            }) {
                let value = try await store.request("tasks.list", [:])
                let answer = try await json.decode(TasksAnswer.self, from: value)
                guard answer.outcome == "success", answer.tasks != nil else { throw DuduFailure.protocolError }
                return answer
            }
            guard !Task.isCancelled, computer == store.activeComputer?.id, connection == store.connectionRevision else { return }
            guard answer.outcome == "success", let fresh = answer.tasks else { throw DuduFailure.protocolError }
            let current = Dictionary(uniqueKeysWithValues: tasks.map { ($0.id, $0) })
            let reconciled = fresh.map { task in
                if let saved = current[task.id], saved.revision > task.revision { return saved }
                return task
            }
            if tasks != reconciled { tasks = reconciled }
            state = .loaded
        } catch {
            guard !Task.isCancelled, computer == store.activeComputer?.id, connection == store.connectionRevision else { return }
            DuduLog.networkFailure("tasks.list.fail", error: error)
            if tasks.isEmpty { state = .failed }
        }
    }

    /// The providers, workspaces and time zone, and the conversations when a task is to go to one.
    func options(includeSessions: Bool, using store: DuduStore) async -> TaskOptions? {
        do {
            let value = try await store.request("tasks.options", ["includeSessions": .bool(includeSessions)], timeoutSeconds: 40)
            let options = try await json.decode(TaskOptions.self, from: value)
            return options.outcome == "success" ? options : nil
        } catch {
            DuduLog.networkFailure("tasks.options.fail", error: error)
            return nil
        }
    }

    func create(_ draft: TaskDraft, using store: DuduStore) async -> TaskSaveResult {
        let result = Self.saved(await write("tasks.create", ["fields": draft.json], using: store))
        if case .saved = result { await refresh(using: store) }
        return result
    }

    func update(_ task: ScheduledTask, with draft: TaskDraft, using store: DuduStore) async -> TaskSaveResult {
        let result = Self.saved(await write("tasks.update", ["id": .string(task.id), "revision": .number(Double(task.revision)), "patch": draft.json], using: store))
        switch result {
        case .saved: await refresh(using: store)
        // Another end changed the task first: what is there now is read again, and the editor says the change was not kept.
        case .failed(let code) where code == "conflict": await refresh(using: store)
        case .failed: break
        }
        return result
    }

    /// What the plugin answered to a write: success (a delete answers without a task), or its code.
    private enum Written {
        case ok(ScheduledTask?)
        case failed(String?)
    }

    private static func saved(_ written: Written) -> TaskSaveResult {
        switch written {
        case .ok(let task?): return .saved(task)
        case .ok(nil): return .failed(nil)
        case .failed(let code): return .failed(code)
        }
    }

    private func write(_ method: String, _ params: [String: JSONValue], using store: DuduStore) async -> Written {
        do {
            let value = try await store.request(method, params, timeoutSeconds: 45)
            let answer = try await json.decode(TasksAnswer.self, from: value)
            return answer.outcome == "success" ? .ok(answer.task) : .failed(answer.code)
        } catch {
            DuduLog.networkFailure("\(method).fail", error: error)
            return .failed(nil)
        }
    }

    /// Pause, resume, run now or delete one task. The toast says what was done.
    @discardableResult
    func act(_ action: TaskAction, _ task: ScheduledTask, using store: DuduStore) async -> Bool {
        guard !busy.contains(task.id) else { return false }
        let computer = store.activeComputer?.id
        let connection = store.connectionRevision
        busy.insert(task.id)
        defer { busy.remove(task.id) }
        let written = await write("tasks.\(action.rawValue)", ["id": .string(task.id), "revision": .number(Double(task.revision))], using: store)
        guard computer == store.activeComputer?.id, connection == store.connectionRevision else { return false }
        guard case .ok(let updated) = written else {
            if action == .delete, case .failed(let code) = written, code == "not_found" { tasks.removeAll { $0.id == task.id } }
            report?(DuduToastMessage(text: L10n.text("更改没能保存"), kind: .error))
            await refresh(using: store)
            return false
        }
        if let updated, let index = tasks.firstIndex(where: { $0.id == updated.id }) { tasks[index] = updated }
        switch action {
        case .pause, .resume:
            // No toast: the switch and the row's state already show it (owner, 2026-11-21: "关闭打开任务不需要弹出层").
            break
        case .run:
            report?(DuduToastMessage(text: L10n.text("正在投递"), kind: .success))
        case .delete:
            tasks.removeAll { $0.id == task.id }
            report?(DuduToastMessage(text: L10n.text("已删除任务"), kind: .success))
        }
        await refresh(using: store)
        return true
    }

    /// The deliveries of a task, newest first, thirty a page.
    func history(of task: ScheduledTask, before: Int?, using store: DuduStore) async -> TaskHistoryPage? {
        do {
            var params: [String: JSONValue] = ["id": .string(task.id)]
            if let before { params["before"] = .number(Double(before)) }
            let value = try await store.request("tasks.history", params)
            let answer = try await json.decode(TasksAnswer.self, from: value)
            guard answer.outcome == "success" else { return nil }
            return TaskHistoryPage(runs: answer.runs ?? [], nextCursor: answer.nextCursor)
        } catch {
            DuduLog.networkFailure("tasks.history.fail", error: error)
            return nil
        }
    }
}
