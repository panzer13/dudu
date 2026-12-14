import Foundation

/// Reading the board once, for a phone that is away (owner, 2026-11-22). The App does it when a silent push wakes it (`BoardWake`), and the notification extension does it when a notice of a
/// reply arrives (`DuduNotificationService`), also when the App was swiped away and iOS will not wake it. Both compile this file: it needs only the saved computers, the network client and the
/// shared record. A read of the list, never a read receipt.
enum BoardWakeFetch {
    /// The seconds the whole job may take: iOS gives an extension and a woken App about thirty before it stops them.
    static let budgetSeconds: UInt64 = 22

    /// The computer a wake push or a notice names, or nil for any other push.
    static func computerID(in userInfo: [AnyHashable: Any]) -> String? {
        guard let value = userInfo["dudu"] as? [String: Any],
              value["version"] as? Int == 1, value["kind"] as? String == "board",
              let computer = value["computerId"] as? String,
              !computer.isEmpty, computer.utf8.count <= 128 else { return nil }
        return computer
    }

    /// What one read of the board brought back.
    struct Reading: Sendable {
        /// The phone's own id of the computer (`Computer.id`): the key the board's cache and the shared record are kept under, as `BoardModel` looks for them. A push names the computer by the id
        /// the computer knows itself by (`Computer.computerId`), which is another one: a board written under that id lies where nothing reads it (found 2026-11-22: a board written 0.7 s after
        /// the push was never shown, and opening the App read it again from the computer, 1.5 s later).
        let key: String
        /// The computer's answer to `board.list`, as it came.
        let answer: JSONValue
    }

    /// The computer's answer to `board.list` and the key to keep it under, or nil when this phone does not know the computer. The connection it makes is let go again, whatever happens.
    static func read(
        computerID: String, repository: any DuduComputerStorage, client: any DuduTransport,
        cached: @Sendable (String) async -> JSONValue? = { _ in nil }
    ) async throws -> Reading? {
        let library = try await repository.load()
        guard let computer = library.computers.first(where: { $0.computerId == computerID }) else { return nil }
        let endpoint = try ConnectionEndpoint.saved(computer)
        _ = try await client.connect(
            endpoint: endpoint, expectedComputerId: computerID, generation: 1,
            onEvent: { _ in }, onDisconnect: {}
        )
        do {
            var params: [String: JSONValue] = [
                "tab": .string("all"), "layout": .string("chat"), "filterData": .bool(true),
            ]
            let sync = await client.supportsBoardSync()
            let held = sync ? await cached(computer.id) : nil
            let base = held?["conversations"]?.arrayValue == nil ? nil : held
            if sync { params["sync"] = .bool(true); params["syncCursor"] = base?["syncCursor"] }
            let reply = try await client.request("board.list", params: params, timeoutSeconds: 15)
            var value = try BoardRowPatch.expandSnapshot(reply)
            if sync, value["conversations"]?.arrayValue == nil {
                if let base, let merged = merge(value, into: base) {
                    value = merged
                } else {
                    params["syncCursor"] = nil
                    let full = try await client.request("board.list", params: params, timeoutSeconds: 15)
                    value = try BoardRowPatch.expandSnapshot(full)
                }
            }
            guard value["outcome"]?.stringValue == "success", value["conversations"]?.arrayValue != nil else { throw DuduFailure.protocolError }
            await client.disconnect()
            return Reading(key: computer.id, answer: value)
        } catch {
            await client.disconnect()
            throw error
        }
    }

    private struct WireRow: Decodable, Identifiable, Sendable {
        let id: String
        let value: JSONValue

        init?(value: JSONValue) {
            guard let id = value["id"]?.stringValue, !id.isEmpty else { return nil }
            self.id = id
            self.value = value
        }

        init(from decoder: Decoder) throws {
            guard let row = Self(value: try JSONValue(from: decoder)) else { throw DuduFailure.protocolError }
            self = row
        }
    }

    private static func merge(_ update: JSONValue, into base: JSONValue) -> JSONValue? {
        guard let cursor = base["syncCursor"]?.stringValue,
              let next = update["syncCursor"]?.stringValue,
              let previous = base["conversations"]?.arrayValue else { return nil }
        if update["unchanged"]?.boolValue == true { return next == cursor ? base : nil }
        guard update["syncBase"]?.stringValue == cursor, next != cursor, var result = update.objectValue else { return nil }
        let rows: [JSONValue]?
        if let changed = result.removeValue(forKey: "rowPatches") {
            rows = try? mergeFields(changed, into: previous)
        } else if let changed = result.removeValue(forKey: "patches") {
            rows = mergeOrdered(changed, into: previous)
        } else {
            return nil
        }
        guard let rows else { return nil }
        result["syncBase"] = nil
        result["conversations"] = .array(rows)
        return .object(result)
    }

    private static func mergeFields(_ changed: JSONValue, into previous: [JSONValue]) throws -> [JSONValue] {
        let patches = try JSONDecoder().decode([BoardRowPatch].self, from: JSONEncoder().encode(changed))
        guard !patches.isEmpty else { throw DuduFailure.protocolError }
        var rows = previous
        for patch in patches {
            rows = try patch.apply(to: rows, id: { $0["id"]?.stringValue }) { held, fields in
                BoardRowPatch.merge(fields, into: held)
            }
        }
        return rows
    }

    private static func mergeOrdered(_ changed: JSONValue, into previous: [JSONValue]) -> [JSONValue]? {
        guard let encoded = try? JSONEncoder().encode(changed),
              let deltas = try? JSONDecoder().decode([ListDelta<WireRow>].self, from: encoded), !deltas.isEmpty else { return nil }
        var rows = previous.compactMap(WireRow.init(value:))
        guard rows.count == previous.count else { return nil }
        for delta in deltas {
            guard let merged = delta.applied(to: rows, replacing: { previous, next in
                guard var object = next.value.objectValue, object["messageRead"] != nil, object["messageEntries"] == nil,
                      next.value["sessionId"] == previous.value["sessionId"] else { return next }
                object["messageEntries"] = previous.value["messageEntries"]
                return WireRow(value: .object(object)) ?? next
            }) else { return nil }
            rows = merged
        }
        return rows.map(\.value)
    }

    /// Reads the board and writes it to the shared record. True if the record was written.
    static func write(
        computerID: String,
        repository: any DuduComputerStorage = ComputerRepository.shared,
        client: any DuduTransport = DuduHTTPClient(background: true),
        store: any BoardWakeStore = KeychainVault(),
        now: @Sendable () -> Date = { Date() }
    ) async -> Bool {
        let started = Date()
        do {
            guard let reading = try await read(computerID: computerID, repository: repository, client: client, cached: { id in
                await BoardWakeRecord.syncBase(computerID: id, from: store)?.answer
            }) else {
                DuduLog.record("board.wake.skip", state: "unknown_computer")
                await BoardWakeStatus(at: now(), written: false, failure: "UNKNOWN_COMPUTER", elapsedMs: Date().timeIntervalSince(started) * 1_000).save(to: store)
                return false
            }
            let result = BoardWakeRecord(computerID: reading.key, savedAt: now(), answer: reading.answer)
            let base = await BoardWakeRecord.syncBase(computerID: reading.key, from: store)
            if result.answer["syncCursor"] != nil, !result.isNewer(than: base) {
                await BoardWakeStatus(at: now(), written: false, failure: nil, elapsedMs: Date().timeIntervalSince(started) * 1_000).save(to: store)
                return false
            }
            try Task.checkCancellation()
            try await result.write(to: store)
            let elapsed = Date().timeIntervalSince(started) * 1_000
            DuduLog.record("board.wake.written", elapsedMs: elapsed)
            await BoardWakeStatus(at: now(), written: true, failure: nil, elapsedMs: elapsed).save(to: store)
            return true
        } catch {
            let elapsed = Date().timeIntervalSince(started) * 1_000
            DuduLog.networkFailure("board.wake.fail", error: error, elapsedMs: elapsed)
            await BoardWakeStatus(at: now(), written: false, failure: (error as? DuduFailure)?.logCode ?? "OTHER", elapsedMs: elapsed).save(to: store)
            return false
        }
    }
}
