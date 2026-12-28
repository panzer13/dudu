import Foundation

struct IssueWorkflowStatus: Codable, Identifiable, Equatable, Sendable {
    var id: String
    var type: String
    var name: String?
    var color: String?
    var iconProgress: Double?
    var isDefault: Bool

    var title: String { name ?? Self.title(for: type) }

    static func title(for type: String) -> String {
        switch type {
        case "backlog": return L10n.text("待规划")
        case "todo": return L10n.text("待办")
        case "in_progress": return L10n.text("处理中")
        case "in_review": return L10n.text("待审核")
        case "done": return L10n.text("已完成")
        case "canceled": return L10n.text("已取消")
        default: return type
        }
    }
}

enum IssuePriority: String, CaseIterable, Identifiable, Sendable {
    case none, urgent, high, medium, low
    var id: String { rawValue }

    var title: String {
        switch self {
        case .none: return L10n.text("无优先级")
        case .urgent: return L10n.text("紧急")
        case .high: return L10n.text("高")
        case .medium: return L10n.text("中")
        case .low: return L10n.text("低")
        }
    }
}

struct IssueProject: Codable, Identifiable, Equatable, Sendable {
    var name: String
    var path: String?
    var id: String { path ?? name }
}

struct IssueLabel: Codable, Identifiable, Equatable, Sendable {
    var id: Int
    var name: String
    var color: String
}

struct IssueCreationOptions: Decodable, Sendable {
    var outcome: String
    var statuses: [IssueWorkflowStatus]
    var projects: [IssueProject]
    var labels: [IssueLabel]
    /// The computer can keep pictures for a new issue. An older plugin says nothing, and the app then does not offer them.
    var attachments: Bool?
    var modelSelection: Bool?

    var initialStatus: IssueWorkflowStatus? {
        statuses.first { $0.type == "in_progress" } ?? statuses.first(where: \.isDefault) ?? statuses.first
    }
}

struct IssueCreationDraftKey: Hashable {
    let computer: String?
    let record: Int?
    let parent: Int?
}

struct IssueModelSelection: Codable, Equatable, Sendable {
    var provider: String
    var model: String
    var reasoningEffort: String?

    var parameters: JSONValue {
        var values: [String: JSONValue] = ["provider": .string(provider), "model": .string(model)]
        if let reasoningEffort { values["reasoningEffort"] = .string(reasoningEffort) }
        return .object(values)
    }
}

/// The catalog's short label beside a model's name: its text, the Chinese entry when there is one, and how loud it is (neutral, info, success, warning).
struct IssueModelBadge: Codable, Equatable, Sendable {
    var text: String
    var zh: String?
    var tone: String?

    var label: String { L10n.language == "zh-Hans" ? (zh ?? text) : text }
}

struct IssueModelChoice: Codable, Identifiable, Equatable, Sendable {
    var id: String
    var provider: String
    var model: String
    var name: String
    /// The catalog's group of the model (an account, an API key, a route). A computer that does not send it leaves the list in one piece.
    var group: String?
    var badge: IssueModelBadge?
    var efforts: [Choice]
    var defaultEffort: String?

    var selection: IssueModelSelection {
        IssueModelSelection(provider: provider, model: model, reasoningEffort: defaultEffort)
    }
    func matches(_ selection: IssueModelSelection?) -> Bool {
        provider == selection?.provider && model == selection?.model
    }
}

struct IssueModelOptions: Decodable, Sendable {
    var outcome: String
    var models: [IssueModelChoice]
    var selection: IssueModelSelection?
}

/// Only the values exposed by Desktop's New issue dialog. Source and session metadata stay on the computer.
struct IssueCreationDraft: Sendable {
    var title = ""
    var brief = ""
    var status: String?
    var priority: IssuePriority = .none
    var project: IssueProject?
    var agent: SessionAgent?
    var selection: IssueModelSelection?
    var labels: Set<Int> = []
    var dueAt: Date?
    var parent: BoardIssue?
    /// Pictures for the issue (the app prepares them as for a message: 2,048 pixels, JPEG). The computer keeps them first, and they are the issue's first note.
    var photos: [PreparedPhotoAttachment] = []

    var parameters: [String: JSONValue] {
        var values: [String: JSONValue] = [
            "title": .string(title.trimmingCharacters(in: .whitespacesAndNewlines)),
            "priority": .string(priority.rawValue),
        ]
        let description = brief.trimmingCharacters(in: .whitespacesAndNewlines)
        if !description.isEmpty { values["description"] = .string(description) }
        if let status { values["status"] = .string(status) }
        if let project {
            var fields: [String: JSONValue] = ["name": .string(project.name)]
            if let path = project.path, !path.isEmpty {
                fields["path"] = .string(path)
                if let agent {
                    values["agent"] = .string(agent.rawValue)
                    if let selection { values["selection"] = selection.parameters }
                }
            }
            values["project"] = .object(fields)
        }
        if !labels.isEmpty { values["labels"] = .array(labels.sorted().map { .number(Double($0)) }) }
        if let dueAt { values["dueAt"] = .number((dueAt.timeIntervalSince1970 * 1000).rounded()) }
        if let parent { values["parent"] = .number(Double(parent.id)) }
        if !photos.isEmpty {
            values["attachments"] = .array(photos.map { photo in
                .object([
                    "name": .string(photo.attachment.name), "mimeType": .string(photo.attachment.mimeType),
                    "dataBase64": .string(photo.attachment.dataBase64),
                ])
            })
        }
        return values
    }
}
