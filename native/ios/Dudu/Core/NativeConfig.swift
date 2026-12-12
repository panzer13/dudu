import CryptoKit
import Foundation

enum NativeWorkflowConfig {
    // The positions are the built-in IDs and type codes in config.v1.
    private static let types = ["backlog", "todo", "in_progress", "in_review", "done", "canceled"]
    private static let progress: [Double?] = [nil, nil, 0.5, 0.75, nil, nil]

    static func decode(_ data: JSONValue) throws -> [IssueWorkflowStatus] {
        guard data.objectValue != nil else { throw DuduFailure.protocolError }
        guard let list = data["s"] else {
            return types.enumerated().map { index, type in
                IssueWorkflowStatus(id: type, type: type, iconProgress: progress[index], isDefault: index == 1)
            }
        }
        guard let rows = list.arrayValue, let ids = (data["i"] ?? .array([])).arrayValue else { throw DuduFailure.protocolError }
        let statuses = try rows.map { row in
            guard let code = row["i"]?.numberValue.flatMap(Int.init(exactly:)),
                  let type = (row["t"] ?? .number(Double(code))).numberValue.flatMap(Int.init(exactly:)),
                  types.indices.contains(type) else { throw DuduFailure.protocolError }
            let id: String
            if code < 0 {
                let index = -(code + 1)
                guard ids.indices.contains(index), let original = ids[index].stringValue, !original.isEmpty else { throw DuduFailure.protocolError }
                id = original
            } else {
                guard types.indices.contains(code) else { throw DuduFailure.protocolError }
                id = types[code]
            }
            let iconProgress = if let value = row["p"] { value.numberValue }
                else { code < 0 ? nil : progress[code] }
            return IssueWorkflowStatus(id: id, type: types[type], name: row["n"]?.stringValue,
                                       color: row["c"]?.stringValue, iconProgress: iconProgress, isDefault: row["f"]?.numberValue == 1)
        }
        guard Set(statuses.map(\.id)).count == statuses.count else { throw DuduFailure.protocolError }
        return statuses
    }
}

private struct NativeConfigRecord: Codable, Sendable {
    let version: String
    let statuses: [IssueWorkflowStatus]
}

private actor NativeConfigDisk {
    private let maximumBytes = 1_024 * 1_024

    func load(computer: String) -> NativeConfigRecord? {
        guard let url = try? file(computer),
              let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= maximumBytes,
              let bytes = try? Data(contentsOf: url),
              let record = try? JSONDecoder().decode(NativeConfigRecord.self, from: bytes),
              record.version.utf8.count == 16 else { return nil }
        return record
    }

    func save(_ record: NativeConfigRecord, computer: String) throws {
        try Task.checkCancellation()
        let bytes = try JSONEncoder().encode(record)
        guard bytes.count <= maximumBytes else { return }
        let url = try file(computer)
        var directory = url.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try directory.setResourceValues(values)
        try bytes.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    func remove(computer: String) throws {
        let url = try file(computer)
        if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
    }

    private func file(_ computer: String) throws -> URL {
        let key = SHA256.hash(data: Data(computer.utf8)).map { String(format: "%02x", $0) }.joined()
        return try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: false)
            .appendingPathComponent("NativeConfig", isDirectory: true).appendingPathComponent("v1-\(key).json")
    }
}

/// Confirm once on connection or after a change notification.
@MainActor
final class NativeConfigCache {
    private let disk = NativeConfigDisk()
    private var checked: (computer: String, statuses: [IssueWorkflowStatus])?
    private var pending: (computer: String, id: UUID, task: Task<[IssueWorkflowStatus], Error>)?

    func invalidate() {
        checked = nil
        pending?.task.cancel()
        pending = nil
    }

    func cached(computer: String) async -> [IssueWorkflowStatus]? { await disk.load(computer: computer)?.statuses }
    func remove(computer: String) async throws { try await disk.remove(computer: computer) }

    func read(computer: String, fetch: @MainActor @escaping (String?) async throws -> JSONValue) async throws -> [IssueWorkflowStatus] {
        if let checked, checked.computer == computer { return checked.statuses }
        if let pending, pending.computer == computer { return try await pending.task.value }
        let id = UUID()
        let task = Task {
            defer { if pending?.id == id { pending = nil } }
            let held = await disk.load(computer: computer)
            try Task.checkCancellation()
            let reply = try await fetch(held?.version)
            try Task.checkCancellation()
            guard let version = reply["v"]?.stringValue, version.utf8.count == 16 else { throw DuduFailure.protocolError }
            let statuses: [IssueWorkflowStatus]
            if let data = reply["d"] {
                statuses = try NativeWorkflowConfig.decode(data)
                do { try await disk.save(NativeConfigRecord(version: version, statuses: statuses), computer: computer) }
                catch { DuduLog.networkFailure("config.cache.save.fail", error: error) }
            } else {
                guard let held, held.version == version else { throw DuduFailure.protocolError }
                statuses = held.statuses
            }
            try Task.checkCancellation()
            checked = (computer, statuses)
            return statuses
        }
        pending = (computer, id, task)
        return try await task.value
    }
}
