import Foundation
import Darwin

enum ConnectionAddressKind: String, Codable, Sendable {
    case lan
    case internet = "public"
    /// The free relay server (docs/relay.md): for a computer the phone cannot reach any other way. The App builds its address from the computer's Relay id (`RelayRoute`); it is never typed, shown or copied.
    case relay

    /// The order the routes are tried in: the local network, then the public address, and Relay last.
    static let inOrderOfUse: [ConnectionAddressKind] = [.lan, .internet, .relay]
}

/// Relay's one address shape and its one name. The server's domain is written here and nowhere else in the App (the plugin and `relay/` carry the same); a computer is `<id>.<domain>`, where the id is its Relay id
/// from the pairing link (`relay=`) or the connect answer. What the person is shown for the route is `name`, never the address.
enum RelayRoute {
    static let rootDomain = "dudu-relay.nature-lang.cn"
    /// A proper name, not a sentence: it is not translated.
    static let name = "Relay"

    /// The id of a computer's Relay route: the first 16 characters of its key's hash, in lower-case base32.
    static func isHostID(_ value: String) -> Bool {
        value.range(of: #"^[a-z2-7]{16}$"#, options: .regularExpression) != nil
    }

    static func route(hostID: String) -> ConnectionAddress? {
        isHostID(hostID) ? ConnectionAddress(kind: .relay, url: "https://\(hostID).\(rootDomain)") : nil
    }

    /// The Relay id in a host name, when the host is one of Relay's.
    static func hostID(inHost host: String) -> String? {
        let host = host.lowercased()
        let suffix = ".\(rootDomain)"
        guard host.hasSuffix(suffix) else { return nil }
        let id = String(host.dropLast(suffix.count))
        return isHostID(id) ? id : nil
    }

    /// The route a pairing link names with `relay=<id>`: one item only, and an id of the right shape. Anything else is ignored (the link works without it).
    static func route(inLinkItems items: [URLQueryItem]) -> ConnectionAddress? {
        let named = items.filter { $0.name == "relay" }
        guard named.count == 1, let id = named[0].value else { return nil }
        return route(hostID: id)
    }
}

struct ConnectionAddress: Codable, Sendable, Equatable, Hashable, Identifiable {
    var kind: ConnectionAddressKind
    var url: String
    var id: String { url }

    static func normalized(_ input: String, kind: ConnectionAddressKind? = nil) throws -> ConnectionAddress {
        guard var parts = URLComponents(string: input.trimmingCharacters(in: .whitespacesAndNewlines)),
              let host = parts.host, !host.isEmpty,
              let scheme = parts.scheme?.lowercased(), scheme == "http" || scheme == "https",
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              ["", "/"].contains(parts.path) else { throw DuduFailure.invalidLink }
        parts.scheme = scheme
        parts.host = host.lowercased()
        parts.path = ""
        guard let url = parts.string else { throw DuduFailure.invalidLink }
        // A host of Relay's is the relay route, whatever a link or an old record called it; and only a host of Relay's is: the App connects to no other address as Relay.
        if RelayRoute.hostID(inHost: host) != nil {
            guard scheme == "https", parts.port == nil else { throw DuduFailure.invalidLink }
            return ConnectionAddress(kind: .relay, url: url)
        }
        if kind == .relay { throw DuduFailure.invalidLink }
        return ConnectionAddress(kind: kind ?? (ConnectionEndpoint.isLocalHost(host) ? .lan : .internet), url: url)
    }

    /// A computer's addresses after the person edited the LAN and public ones: the edited ones (at least one of them, as before), then the computer's own Relay route, which the person cannot see or edit and
    /// which saving must not lose.
    static func edited(_ edited: [ConnectionAddress], keepingRelayOf current: [ConnectionAddress]) throws -> [ConnectionAddress] {
        let own = try validated(edited.filter { $0.kind != .relay })
        return try validated(own + current.filter { $0.kind == .relay })
    }

    static func validated(_ addresses: [ConnectionAddress]) throws -> [ConnectionAddress] {
        guard !addresses.isEmpty, addresses.count <= 33 else { throw DuduFailure.invalidLink }
        var result: [ConnectionAddress] = []
        for address in addresses {
            let route = try normalized(address.url, kind: address.kind)
            if let previous = result.first(where: { $0.url == route.url }) {
                guard previous.kind == route.kind else { throw DuduFailure.invalidLink }
            } else {
                result.append(route)
            }
        }
        let relayCount = result.filter { $0.kind == .relay }.count
        guard relayCount <= 1, result.count - relayCount <= 32 else { throw DuduFailure.invalidLink }
        return result
    }
}

struct ConnectionEndpoint: Sendable {
    var originalURL: String
    var httpURL: URL
    let token: String
    var computerId: String?
    let name: String
    var addresses: [ConnectionAddress]
    var probeId: String?
    var addressesEdited = false
    /// The limits of the active connection. These are read from `ready` and never saved.
    var textOnly = false
    var relayImages = false

    /// The computer's Relay id from its connect answer: the route is added when the computer has none yet (one paired before Relay existed gains it on its next connect, without a new link), and replaces
    /// the one that names another id (the computer's key changed). An id of the wrong shape is ignored. A computer that does not say one keeps the route it has.
    mutating func adoptRelay(hostID: String?, enabled: Bool? = nil) {
        if enabled == false {
            addresses.removeAll { $0.kind == .relay }
            return
        }
        guard let hostID, let route = RelayRoute.route(hostID: hostID) else { return }
        addresses.removeAll { $0.kind == .relay && $0 != route }
        if !addresses.contains(route) { addresses.append(route) }
    }

    mutating func syncRoutes(from routes: [ConnectionAddress], relayHostID: String?, relayEnabled: Bool?) throws {
        let known = try ConnectionAddress.validated(routes.filter { $0.kind != .relay })
        // The current origin can keep serving this connection after it is removed from the saved routes.
        addresses = try ConnectionAddress.validated(known + addresses.filter { $0.kind == .relay })
        adoptRelay(hostID: relayHostID, enabled: relayEnabled)
        addressesEdited = false
    }

    static func parse(_ input: String, name overrideName: String = "") throws -> ConnectionEndpoint {
        guard input.utf8.count <= 128 * 1024 else { throw DuduFailure.invalidLink }
        let unwrapped = try unwrapAppLink(input.trimmingCharacters(in: .whitespacesAndNewlines))
        guard var components = URLComponents(string: unwrapped),
              let scheme = components.scheme?.lowercased(),
              let host = components.host,
              !host.isEmpty,
              components.user == nil,
              components.password == nil,
              components.fragment == nil
        else { throw DuduFailure.invalidLink }

        let items = components.queryItems ?? []
        let pairItems = items.filter { $0.name == "pair" }
        guard pairItems.count == 1,
              let token = pairItems[0].value,
              token.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil
        else { throw DuduFailure.missingCredential }

        let computerItems = items.filter { $0.name == "computer" }
        guard computerItems.count <= 1 else { throw DuduFailure.invalidLink }
        let computerId = computerItems.first?.value
        if let computerId,
           (computerId.isEmpty || computerId.count > 100
            || computerId.range(of: #"^[A-Za-z0-9_-]+$"#, options: .regularExpression) == nil) {
            throw DuduFailure.invalidLink
        }
        let devices = items.filter { $0.name == "device" }
        guard devices.count <= 1 else { throw DuduFailure.invalidLink }
        let probeId = devices.first?.value
        if let probeId {
            guard computerId != nil, validIdentity(probeId) else { throw DuduFailure.invalidLink }
        }

        let qrName = items.first(where: { $0.name == "name" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
        let chosenName = overrideName.trimmingCharacters(in: .whitespacesAndNewlines)
        let displayName = String((chosenName.isEmpty ? (qrName?.isEmpty == false ? qrName! : host) : chosenName).prefix(80))

        let isLAN = isLocalHost(host)
        let httpScheme: String
        // Legacy pairing links are normalized here; the native client always speaks HTTP(S).
        switch scheme {
        case "https", "wss":
            httpScheme = "https"
        case "http":
            httpScheme = "http"
        case "ws":
            guard isLAN else { throw DuduFailure.insecurePublicConnection }
            httpScheme = "http"
        default:
            throw DuduFailure.invalidLink
        }

        let path = components.path.isEmpty ? "/" : components.path
        guard path == "/" || path == "/api/remote.mux" else {
            throw DuduFailure.invalidLink
        }
        components.scheme = httpScheme
        components.path = ""
        components.fragment = nil
        if isLAN, components.port == 3097 || components.port == 3107 {
            components.port = 3170
        }
        var stored = components
        stored.path = "/"
        guard let storedURL = stored.url else { throw DuduFailure.invalidLink }
        var httpComponents = components
        // Credentials stay in the Authorization header, never in API request URLs.
        httpComponents.query = nil
        guard let httpURL = httpComponents.url else { throw DuduFailure.invalidLink }
        let routeItems = items.filter { $0.name == "lan" || $0.name == "public" }
        if !routeItems.isEmpty, probeId == nil { throw DuduFailure.invalidLink }
        var routes = try routeItems.map { item -> ConnectionAddress in
            guard let value = item.value, let kind = ConnectionAddressKind(rawValue: item.name) else {
                throw DuduFailure.invalidLink
            }
            return try ConnectionAddress.normalized(value, kind: kind)
        }
        var origin = httpComponents
        origin.path = ""
        guard let originURL = origin.string else { throw DuduFailure.invalidLink }
        if !routes.contains(where: { $0.url == originURL }) {
            routes.insert(try ConnectionAddress.normalized(originURL), at: 0)
        }
        // Relay comes after the LAN and public routes, and only where the routes can be verified (a link with a device id). A link that says it wrongly is still a link.
        if probeId != nil, let relay = RelayRoute.route(inLinkItems: items), !routes.contains(relay) {
            routes.append(relay)
        }
        routes = try ConnectionAddress.validated(routes)
        return ConnectionEndpoint(
            originalURL: storedURL.absoluteString,
            httpURL: httpURL,
            token: token,
            computerId: computerId,
            name: displayName,
            addresses: routes,
            probeId: probeId
        )
    }

    static func saved(_ computer: Computer) throws -> ConnectionEndpoint {
        var endpoint = try parse(computer.url, name: computer.name)
        if let storedID = computer.computerId {
            if let linkID = endpoint.computerId, storedID != linkID { throw DuduFailure.identityMismatch }
            endpoint.computerId = storedID
        }
        if let addresses = computer.addresses { endpoint.addresses = try ConnectionAddress.validated(addresses) }
        endpoint.probeId = computer.probeId ?? endpoint.probeId
        endpoint.addressesEdited = computer.addressesEdited == true
        if let id = endpoint.probeId {
            guard endpoint.computerId != nil, validIdentity(id) else { throw DuduFailure.invalidLink }
        }
        return endpoint
    }

    func selecting(_ address: ConnectionAddress) throws -> ConnectionEndpoint {
        let route = try ConnectionAddress.normalized(address.url, kind: address.kind)
        guard var original = URLComponents(string: originalURL),
              var selected = URLComponents(string: route.url) else { throw DuduFailure.invalidLink }
        original.scheme = selected.scheme
        original.host = selected.host
        original.port = selected.port
        original.path = "/"
        selected.path = ""
        guard let stored = original.string, let http = selected.url else { throw DuduFailure.invalidLink }
        var result = self
        result.originalURL = stored
        result.httpURL = http
        return result
    }

    static func validIdentity(_ value: String) -> Bool {
        value.range(of: #"^[A-Za-z0-9_-]{1,100}$"#, options: .regularExpression) != nil
    }

    private static func unwrapAppLink(_ input: String) throws -> String {
        guard let url = URL(string: input),
              let scheme = url.scheme?.lowercased(),
              scheme == "harness-mobile" || scheme == "dudu"
        else { return input }
        guard url.host == "connect" else { throw DuduFailure.invalidLink }
        let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let targets = components?.queryItems?.filter { $0.name == "url" } ?? []
        guard targets.count == 1, let value = targets[0].value, !value.isEmpty else {
            throw DuduFailure.invalidLink
        }
        return value
    }

    fileprivate static func isLocalHost(_ rawHost: String) -> Bool {
        let host = rawHost.lowercased()
            .trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
            .replacingOccurrences(of: #"\.$"#, with: "", options: .regularExpression)
        if host == "localhost" || host.hasSuffix(".localhost") || host.hasSuffix(".local") {
            return true
        }

        var ipv4 = in_addr()
        if host.withCString({ inet_pton(AF_INET, $0, &ipv4) }) == 1 {
            let octets = withUnsafeBytes(of: &ipv4) { Array($0) }
            let first = Int(octets[0])
            let second = Int(octets[1])
            return first == 10 || first == 127
                || (first == 172 && (16...31).contains(second))
                || (first == 192 && second == 168)
                || (first == 169 && second == 254)
                || (first == 100 && (64...127).contains(second))
        }

        var ipv6 = in6_addr()
        if host.withCString({ inet_pton(AF_INET6, $0, &ipv6) }) == 1 {
            let bytes = withUnsafeBytes(of: &ipv6) { Array($0) }
            let loopback = bytes.dropLast().allSatisfy { $0 == 0 } && bytes.last == 1
            let uniqueLocal = (bytes[0] & 0xfe) == 0xfc
            let linkLocal = bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80
            return loopback || uniqueLocal || linkLocal
        }
        return false
    }
}
