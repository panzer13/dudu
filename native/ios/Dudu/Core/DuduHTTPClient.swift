import Foundation
import CryptoKit

protocol DuduTransport: Sendable {
    func supportsListUpdates() async -> Bool
    func supportsBoardSync() async -> Bool
    func supportsNativeConfig() async -> Bool
    func supportsConversationSync() async -> Bool
    func confirmBoardCursor(_ cursor: String, generation: Int) async
    func confirmConversationCursor(_ cursor: String?, generation: Int) async
    func connect(
        endpoint: ConnectionEndpoint,
        expectedComputerId: String?,
        generation: Int,
        onEvent: @escaping @Sendable (JSONValue) async -> Void,
        onDisconnect: @escaping @Sendable () async -> Void
    ) async throws -> (id: String, name: String)
    func request(_ method: String, params: [String: JSONValue], timeoutSeconds: UInt64) async throws -> JSONValue
    #if !DUDU_APP_EXTENSION
    func uploadFile(_ file: PickedFile, sessionID: String) async throws -> JSONValue
    func downloadVideo(_ parameters: [String: JSONValue]) async throws -> URL
    func videoCover(_ parameters: [String: JSONValue]) async throws -> ConversationImagePayload?
    func videoStream(_ parameters: [String: JSONValue]) async throws -> URL
    #endif
    func disconnect() async
    func disconnect(throughGeneration: Int) async
    func resolvedEndpoint() async -> ConnectionEndpoint?
    func verifyEndpoint(_ endpoint: ConnectionEndpoint) async throws -> ConnectionEndpoint
}

extension DuduTransport {
    func supportsListUpdates() async -> Bool { false }
    func supportsBoardSync() async -> Bool { false }
    func supportsNativeConfig() async -> Bool { false }
    func supportsConversationSync() async -> Bool { false }
    func confirmBoardCursor(_ cursor: String, generation: Int) async {}
    func confirmConversationCursor(_ cursor: String?, generation: Int) async {}
    #if !DUDU_APP_EXTENSION
    func uploadFile(_ file: PickedFile, sessionID: String) async throws -> JSONValue { throw DuduFailure.remote("UNSUPPORTED") }
    func downloadVideo(_ parameters: [String: JSONValue]) async throws -> URL { throw DuduFailure.remote("UNSUPPORTED") }
    func videoCover(_ parameters: [String: JSONValue]) async throws -> ConversationImagePayload? { nil }
    func videoStream(_ parameters: [String: JSONValue]) async throws -> URL { throw DuduFailure.remote("UNSUPPORTED") }
    #endif
    func resolvedEndpoint() async -> ConnectionEndpoint? { nil }
    func verifyEndpoint(_ endpoint: ConnectionEndpoint) async throws -> ConnectionEndpoint {
        throw DuduFailure.remote("AUTH_REQUIRED")
    }
}

/// The computer's answer to `connect`. `textOnly` and `relay` are new and optional (an older computer says neither): they are read leniently, so an answer that says them wrongly is still a connection.
struct HTTPReadyResponse: Decodable, Sendable {
    struct Computer: Decodable, Sendable {
        let id: String
        let name: String
        let addresses: [ConnectionAddress]?
    }

    /// This computer's Relay id: said only when the computer has Relay on and this app said it understands it.
    struct Relay: Decodable, Sendable {
        let hostId: String
    }

    let type: String
    let protocolVersion: Int
    let computer: Computer
    let capabilities: [String]
    let deviceId: String?
    let connectionId: String?
    /// The legacy flag for a restricted Relay connection. An image-enabled Relay also sends `relayImages`.
    let textOnly: Bool?
    let relayImages: Bool?
    let relay: Relay?
    let relayEnabled: Bool?

    enum CodingKeys: String, CodingKey {
        case type, computer, deviceId, connectionId, capabilities, textOnly, relayImages, relay, relayEnabled
        case protocolVersion = "protocol"
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        type = try container.decode(String.self, forKey: .type)
        protocolVersion = try container.decode(Int.self, forKey: .protocolVersion)
        computer = try container.decode(Computer.self, forKey: .computer)
        capabilities = (try? container.decode([String].self, forKey: .capabilities)) ?? []
        deviceId = try container.decodeIfPresent(String.self, forKey: .deviceId)
        connectionId = try? container.decodeIfPresent(String.self, forKey: .connectionId)
        textOnly = try? container.decodeIfPresent(Bool.self, forKey: .textOnly)
        relayImages = try? container.decodeIfPresent(Bool.self, forKey: .relayImages)
        relay = try? container.decodeIfPresent(Relay.self, forKey: .relay)
        relayEnabled = try? container.decodeIfPresent(Bool.self, forKey: .relayEnabled)
    }
}

struct SyncedRoutesPayload: Decodable, Sendable {
    let addresses: [ConnectionAddress]
    let relay: HTTPReadyResponse.Relay?
    let relayEnabled: Bool?

    enum CodingKeys: String, CodingKey {
        case addresses, relay, relayEnabled
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        addresses = try container.decode([ConnectionAddress].self, forKey: .addresses)
        relay = try? container.decodeIfPresent(HTTPReadyResponse.Relay.self, forKey: .relay)
        relayEnabled = try? container.decodeIfPresent(Bool.self, forKey: .relayEnabled)
    }
}

private struct HTTPRouteProbe: Codable {
    let nonce: String
    let deviceId: String
}

private struct HTTPRouteIdentity: Decodable {
    let protocolVersion: Int
    let computerId: String
    let deviceId: String
    let deviceProof: String

    enum CodingKeys: String, CodingKey {
        case computerId, deviceId, deviceProof
        case protocolVersion = "protocol"
    }
}

private struct HTTPRequest: Encodable {
    let id: String
    let method: String
    let params: [String: JSONValue]
}

private struct HTTPRPCError: Decodable {
    let code: String
}

private struct HTTPRPCResponse: Decodable {
    let id: String
    let ok: Bool
    let result: JSONValue?
    let error: HTTPRPCError?
}

private struct HTTPErrorResponse: Decodable {
    let error: HTTPRPCError?
}

private struct HTTPEvent: Decodable {
    let id: Int
    let topic: String
    let params: JSONValue
}

private struct HTTPEventBatch: Decodable {
    let cursor: Int
    let events: [HTTPEvent]
    let board: JSONValue?
    let conversation: JSONValue?
}

private struct HTTPEventsRequest: Encodable {
    let cursor: Int
    let waitMs: Int
    let boardCursor: String?
    let conversationCursor: String?
}

private final class NativeHTTPNoRedirectDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

actor DuduHTTPClient: DuduTransport {
    private struct ActiveConnection {
        let endpoint: ConnectionEndpoint
        let generation: Int
        let connectionId: String?
        let listUpdates: Bool
        let boardSync: Bool
        let nativeConfig: Bool
        let conversationSync: Bool
        let onEvent: @Sendable (JSONValue) async -> Void
        let onDisconnect: @Sendable () async -> Void
        var boardCursor: String?
        var conversationCursor: String?
        var eventsTask: Task<Void, Never>?
    }

    private let session: URLSession
    private let redirectDelegate: NativeHTTPNoRedirectDelegate
    private let background: Bool
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()
    private var active: ActiveConnection?
    private var latestGeneration = 0
    private var connectGateHeld = false
    private var connectWaiters: [CheckedContinuation<Void, Never>] = []

    init(configuration suppliedConfiguration: URLSessionConfiguration = .ephemeral, background: Bool = false) {
        self.background = background
        let configuration = (suppliedConfiguration.copy() as? URLSessionConfiguration)
            ?? suppliedConfiguration
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 35
        redirectDelegate = NativeHTTPNoRedirectDelegate()
        session = URLSession(configuration: configuration, delegate: redirectDelegate, delegateQueue: nil)
    }

    /// What the app says about itself when it connects: its platform, version and build, and the new shapes it understands. The plugin answers an app that says
    /// nothing as the build that was first released (App Store build 143, API v1); an app that says what it understands is given more (host/native-client.mjs).
    /// `settings.rich`: the long-press menus of the settings rows, the 状态 page as drawn on 2026-11-21 (strips, tiles, swatches, progress icons), inline fields.
    /// `board.push`: it reads the board again when the computer says `board.changed` (a turn ended, something was read, an issue changed), instead of waiting for its timer.
    /// `board.latest`: its chat rows are drawn as the plugin sends them, so it may be sent the owner's own last message as a row's preview and time (the newest message of either side).
    /// `board.wake`: while it is away, the computer may send it a silent push when the board changes, and it reads the board and writes it down before it is opened (`BoardWake`).
    /// `notifications.service`: it has a notification extension (`DuduNotificationService`). The plugin does not branch on it today (a notice carries `mutable-content` and `content-available` both); it tells which phones have the extension.
    /// `relay`: it knows Relay's route (`relay=` in a pairing link, `RelayRoute`), and is told `textOnly` on a connection that came through it and the computer's Relay id (`ready.relay`).
    /// `navigation.version`: it keeps the navigation list with the `version` the plugin gave it and sends that back as `known` the next time, so that a list that did not change is not sent again (`unchanged`).
    /// `board.version`: the same for the board (`board.list`): the version it holds goes back as `known`, and a board that did not change is answered `unchanged`.
    /// `sessions.archived`: the list of sessions (`session.list`) comes without the archived ones, which the sidebar does not show unless the person asks, and the archived ones are read apart (`archived: true`), each list with its own version (2026-12-10).
    /// `board.delta`, `sessions.delta`: a board or a list of sessions that changed is answered with the rows that changed since the version the phone holds, and the ids that are gone, not the whole list (2026-12-10).
    /// `inbox.version`: the same for the first page of a tab of the Collector (`inbox.list`): the version it holds goes back as `known`, and a page that did not change is answered `unchanged`.
    /// `sessions.version`: the same for the list of sessions (`session.list`), which answers an object with the list in it when the computer knows it.
    /// `lists.push`: change notifications can carry the board, active sessions and inbox rows that changed.
    /// `board.sync`: resume the board from its own saved cursor, separate from the connection's event cursor.
    /// `connection.id`: scope requests, event polls and disconnects to the exact connection token returned in ready.
    static let capabilities = ["settings.rich", "board.push", "board.latest", "board.wake", "notifications.service", "search.filters", "inbox.forward-note", "issues.models", "conversation.video-links", "conversation.video-stream", "conversation.handoff", "conversation.handoff.pending", "conversation.codex-speed", "relay", "relay.images", "navigation.version", "board.version", "sessions.version", "sessions.archived", "inbox.version", "board.delta", "sessions.delta", "catalog.version", "lists.push", "board.sync", "board.messages", "board.fields", "conversation.sync", "conversation.tools.compact", "conversation.thinking.lazy", "config.v1", "connection.id"]
    private static func declaration(background: Bool) -> Data {
        let info = Bundle.main.infoDictionary ?? [:]
        let app = [
            "platform": "ios",
            "version": info["CFBundleShortVersionString"] as? String ?? "",
            "build": info["CFBundleVersion"] as? String ?? "",
        ]
        var body: [String: Any] = ["app": app, "capabilities": capabilities]
        if background { body["background"] = true }
        return (try? JSONSerialization.data(withJSONObject: body)) ?? Data("{}".utf8)
    }

    func connect(
        endpoint: ConnectionEndpoint,
        expectedComputerId: String?,
        generation: Int,
        onEvent: @escaping @Sendable (JSONValue) async -> Void,
        onDisconnect: @escaping @Sendable () async -> Void
    ) async throws -> (id: String, name: String) {
        guard generation >= latestGeneration else { throw DuduFailure.switchedComputer }
        latestGeneration = generation
        await acquireConnectGate()
        defer { releaseConnectGate() }
        guard generation == latestGeneration else { throw DuduFailure.switchedComputer }

        if let previous = active {
            active = nil
            previous.eventsTask?.cancel()
            _ = try? await perform(
                endpoint: previous.endpoint, route: "disconnect", body: Data("{}".utf8),
                timeout: 5, connectionId: previous.connectionId
            )
        }
        guard generation == latestGeneration else { throw DuduFailure.switchedComputer }

        DuduLog.record("http.connect.begin", state: "connecting")
        DuduLog.record(
            "http.routes",
            counts: [
                "lanAddressCount": endpoint.addresses.filter { $0.kind == .lan }.count,
                "publicAddressCount": endpoint.addresses.filter { $0.kind == .internet }.count
            ],
            state: endpoint.probeId == nil ? "legacy" : "verified"
        )
        let startedAt = Date()
        let selected: (ConnectionEndpoint, HTTPReadyResponse)
        do {
            selected = try await establish(endpoint, expectedComputerId: expectedComputerId, generation: generation)
        } catch {
            DuduLog.networkFailure("http.connect.fail", error: error, elapsedMs: elapsed(since: startedAt))
            throw error
        }
        let (selectedEndpoint, ready) = selected
        guard generation == latestGeneration else {
            _ = try? await perform(
                endpoint: selectedEndpoint, route: "disconnect", body: Data("{}".utf8),
                timeout: 2, connectionId: ready.connectionId
            )
            throw DuduFailure.switchedComputer
        }

        active = ActiveConnection(
            endpoint: selectedEndpoint,
            generation: generation,
            connectionId: ready.connectionId,
            listUpdates: ready.capabilities.contains("lists.push"),
            boardSync: ready.capabilities.contains("board.sync"),
            nativeConfig: ready.capabilities.contains("config.v1"),
            conversationSync: ready.capabilities.contains("conversation.sync"),
            onEvent: onEvent,
            onDisconnect: onDisconnect
        )
        // Ephemeral background fetches (silent push / notification extension) only read the board and never consume events.
        if !background {
            let eventsTask = Task { [weak self] in
                guard let self else { return }
                await self.pollEvents(generation: generation)
            }
            active?.eventsTask = eventsTask
        }
        if let origin = try? ConnectionAddress.normalized(selectedEndpoint.httpURL.absoluteString),
           let route = selectedEndpoint.addresses.first(where: { $0.url == origin.url }) {
            DuduLog.record("http.route.selected", state: route.kind.rawValue)
        }
        DuduLog.record("http.connect.ready", elapsedMs: elapsed(since: startedAt), state: "connected")
        return (ready.computer.id, ready.computer.name)
    }

    func resolvedEndpoint() async -> ConnectionEndpoint? { active?.endpoint }
    func supportsListUpdates() async -> Bool { active?.listUpdates == true }
    func supportsBoardSync() async -> Bool { active?.boardSync == true }
    func supportsNativeConfig() async -> Bool { active?.nativeConfig == true }
    func supportsConversationSync() async -> Bool { active?.conversationSync == true }

    func confirmBoardCursor(_ cursor: String, generation: Int) async {
        guard active?.generation == generation, active?.boardSync == true else { return }
        active?.boardCursor = cursor
    }

    func confirmConversationCursor(_ cursor: String?, generation: Int) async {
        guard active?.generation == generation else { return }
        active?.conversationCursor = cursor
    }

    /// Used by the address editor too. It verifies identity without changing the active connection.
    func verifyEndpoint(_ endpoint: ConnectionEndpoint) async throws -> ConnectionEndpoint {
        guard endpoint.probeId != nil, endpoint.computerId != nil else {
            throw DuduFailure.remote("AUTH_REQUIRED")
        }
        var failure = DuduFailure.connectionFailed
        for kind in ConnectionAddressKind.inOrderOfUse {
            let routes = endpoint.addresses.filter { $0.kind == kind }
            guard !routes.isEmpty else { continue }
            do { return try endpoint.selecting(await firstVerified(routes, endpoint: endpoint)) }
            catch is CancellationError { throw CancellationError() }
            catch { failure = preferredFailure(failure, error) }
        }
        throw routeFailure(failure, endpoint: endpoint)
    }

    private func establish(
        _ endpoint: ConnectionEndpoint,
        expectedComputerId: String?,
        generation: Int
    ) async throws -> (ConnectionEndpoint, HTTPReadyResponse) {
        // Old pairings may authenticate only at their already saved origin. The ready response
        // upgrades them with a probe ID and routes before a different origin may receive a credential.
        if endpoint.probeId == nil {
            let upgraded = try await connectCandidate(
                endpoint, expectedComputerId: expectedComputerId, generation: generation
            )
            let current = try ConnectionAddress.normalized(endpoint.httpURL.absoluteString)
            guard upgraded.0.probeId != nil, current.kind != .lan,
                  upgraded.0.addresses.contains(where: { $0.kind == .lan }) else { return upgraded }
            return try await establish(upgraded.0, expectedComputerId: expectedComputerId, generation: generation)
        }
        guard endpoint.computerId != nil else { throw DuduFailure.invalidLink }
        var failure = DuduFailure.connectionFailed
        for kind in ConnectionAddressKind.inOrderOfUse {
            var remaining = endpoint.addresses.filter { $0.kind == kind }
            while !remaining.isEmpty {
                try Task.checkCancellation()
                guard generation == latestGeneration else { throw DuduFailure.switchedComputer }
                let route: ConnectionAddress
                do { route = try await firstVerified(remaining, endpoint: endpoint) }
                catch is CancellationError { throw CancellationError() }
                catch { failure = preferredFailure(failure, error); break }
                remaining.removeAll { $0.url == route.url }
                do {
                    return try await connectCandidate(
                        endpoint.selecting(route), expectedComputerId: expectedComputerId, generation: generation
                    )
                } catch is CancellationError { throw CancellationError() }
                catch let error as DuduFailure where !error.shouldRetryConnection { throw error }
                catch { failure = preferredFailure(failure, error) }
            }
        }
        throw routeFailure(failure, endpoint: endpoint)
    }

    private func connectCandidate(
        _ endpoint: ConnectionEndpoint,
        expectedComputerId: String?,
        generation: Int
    ) async throws -> (ConnectionEndpoint, HTTPReadyResponse) {
        try Task.checkCancellation()
        guard generation == latestGeneration else { throw DuduFailure.switchedComputer }
        let data: Data
        let response: HTTPURLResponse
        do {
            (data, response) = try await perform(
                endpoint: endpoint, route: "connect", body: Self.declaration(background: background), timeout: 12
            )
        } catch {
            if !background, generation == latestGeneration {
                // Finish cleanup before trying another route of this same device.
                _ = try? await perform(endpoint: endpoint, route: "disconnect", body: Data("{}".utf8), timeout: 2)
            }
            throw error
        }
        guard response.statusCode == 200 else { throw remoteFailure(data: data, status: response.statusCode) }
        guard data.count <= 128 * 1024,
              let ready = try? decoder.decode(HTTPReadyResponse.self, from: data),
              ready.type == "ready", ready.protocolVersion == 1,
              ConnectionEndpoint.validIdentity(ready.computer.id), !ready.computer.name.isEmpty else {
            throw DuduFailure.protocolError
        }
        if let expectedComputerId, expectedComputerId != ready.computer.id {
            _ = try? await perform(
                endpoint: endpoint, route: "disconnect", body: Data("{}".utf8),
                timeout: 2, connectionId: ready.connectionId
            )
            throw DuduFailure.identityMismatch
        }
        if let expectedDevice = endpoint.probeId, ready.deviceId != expectedDevice {
            throw DuduFailure.identityMismatch
        }
        var resolved = endpoint
        resolved.computerId = ready.computer.id
        if let id = ready.deviceId {
            guard ConnectionEndpoint.validIdentity(id) else { throw DuduFailure.protocolError }
            resolved.probeId = id
        }
        if let routes = ready.computer.addresses {
            try resolved.syncRoutes(from: routes, relayHostID: ready.relay?.hostId, relayEnabled: ready.relayEnabled)
        } else {
            resolved.adoptRelay(hostID: ready.relay?.hostId, enabled: ready.relayEnabled)
            resolved.addressesEdited = false
        }
        resolved.textOnly = ready.textOnly == true
        resolved.relayImages = resolved.textOnly && ready.relayImages == true
        return (resolved, ready)
    }

    private func firstVerified(
        _ routes: [ConnectionAddress], endpoint: ConnectionEndpoint
    ) async throws -> ConnectionAddress {
        try Task.checkCancellation()
        return try await withThrowingTaskGroup(of: Result<ConnectionAddress, DuduFailure>.self) { group in
            for route in routes {
                group.addTask { [self] in
                    do {
                        try await probe(route, endpoint: endpoint)
                        return .success(route)
                    } catch {
                        return .failure((error as? DuduFailure) ?? .connectionFailed)
                    }
                }
            }
            var failure = DuduFailure.connectionFailed
            while let result = try await group.next() {
                try Task.checkCancellation()
                switch result {
                case let .success(route):
                    group.cancelAll()
                    return route
                case let .failure(error):
                    failure = preferredFailure(failure, error)
                }
            }
            throw failure
        }
    }

    private func probe(_ route: ConnectionAddress, endpoint: ConnectionEndpoint) async throws {
        guard let deviceId = endpoint.probeId, let computerId = endpoint.computerId,
              var parts = URLComponents(string: route.url) else { throw DuduFailure.invalidLink }
        parts.path = "/api/v1/probe"
        guard let url = parts.url else { throw DuduFailure.invalidLink }
        let nonce = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData,
                                 timeoutInterval: route.kind == .lan ? 2 : 5)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.setValue(L10n.acceptLanguage, forHTTPHeaderField: "Accept-Language")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(HTTPRouteProbe(nonce: nonce, deviceId: deviceId))
        // This request intentionally has no Authorization header, pairing token or URL query.
        let data: Data
        let response: URLResponse
        // How long a refusal took says whether it came from this phone (a few milliseconds: no route) or from the way out (a round trip).
        let began = ProcessInfo.processInfo.systemUptime
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            if !Task.isCancelled {
                DuduLog.networkFailure("http.probe.\(route.kind.rawValue).fail", error: error,
                                       elapsedMs: (ProcessInfo.processInfo.systemUptime - began) * 1_000)
            }
            throw error
        }
        try Task.checkCancellation()
        guard let response = response as? HTTPURLResponse else { throw DuduFailure.protocolError }
        if response.statusCode == 401 { throw DuduFailure.remote("AUTH_FAILED") }
        guard response.statusCode == 200, data.count <= 4096,
              let identity = try? JSONDecoder().decode(HTTPRouteIdentity.self, from: data),
              identity.protocolVersion == 1 else { throw DuduFailure.protocolError }
        guard identity.computerId == computerId, identity.deviceId == deviceId,
              identity.deviceProof.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil,
              let proof = Data(base64Encoded: identity.deviceProof.replacingOccurrences(of: "-", with: "+")
                .replacingOccurrences(of: "_", with: "/") + "=") else { throw DuduFailure.identityMismatch }
        let key = SymmetricKey(data: Data(SHA256.hash(data: Data(endpoint.token.utf8))))
        let message = Data("dudu-route:v1:\(nonce):\(computerId):\(deviceId)".utf8)
        guard HMAC<SHA256>.isValidAuthenticationCode(proof, authenticating: message, using: key) else {
            throw DuduFailure.identityMismatch
        }
    }

    private func preferredFailure(_ previous: DuduFailure, _ error: Error) -> DuduFailure {
        let next = (error as? DuduFailure) ?? .connectionFailed
        if !next.shouldRetryConnection { return next }
        return previous.shouldRetryConnection ? next : previous
    }

    private func routeFailure(_ failure: DuduFailure, endpoint: ConnectionEndpoint) -> DuduFailure {
        if failure == .connectionFailed || failure == .timedOut {
            guard endpoint.addresses.contains(where: { $0.kind == .lan }) else { return failure }
            // "Only the LAN address" is said of a computer with no other route: neither a public address nor Relay.
            return .routesUnavailable(onlyLAN: !endpoint.addresses.contains(where: { $0.kind != .lan }))
        }
        return failure
    }

    func request(_ method: String, params: [String: JSONValue], timeoutSeconds: UInt64) async throws -> JSONValue {
        try Task.checkCancellation()
        guard let connection = active, connection.generation == latestGeneration else {
            throw DuduFailure.disconnected
        }
        let requestID = UUID().uuidString.lowercased()
        let body = try encoder.encode(HTTPRequest(id: requestID, method: method, params: params))
        let startedAt = Date()
        var receivedResponse = false
        do {
            let (data, response) = try await perform(
                endpoint: connection.endpoint,
                route: "request",
                body: body,
                timeout: TimeInterval(max(1, min(timeoutSeconds, 300))),
                connectionId: connection.connectionId
            )
            receivedResponse = true
            guard response.statusCode == 200 else {
                let failure = remoteFailure(data: data, status: response.statusCode)
                if isTerminalConnectionFailure(failure) {
                    await failConnection(generation: connection.generation)
                }
                throw failure
            }
            guard let envelope = try? decoder.decode(HTTPRPCResponse.self, from: data),
                  envelope.id == requestID else {
                throw DuduFailure.protocolError
            }
            guard envelope.ok else {
                throw DuduFailure.remoteCode(envelope.error?.code)
            }
            guard let result = envelope.result else { throw DuduFailure.protocolError }
            guard active?.generation == connection.generation,
                  latestGeneration == connection.generation else {
                throw DuduFailure.switchedComputer
            }
            DuduLog.record(
                "http.request.complete", method: method, requestId: requestID,
                elapsedMs: elapsed(since: startedAt)
            )
            return result
        } catch is CancellationError {
            // A disappearing history row cancels its own file/image request, not the connection.
            throw CancellationError()
        } catch {
            try Task.checkCancellation()
            let failure = normalizedFailure(error, method: method)
            DuduLog.networkFailure(
                "http.request.fail", error: failure, method: method, requestId: requestID,
                elapsedMs: elapsed(since: startedAt)
            )
            // A stalled cellular route need not change NWPath. Retry the connection
            // after a transport timeout, while keeping a server's RPC timeout local.
            let routeTimedOut = !receivedResponse && (failure == .timedOut || failure == .resultUnknown)
            if isTerminalConnectionFailure(failure) || routeTimedOut {
                await failConnection(generation: connection.generation)
            }
            throw failure
        }
    }

    #if !DUDU_APP_EXTENSION
    func uploadFile(_ file: PickedFile, sessionID: String) async throws -> JSONValue {
        guard let connection = active, connection.generation == latestGeneration else { throw DuduFailure.disconnected }
        let id = UUID().uuidString.lowercased()
        var request = try fileRequest(connection.endpoint, route: "file/upload", id: id, connectionId: connection.connectionId)
        guard var components = URLComponents(url: request.url!, resolvingAgainstBaseURL: false) else { throw DuduFailure.invalidLink }
        components.queryItems = [.init(name: "id", value: sessionID), .init(name: "name", value: file.name)]
        request.url = components.url
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        let started = Date()
        do {
            let (data, response) = try await session.upload(for: request, fromFile: file.url)
            try Task.checkCancellation()
            guard let response = response as? HTTPURLResponse else { throw DuduFailure.protocolError }
            guard response.statusCode == 200 else {
                if response.statusCode == 404 { throw DuduFailure.remote("UNSUPPORTED") }
                // A forwarding server in front of the computer (nginx and the like) refuses a body over its limit with an HTML page, not our JSON.
                if response.statusCode == 413 { throw DuduFailure.remote("LIMIT_EXCEEDED") }
                throw remoteFailure(data: data, status: response.statusCode)
            }
            guard let envelope = try? decoder.decode(HTTPRPCResponse.self, from: data), envelope.id == id else { throw DuduFailure.protocolError }
            guard envelope.ok, let result = envelope.result else { throw DuduFailure.remoteCode(envelope.error?.code) }
            guard active?.generation == connection.generation, latestGeneration == connection.generation else { throw DuduFailure.switchedComputer }
            DuduLog.record("http.request.complete", method: "file.upload", requestId: id, elapsedMs: elapsed(since: started))
            return result
        } catch {
            try Task.checkCancellation()
            let failure = normalizedFailure(fileTransferFailure(error), method: "file.upload")
            DuduLog.networkFailure("http.request.fail", error: failure, method: "file.upload", requestId: id, elapsedMs: elapsed(since: started))
            throw failure
        }
    }

    func videoCover(_ parameters: [String: JSONValue]) async throws -> ConversationImagePayload? {
        struct Cover: Decodable { let poster: ConversationImagePayload? }
        do {
            let (data, _) = try await videoRequest("file/video/cover", parameters)
            return try decoder.decode(Cover.self, from: data).poster
        } catch DuduFailure.remote("UNSUPPORTED") {
            return nil
        }
    }

    func videoStream(_ parameters: [String: JSONValue]) async throws -> URL {
        struct Playback: Decodable { let ticket: String }
        let (data, url) = try await videoRequest("file/video/stream", parameters)
        let ticket = try decoder.decode(Playback.self, from: data).ticket
        guard ticket.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil else {
            throw DuduFailure.protocolError
        }
        return url.appendingPathComponent(ticket)
    }

    private func videoRequest(_ route: String, _ parameters: [String: JSONValue]) async throws -> (Data, URL) {
        guard let connection = active else { throw DuduFailure.disconnected }
        let id = UUID().uuidString.lowercased()
        var request = try fileRequest(connection.endpoint, route: route, id: id, connectionId: connection.connectionId)
        guard let url = request.url else { throw DuduFailure.invalidLink }
        request.timeoutInterval = 20
        request.httpBody = try encoder.encode(parameters)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        do {
            let (data, response) = try await session.data(for: request)
            try Task.checkCancellation()
            guard let response = response as? HTTPURLResponse else { throw DuduFailure.protocolError }
            if response.statusCode == 404 { throw DuduFailure.remote("UNSUPPORTED") }
            guard response.statusCode == 200 else { throw remoteFailure(data: data, status: response.statusCode) }
            guard data.count <= 768 * 1024,
                  let envelope = try? decoder.decode(HTTPRPCResponse.self, from: data), envelope.id == id else {
                throw DuduFailure.protocolError
            }
            guard envelope.ok, let result = envelope.result else { throw DuduFailure.remoteCode(envelope.error?.code) }
            guard active?.generation == connection.generation, latestGeneration == connection.generation else {
                throw DuduFailure.switchedComputer
            }
            return (try encoder.encode(result), url)
        } catch {
            try Task.checkCancellation()
            throw fileTransferFailure(error)
        }
    }

    func downloadVideo(_ parameters: [String: JSONValue]) async throws -> URL {
        guard let connection = active, connection.generation == latestGeneration else { throw DuduFailure.disconnected }
        let id = UUID().uuidString.lowercased()
        var request = try fileRequest(connection.endpoint, route: "file/video", id: id, connectionId: connection.connectionId)
        request.httpBody = try encoder.encode(parameters)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("video/*", forHTTPHeaderField: "Accept")
        let started = Date()
        var downloaded: URL?
        do {
            let (temporary, response) = try await session.download(for: request)
            downloaded = temporary
            try Task.checkCancellation()
            guard let response = response as? HTTPURLResponse else { throw DuduFailure.protocolError }
            guard response.statusCode == 200,
                  ["video/mp4", "video/x-m4v", "video/quicktime"].contains(response.mimeType ?? "") else {
                if response.statusCode == 404 { throw DuduFailure.remote("UNSUPPORTED") }
                let size = (try? temporary.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
                let data = size <= 4096 ? (try? Data(contentsOf: temporary)) ?? Data() : Data()
                throw remoteFailure(data: data, status: response.statusCode)
            }
            guard let declared = response.value(forHTTPHeaderField: "X-Dudu-File-Bytes").flatMap(Int.init), declared > 0,
                  try temporary.resourceValues(forKeys: [.fileSizeKey]).fileSize == declared else { throw DuduFailure.protocolError }
            guard active?.generation == connection.generation, latestGeneration == connection.generation else { throw DuduFailure.switchedComputer }
            let directory = VideoPreviewStorage.downloadDirectory
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let saved = directory.appendingPathComponent(UUID().uuidString)
            try FileManager.default.moveItem(at: temporary, to: saved)
            downloaded = nil
            DuduLog.record("http.request.complete", method: "session.attachment", requestId: id, elapsedMs: elapsed(since: started))
            return saved
        } catch {
            if let downloaded { try? FileManager.default.removeItem(at: downloaded) }
            try Task.checkCancellation()
            let failure = normalizedFailure(fileTransferFailure(error), method: "session.attachment")
            DuduLog.networkFailure("http.request.fail", error: failure, method: "session.attachment", requestId: id, elapsedMs: elapsed(since: started))
            throw failure
        }
    }
    #endif

    private func fileRequest(_ endpoint: ConnectionEndpoint, route: String, id: String, connectionId: String? = nil) throws -> URLRequest {
        guard let url = endpointURL(endpoint, route: route) else { throw DuduFailure.invalidLink }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 300)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        request.setValue(L10n.acceptLanguage, forHTTPHeaderField: "Accept-Language")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(id, forHTTPHeaderField: "X-Dudu-Request-ID")
        if let connectionId { request.setValue(connectionId, forHTTPHeaderField: "X-Dudu-Connection-Id") }
        return request
    }

    private func fileTransferFailure(_ error: Error) -> Error {
        if let failure = error as? DuduFailure { return failure }
        return (error as? URLError)?.code == .timedOut ? DuduFailure.timedOut : DuduFailure.connectionFailed
    }

    func disconnect() async {
        let nextGeneration = latestGeneration == Int.max ? Int.max : latestGeneration + 1
        await disconnect(throughGeneration: nextGeneration)
    }

    func disconnect(throughGeneration generation: Int) async {
        latestGeneration = max(latestGeneration, generation)
        guard let connection = active, connection.generation <= generation else { return }
        active = nil
        connection.eventsTask?.cancel()
        _ = try? await perform(
            endpoint: connection.endpoint, route: "disconnect", body: Data("{}".utf8),
            timeout: 5, connectionId: connection.connectionId
        )
        DuduLog.record("http.disconnect", state: "disconnected")
    }

    private func acquireConnectGate() async {
        if !connectGateHeld {
            connectGateHeld = true
            return
        }
        await withCheckedContinuation { connectWaiters.append($0) }
    }

    private func releaseConnectGate() {
        if connectWaiters.isEmpty {
            connectGateHeld = false
        } else {
            connectWaiters.removeFirst().resume()
        }
    }

    private func pollEvents(generation: Int) async {
        var cursor = 0
        var failures = 0
        while !Task.isCancelled, active?.generation == generation, latestGeneration == generation {
            guard let connection = active else { return }
            do {
                let body = try encoder.encode(HTTPEventsRequest(
                    cursor: cursor, waitMs: 25_000, boardCursor: connection.boardCursor,
                    conversationCursor: connection.conversationCursor
                ))
                let (data, response) = try await perform(
                    endpoint: connection.endpoint, route: "events", body: body,
                    timeout: 35, connectionId: connection.connectionId
                )
                guard response.statusCode == 200 else {
                    let failure = remoteFailure(data: data, status: response.statusCode)
                    if isTerminalConnectionFailure(failure) {
                        await failConnection(generation: generation)
                        return
                    }
                    throw failure
                }
                guard let batch = try? decoder.decode(HTTPEventBatch.self, from: data),
                      batch.cursor >= cursor,
                      batch.events.allSatisfy({ $0.id > cursor && $0.id <= batch.cursor }) else {
                    await failConnection(generation: generation)
                    return
                }
                cursor = batch.cursor
                failures = 0
                for item in batch.events {
                    guard active?.generation == generation, latestGeneration == generation,
                          !Task.isCancelled else { return }
                    await connection.onEvent(.object([
                        "type": .string("event"),
                        "topic": .string(item.topic),
                        "params": item.params
                    ]))
                }
                if let conversation = batch.conversation, let requested = connection.conversationCursor,
                   active?.generation == generation, active?.conversationCursor == requested, !Task.isCancelled {
                    await connection.onEvent(.object([
                        "type": .string("event"), "topic": .string("session.sync"), "params": conversation
                    ]))
                }
                if let board = batch.board, let requested = connection.boardCursor,
                   active?.generation == generation, active?.boardCursor == requested, !Task.isCancelled {
                    // The model confirms its cursor when the rows have been applied. In the meantime
                    // the next poll can still receive conversation and notification events.
                    active?.boardCursor = nil
                    await connection.onEvent(.object([
                        "type": .string("event"), "topic": .string("board.sync"), "params": board
                    ]))
                }
            } catch is CancellationError {
                return
            } catch {
                if Task.isCancelled { return }
                failures += 1
                let failure = normalizedFailure(error, method: "session.watch")
                DuduLog.networkFailure("http.events.fail", error: failure)
                if isTerminalConnectionFailure(failure) || failures >= 3 {
                    await failConnection(generation: generation)
                    return
                }
                try? await Task.sleep(for: .seconds(min(1 << failures, 4)))
            }
        }
    }

    private func failConnection(generation: Int) async {
        guard let connection = active, connection.generation == generation else { return }
        active = nil
        connection.eventsTask?.cancel()
        await connection.onDisconnect()
    }

    private func perform(
        endpoint: ConnectionEndpoint,
        route: String,
        body: Data?,
        timeout: TimeInterval,
        connectionId: String? = nil
    ) async throws -> (Data, HTTPURLResponse) {
        guard let url = endpointURL(endpoint, route: route) else { throw DuduFailure.invalidLink }
        var request = URLRequest(
            url: url,
            cachePolicy: .reloadIgnoringLocalCacheData,
            timeoutInterval: timeout
        )
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        request.setValue(L10n.acceptLanguage, forHTTPHeaderField: "Accept-Language")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let connectionId { request.setValue(connectionId, forHTTPHeaderField: "X-Dudu-Connection-Id") }
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        do {
            let (data, response) = try await session.data(for: request)
            guard let response = response as? HTTPURLResponse else { throw DuduFailure.protocolError }
            return (data, response)
        } catch let failure as DuduFailure {
            throw failure
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as URLError where error.code == .cancelled && Task.isCancelled {
            throw CancellationError()
        } catch {
            DuduLog.networkFailure("http.\(route).transport.fail", error: error)
            throw (error as? URLError)?.code == .timedOut ? DuduFailure.timedOut : .connectionFailed
        }
    }

    private func endpointURL(_ endpoint: ConnectionEndpoint, route: String) -> URL? {
        guard ["connect", "disconnect", "events", "request", "file/upload", "file/video", "file/video/cover", "file/video/stream"].contains(route),
              var components = URLComponents(url: endpoint.httpURL, resolvingAgainstBaseURL: false),
              components.query == nil, components.fragment == nil,
              components.user == nil, components.password == nil,
              components.scheme == "http" || components.scheme == "https" else { return nil }
        components.path = "/api/v1/\(route)"
        return components.url
    }

    private func remoteFailure(data: Data, status: Int) -> DuduFailure {
        if let response = try? decoder.decode(HTTPErrorResponse.self, from: data),
           let code = response.error?.code {
            return .remoteCode(code)
        }
        switch status {
        case 401: return .remote("AUTH_FAILED")
        case 409: return .disconnected
        case 429: return .remote("TOO_MANY_REQUESTS")
        default: return .connectionFailed
        }
    }

    private func normalizedFailure(_ error: Error, method: String) -> DuduFailure {
        if let failure = error as? DuduFailure {
            if failure == .timedOut && ["session.send", "assistant.forward", "session.create", "approval.respond"].contains(method) {
                return .resultUnknown
            }
            return failure
        }
        if error is CancellationError { return .disconnected }
        return .connectionFailed
    }

    private func isTerminalConnectionFailure(_ failure: DuduFailure) -> Bool {
        switch failure {
        case .disconnected, .identityMismatch, .protocolError, .connectionFailed:
            return true
        case .remote("AUTH_FAILED"), .remote("UNAUTHORIZED"), .remote("DISCONNECTED"):
            return true
        default:
            return false
        }
    }

    private func elapsed(since start: Date) -> Double {
        max(0, Date().timeIntervalSince(start) * 1_000)
    }
}
