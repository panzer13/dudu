import CryptoKit
import Foundation

/// A message that left the box and that the computer has not taken yet. Nothing goes back into the box (owner, 2026-12-15: 「手机逻辑里面所有的“回到输入框”全都删掉，一个都不要留」):
/// it stays in the conversation, turning, and is kept on the phone per computer, so that what was on its way when the App ended or another computer was chosen is sent as soon as the
/// phone is connected to that computer again.
struct PendingMessage: Codable, Sendable, Equatable {
    struct File: Codable, Sendable, Equatable {
        var receiptId: String
        var name: String
        var bytes: Int
    }

    var sessionID: String
    var requestId: String
    var text: String
    var time: Double
    /// Sent while the agent ran: it waits in the queue's panel, as `AcceptedSubmission.Placement.queued`.
    var queued: Bool
    var images: [UploadAttachment]
    var files: [File]
    /// An @ message in 嘟嘟's conversation: it goes to that issue's agent (`assistant.forward`), with the session of the issue chosen from the list when there was one.
    var forward: Bool
    var recipientSession: String?

    var uploadedFiles: [UploadedFile] {
        files.map { UploadedFile(receiptId: $0.receiptId, name: $0.name, bytes: $0.bytes) }
    }

    var submission: AcceptedSubmission {
        AcceptedSubmission(
            requestId: requestId, text: text, time: time,
            placement: queued ? .queued : .transcript, images: images, files: uploadedFiles
        )
    }
}

protocol DuduOutboxStorage: Actor {
    func load(for computerID: String) async throws -> [PendingMessage]
    func save(_ messages: [PendingMessage], for computerID: String) async throws
}

actor MemoryOutboxStorage: DuduOutboxStorage {
    private var messages: [String: [PendingMessage]] = [:]

    func load(for computerID: String) -> [PendingMessage] { messages[computerID] ?? [] }
    func save(_ messages: [PendingMessage], for computerID: String) { self.messages[computerID] = messages.isEmpty ? nil : messages }
}

/// One file per computer under Application Support, protected like the conversation cache and left out of backups; removed once nothing is waiting.
actor FileOutboxStorage: DuduOutboxStorage {
    func load(for computerID: String) throws -> [PendingMessage] {
        let url = try fileURL(for: computerID)
        guard FileManager.default.fileExists(atPath: url.path) else { return [] }
        return try JSONDecoder().decode([PendingMessage].self, from: Data(contentsOf: url))
    }

    func save(_ messages: [PendingMessage], for computerID: String) throws {
        let url = try fileURL(for: computerID)
        guard !messages.isEmpty else {
            if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
            return
        }
        var directory = url.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try directory.setResourceValues(values)
        try JSONEncoder().encode(messages).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    private func fileURL(for computerID: String) throws -> URL {
        let root = try FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true
        ).appendingPathComponent("Outbox", isDirectory: true)
        let key = SHA256.hash(data: Data(computerID.utf8)).map { String(format: "%02x", $0) }.joined()
        return root.appendingPathComponent(key + ".json")
    }
}
