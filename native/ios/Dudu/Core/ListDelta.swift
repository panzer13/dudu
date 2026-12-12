import Foundation

/// What changed in a list since the version this phone holds (`board.delta`, `sessions.delta`; host/native-list-delta.mjs): the rows that are new or different, each with the row it comes after in the
/// new list (nil for the first), the ids that are gone, and how many rows the list has now. A computer that has the version the phone says answers this instead of the whole list; one that has not
/// (too old, or from before the plugin started) answers the whole list, as it always did (2026-12-10).
struct ListDelta<Row: Decodable & Identifiable & Sendable>: Decodable, Sendable where Row.ID: Decodable & Sendable {
    struct Upsert: Decodable, Sendable {
        var after: Row.ID?
        var row: Row
    }

    /// The version the delta is relative to: the one the phone sent.
    var base: String?
    var upserts: [Upsert]
    var removed: [Row.ID]
    var count: Int
}

extension ListDelta {
    /// The rows with this delta applied, in the order of the new list; nil when the result is not a list of `count` rows, which means that what the phone holds is not what the delta is relative to,
    /// and is the cue to read the whole list.
    func applied(to rows: [Row], replacing: ((Row, Row) -> Row)? = nil) -> [Row]? {
        let gone = Set(removed)
        let replaced = Set(upserts.map(\.row.id))
        let held = Set(rows.map(\.id))
        guard gone.count == removed.count, replaced.count == upserts.count,
              held.count == rows.count, gone.isSubset(of: held), gone.isDisjoint(with: replaced) else { return nil }
        let previous = replacing == nil ? [:] : Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
        var result = rows.filter { !gone.contains($0.id) && !replaced.contains($0.id) }
        for upsert in upserts {
            var index = 0
            if let after = upsert.after {
                guard let position = result.firstIndex(where: { $0.id == after }) else { return nil }
                index = position + 1
            }
            let row = previous[upsert.row.id].flatMap { replacing?($0, upsert.row) } ?? upsert.row
            result.insert(row, at: index)
        }
        return result.count == count ? result : nil
    }
}

/// Board changes by identity. A null field clears it; the issue object can also be patched by field.
struct BoardRowPatch: Decodable, Sendable {
    let rows: [[String: JSONValue]]
    let removed: [String]
    let count: Int

    func apply<Row>(to held: [Row], id: (Row) -> String?, merge: (Row?, [String: JSONValue]) throws -> Row) throws -> [Row] {
        var byID: [String: Row] = [:]
        var order: [String] = []
        for row in held {
            guard let key = id(row), !key.isEmpty, byID.updateValue(row, forKey: key) == nil else { throw DuduFailure.protocolError }
            order.append(key)
        }
        let gone = Set(removed)
        guard gone.count == removed.count, gone.allSatisfy({ byID[$0] != nil }) else { throw DuduFailure.protocolError }
        for key in gone { byID[key] = nil }
        order.removeAll { gone.contains($0) }
        var changed = Set<String>()
        for patch in rows {
            guard let key = patch["id"]?.stringValue, !key.isEmpty, !gone.contains(key), changed.insert(key).inserted else {
                throw DuduFailure.protocolError
            }
            if byID[key] == nil { order.append(key) }
            byID[key] = try merge(byID[key], patch)
        }
        guard byID.count == count else { throw DuduFailure.protocolError }
        return order.compactMap { byID[$0] }
    }

    static func merge(_ fields: [String: JSONValue], into previous: JSONValue?) -> JSONValue {
        var result = previous?.objectValue ?? [:]
        for (key, value) in fields {
            if key == "issue", let edits = value.objectValue, var issue = result[key]?.objectValue {
                for (field, edited) in edits { issue[field] = edited == .null ? nil : edited }
                result[key] = .object(issue)
            } else {
                result[key] = value == .null ? nil : value
            }
        }
        return .object(result)
    }

    static func expandSnapshot(_ value: JSONValue) throws -> JSONValue {
        guard var snapshot = value.objectValue, let compact = snapshot.removeValue(forKey: "compactRows") else { return value }
        guard let rows = compact.arrayValue, snapshot["pins"]?.arrayValue != nil else { throw DuduFailure.protocolError }
        snapshot["conversations"] = .array(try rows.map { row in
            guard var fields = row.objectValue else { throw DuduFailure.protocolError }
            if var issue = fields["issue"]?.objectValue {
                if issue["id"] == nil, let id = fields["id"]?.stringValue, id.hasPrefix("issue:"),
                   let number = Int(id.dropFirst("issue:".count)) {
                    issue["id"] = .number(Double(number))
                }
                issue["title"] = issue["title"] ?? fields["title"]
                issue["sessionId"] = issue["sessionId"] ?? fields["sessionId"]
                issue["statusType"] = issue["statusType"] ?? issue["status"]
                issue["priority"] = issue["priority"] ?? .string("none")
                fields["issue"] = .object(issue)
            }
            fields["sessionState"] = fields["sessionState"] ?? .string("idle")
            fields["deepSleep"] = fields["deepSleep"] ?? .bool(false)
            fields["readSeq"] = fields["readSeq"] ?? .number(-1)
            return .object(fields)
        })
        return .object(snapshot)
    }
}
