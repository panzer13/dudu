import Foundation
import Network

protocol ConnectionNetworkMonitoring: Sendable {
    func start(onChange: @escaping @Sendable () -> Void)
}

/// A path callback can repeat while requests start and stop. Only a change in
/// reachability or the interfaces carrying traffic warrants selecting another route.
struct ConnectionNetworkPathChanges {
    struct State: Equatable {
        let isReachable: Bool
        let interfaces: Set<String>
    }

    private var previous: State?

    mutating func update(_ state: State) -> Bool {
        let changed = previous.map { $0 != state } ?? false
        previous = state
        return changed
    }
}

/// NWPathMonitor delivers changes on one private queue. The first snapshot belongs
/// to ordinary startup; subsequent equivalent snapshots must not interrupt it.
final class ConnectionNetworkMonitor: ConnectionNetworkMonitoring, @unchecked Sendable {
    private let monitor = NWPathMonitor()
    private let queue = DispatchQueue(label: "dudu.connection.path", qos: .utility)
    private var changes = ConnectionNetworkPathChanges()
    private var lastDetail = ""

    /// What a path can carry, as dot-separated flags (2026-12-10, to tell why a request on cellular was refused): `sat`, `unsat` or `req`; why it is not satisfied (`cellden`, `wifiden`, `landen`);
    /// `v4` and `v6` when it can carry that protocol, `dns`, `exp` (costs money: cellular or a hotspot) and `con` (Low Data Mode). Flags only: no address, no interface name, at most 31 characters.
    static func detail(of path: NWPath) -> String {
        var parts: [String]
        switch path.status {
        case .satisfied: parts = ["sat"]
        case .requiresConnection: parts = ["req"]
        default: parts = ["unsat"]
        }
        if path.status == .unsatisfied {
            switch path.unsatisfiedReason {
            case .cellularDenied: parts.append("cellden")
            case .wifiDenied: parts.append("wifiden")
            case .localNetworkDenied: parts.append("landen")
            default: break
            }
        }
        if path.supportsIPv4 { parts.append("v4") }
        if path.supportsIPv6 { parts.append("v6") }
        if path.supportsDNS { parts.append("dns") }
        if path.isExpensive { parts.append("exp") }
        if path.isConstrained { parts.append("con") }
        return parts.joined(separator: ".")
    }

    func start(onChange: @escaping @Sendable () -> Void) {
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            // A path can change what it carries (IPv4, IPv6, DNS) with the same interfaces, which the check below does not count as a change of route: it is still worth a line.
            let detail = Self.detail(of: path)
            if detail != self.lastDetail {
                self.lastDetail = detail
                DuduLog.record("network.path.detail", state: detail)
            }
            let kinds: [(NWInterface.InterfaceType, String)] = [
                (.wifi, "wifi"), (.cellular, "cellular"), (.wiredEthernet, "wired"),
                (.loopback, "loopback"), (.other, "other")
            ]
            let interfaces = Set(kinds.compactMap { path.usesInterfaceType($0.0) ? $0.1 : nil })
            let state = ConnectionNetworkPathChanges.State(
                isReachable: path.status == .satisfied, interfaces: interfaces
            )
            guard self.changes.update(state) else { return }
            DuduLog.record(
                "network.path.observed",
                state: state.isReachable ? interfaces.sorted().joined(separator: ".") : "unreachable"
            )
            onChange()
        }
        monitor.start(queue: queue)
    }

    deinit { monitor.cancel() }
}
