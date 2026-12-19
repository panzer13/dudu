import CryptoKit
import Foundation

struct BoardDisplayProperties: Equatable {
    var project = false
    var priority = false
}

/// Presentation choices belong to this phone and its saved computer.
struct BoardDisplayStore {
    var defaults: UserDefaults = .standard

    func load(for computerID: String) -> BoardDisplayProperties {
        let saved = defaults.dictionary(forKey: key(computerID)) ?? [:]
        return BoardDisplayProperties(
            project: saved["project"] as? Bool ?? false,
            priority: saved["priority"] as? Bool ?? false
        )
    }

    func save(_ properties: BoardDisplayProperties, for computerID: String) {
        defaults.set(["project": properties.project, "priority": properties.priority], forKey: key(computerID))
    }

    func remove(for computerID: String) {
        defaults.removeObject(forKey: key(computerID))
    }

    private func key(_ computerID: String) -> String {
        "dudu.board.display." + SHA256.hash(data: Data(computerID.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
