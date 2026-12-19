import CryptoKit
import Foundation

/// A board and cursor in the Keychain access group shared by the app and the notification extension.
struct BoardWakeRecord: Codable, Equatable, Sendable {
    var computerID: String
    var savedAt: Date
    var answer: JSONValue

    /// The Keychain account of one computer's record: made of a hash, so that no identity is an account name.
    static func key(for computerID: String, app: Bool = false) -> String {
        let prefix = app ? "dudu.boardbase." : "dudu.boardwake."
        return prefix + SHA256.hash(data: Data(computerID.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    func write(to store: any BoardWakeStore = KeychainVault(), app: Bool = false) async throws {
        try await store.save(try JSONEncoder().encode(self), for: Self.key(for: computerID, app: app))
    }

    static func read(computerID: String, from store: any BoardWakeStore = KeychainVault(), app: Bool = false) async -> BoardWakeRecord? {
        guard let data = try? await store.load(Self.key(for: computerID, app: app)), data.count <= 8 * 1_024 * 1_024,
              let record = try? JSONDecoder().decode(BoardWakeRecord.self, from: data), record.computerID == computerID else { return nil }
        return record
    }

    /// App and extension write separate items. A late write in either process can reuse the last cursor without overwriting the other's rows.
    static func syncBase(computerID: String, from store: any BoardWakeStore = KeychainVault()) async -> BoardWakeRecord? {
        async let app = read(computerID: computerID, from: store, app: true)
        async let notice = read(computerID: computerID, from: store)
        let (foreground, background) = await (app, notice)
        let base = foreground?.answer["syncCursor"]?.stringValue == nil ? nil : foreground
        guard let background, background.answer["syncCursor"]?.stringValue != nil else { return base }
        return background.isNewer(than: base) ? background : base
    }

    func isNewer(than other: BoardWakeRecord?) -> Bool {
        guard let other else { return true }
        return isNewer(than: other.answer["syncCursor"]?.stringValue, at: other.savedAt)
    }

    func isNewer(than cursor: String?, at date: Date) -> Bool {
        Self.isNewer(cursor: answer["syncCursor"]?.stringValue, at: savedAt, than: cursor, at: date)
    }

    static func isNewer(cursor: String?, at date: Date, than base: String?, at baseDate: Date) -> Bool {
        func position(_ cursor: String?) -> (stream: Substring, sequence: Int)? {
            guard let parts = cursor?.split(separator: ":", maxSplits: 1), parts.count == 2,
                  let sequence = Int(parts[1]) else { return nil }
            return (parts[0], sequence)
        }
        if let incoming = position(cursor), let held = position(base), incoming.stream == held.stream {
            return incoming.sequence > held.sequence
        }
        return date > baseDate
    }
}

/// What the notification extension did the last time it ran. Its own log lies in a container that nothing reads, so it leaves this in the Keychain, and the App logs it when it comes to the front
/// (`board.service.last`): whether the extension ran at all, whether it reached the computer, and how long it took.
struct BoardWakeStatus: Codable, Equatable, Sendable {
    var at: Date
    var written: Bool
    /// The log code of the failure, if there was one.
    var failure: String?
    var elapsedMs: Double

    static let key = "dudu.boardwake.status"

    func save(to store: any BoardWakeStore = KeychainVault()) async {
        guard let data = try? JSONEncoder().encode(self) else { return }
        try? await store.save(data, for: Self.key)
    }

    static func load(from store: any BoardWakeStore = KeychainVault()) async -> BoardWakeStatus? {
        guard let data = try? await store.load(key) else { return nil }
        return try? JSONDecoder().decode(BoardWakeStatus.self, from: data)
    }
}

/// Where a `BoardWakeRecord` is kept: the Keychain, or something else in a test.
protocol BoardWakeStore: Sendable {
    func load(_ key: String) async throws -> Data?
    func save(_ data: Data, for key: String) async throws
}

extension KeychainVault: BoardWakeStore {
    func load(_ key: String) async throws -> Data? { try get(key) }
    func save(_ data: Data, for key: String) async throws { try set(data, for: key) }
}
