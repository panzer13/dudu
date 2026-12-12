import XCTest
import CryptoKit
@testable import Dudu

/// Relay as a route (docs/relay.md): the link item, the order of the routes, the name shown in place of its address, what a computer's `ready` answer adds, and that a saved route survives an edit.
final class RelayRouteTests: XCTestCase {
    private let token = String(repeating: "a", count: 43)
    private let relayID = "abcdefghijklmnop"
    private var relayURL: String { "https://\(relayID).dudu-relay.nature-lang.cn" }
    private var relayHost: String { "\(relayID).dudu-relay.nature-lang.cn" }

    /// A pairing link of the computer `fixture`: its LAN and public addresses, then `extra`.
    private func link(
        _ extra: [URLQueryItem] = [], lan: String = "http://192.168.1.20:3170", internet: String = "https://remote.example.test"
    ) -> String {
        var parts = URLComponents(string: "\(lan)/")!
        parts.queryItems = [
            URLQueryItem(name: "pair", value: token), URLQueryItem(name: "computer", value: "fixture"),
            URLQueryItem(name: "device", value: "phone"),
            URLQueryItem(name: "lan", value: lan), URLQueryItem(name: "public", value: internet),
        ] + extra
        return parts.string!
    }

    /// The same, at addresses that only the stub below answers on.
    private func fixtureLink(_ extra: [URLQueryItem] = []) -> String {
        link(extra, lan: "http://lan.fixture.invalid:3170", internet: "https://public.fixture.invalid")
    }

    // MARK: The link and the saved routes

    func testALinkWithRelayAddsItAfterTheLANAndPublicRoutes() throws {
        let endpoint = try ConnectionEndpoint.parse(link([URLQueryItem(name: "relay", value: relayID)]))
        XCTAssertEqual(endpoint.addresses.map(\.kind), [.lan, .internet, .relay])
        XCTAssertEqual(endpoint.addresses.last?.url, relayURL)
        XCTAssertEqual(endpoint.httpURL.host, "192.168.1.20", "The link is still opened at its own address.")
        XCTAssertEqual(ConnectionAddressKind.inOrderOfUse, [.lan, .internet, .relay])
    }

    func testALinkWithNoRelayOrABadOneIsStillALinkWithoutIt() throws {
        let bad: [[URLQueryItem]] = [
            [],
            [URLQueryItem(name: "relay", value: "ABCDEFGHIJKLMNOP")],
            [URLQueryItem(name: "relay", value: "abcdefghijklmno")],
            [URLQueryItem(name: "relay", value: "abcdefghijklmnopq")],
            [URLQueryItem(name: "relay", value: "abcdefghijklmn01")],
            [URLQueryItem(name: "relay", value: "")],
            [URLQueryItem(name: "relay", value: nil)],
            [URLQueryItem(name: "relay", value: relayID), URLQueryItem(name: "relay", value: relayID)],
        ]
        for extra in bad {
            let endpoint = try ConnectionEndpoint.parse(link(extra))
            XCTAssertEqual(endpoint.addresses.map(\.kind), [.lan, .internet], "\(extra)")
        }
        // Routes are verified with the device id; a link without one has no use for a route.
        let bare = try ConnectionEndpoint.parse("https://chat.example.test/?pair=\(token)&computer=office&relay=\(relayID)")
        XCTAssertEqual(bare.addresses.map(\.kind), [.internet])
    }

    func testAnAddressOfRelayIsOnlyEverTheRelayRoute() throws {
        XCTAssertEqual(try ConnectionAddress.normalized(relayURL, kind: .internet).kind, .relay)
        XCTAssertEqual(try ConnectionAddress.normalized(relayURL).url, relayURL)
        XCTAssertThrowsError(try ConnectionAddress.normalized("https://example.test", kind: .relay))
        XCTAssertThrowsError(try ConnectionAddress.normalized("http://\(relayHost)"))
    }

    func testSavedComputersWithoutARelayRouteDecodeAndEncodeAsBefore() throws {
        let json = #"{"id":"local","name":"Mac","url":"http://192.168.1.20:3170/?pair=\#(token)&computer=fixture","computerId":"fixture","lastUsedAt":12,"addresses":[{"kind":"lan","url":"http://192.168.1.20:3170"},{"kind":"public","url":"https://remote.example.test"}],"probeId":"phone"}"#
        let computer = try JSONDecoder().decode(Computer.self, from: Data(json.utf8))
        let original = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? NSDictionary
        let again = try JSONSerialization.jsonObject(with: JSONEncoder().encode(computer)) as? NSDictionary
        XCTAssertEqual(again, original)
        XCTAssertEqual(try ConnectionEndpoint.saved(computer).addresses.map(\.kind), [.lan, .internet])

        var withRelay = computer
        withRelay.addresses = (computer.addresses ?? []) + [ConnectionAddress(kind: .relay, url: relayURL)]
        let restored = try JSONDecoder().decode(Computer.self, from: JSONEncoder().encode(withRelay))
        XCTAssertEqual(try ConnectionEndpoint.saved(restored).addresses.map(\.kind), [.lan, .internet, .relay])
    }

    func testSavingEditedAddressesKeepsTheComputersRelayRoute() throws {
        let lan = ConnectionAddress(kind: .lan, url: "http://192.168.1.20:3170")
        let newLAN = ConnectionAddress(kind: .lan, url: "http://192.168.1.30:3170")
        let relay = ConnectionAddress(kind: .relay, url: relayURL)
        let current = [lan, ConnectionAddress(kind: .internet, url: "https://remote.example.test"), relay]
        XCTAssertEqual(try ConnectionAddress.edited([newLAN], keepingRelayOf: current), [newLAN, relay])
        // An edit that leaves no address of its own is no edit, as it always was: Relay does not stand in for them.
        XCTAssertThrowsError(try ConnectionAddress.edited([], keepingRelayOf: current))
        // What the person cannot see is never taken from the edit: the computer's own route stays.
        let other = ConnectionAddress(kind: .relay, url: "https://zzzzzzzzzzzzzzzz.dudu-relay.nature-lang.cn")
        XCTAssertEqual(try ConnectionAddress.edited([newLAN, other], keepingRelayOf: current), [newLAN, relay])
    }

    // MARK: What the person is shown

    func testRelayIsShownByItsNameAndItsAddressNeverAppears() throws {
        let saved = "\(relayURL)/?pair=\(token)&computer=fixture&device=phone&relay=\(relayID)"
        let viaRelay = Computer(id: "local", name: "Mac", url: saved, computerId: "fixture", lastUsedAt: 0)
        XCTAssertTrue(viaRelay.lastRouteIsRelay)
        XCTAssertEqual(viaRelay.displayAddress, "Relay")
        XCTAssertEqual(viaRelay.shortAddress, "Relay")

        let viaLAN = Computer(id: "local", name: "Mac", url: "http://192.168.1.20:3170/?pair=\(token)&computer=fixture", computerId: "fixture", lastUsedAt: 0)
        XCTAssertFalse(viaLAN.lastRouteIsRelay)
        XCTAssertEqual(viaLAN.shortAddress, "192.168.1.20:3170")

        // The page of a pairing that did not get through names the address the phone tried: the LAN one, or the name when Relay's is all the link had.
        XCTAssertEqual(PairingAttempt(link: link([URLQueryItem(name: "relay", value: relayID)]))?.address, "192.168.1.20:3170")
        XCTAssertEqual(PairingAttempt(link: "\(relayURL)/?pair=\(token)&computer=fixture&device=phone")?.address, "Relay")
    }

    // MARK: Connecting

    func testReadyDecodesWithAndWithoutTheNewFields() throws {
        let decoder = JSONDecoder()
        let old = try decoder.decode(HTTPReadyResponse.self, from: Data(#"{"type":"ready","protocol":1,"deviceId":"phone","computer":{"id":"c","name":"Desk"}}"#.utf8))
        XCTAssertNil(old.textOnly)
        XCTAssertNil(old.relayImages)
        XCTAssertNil(old.relay)
        let relay = try decoder.decode(HTTPReadyResponse.self, from: Data(#"{"type":"ready","protocol":1,"deviceId":"phone","computer":{"id":"c","name":"Desk"},"textOnly":true,"relayImages":true,"relay":{"hostId":"abcdefghijklmnop"}}"#.utf8))
        XCTAssertEqual(relay.textOnly, true)
        XCTAssertEqual(relay.relayImages, true)
        XCTAssertEqual(relay.relay?.hostId, "abcdefghijklmnop")
        // An answer that says them wrongly is still a connection.
        let broken = try decoder.decode(HTTPReadyResponse.self, from: Data(#"{"type":"ready","protocol":1,"computer":{"id":"c","name":"Desk"},"textOnly":"yes","relay":{"hostId":7}}"#.utf8))
        XCTAssertNil(broken.textOnly)
        XCTAssertNil(broken.relay)
    }

    func testRelayIsTriedLastAndItsConnectionIsTextOnly() async throws {
        let server = RelayStubServer.begin(reachable: [relayHost], ready: { _ in #","textOnly":true"# })
        let client = stubClient()
        let endpoint = try ConnectionEndpoint.parse(fixtureLink([URLQueryItem(name: "relay", value: relayID)]))
        _ = try await client.connect(endpoint: endpoint, expectedComputerId: "fixture", generation: 1, onEvent: { _ in }, onDisconnect: {})
        let answered = await client.resolvedEndpoint()
        let resolved = try XCTUnwrap(answered)
        XCTAssertEqual(resolved.httpURL.host, relayHost)
        XCTAssertTrue(resolved.textOnly)
        XCTAssertFalse(resolved.relayImages)
        XCTAssertEqual(resolved.addresses.map(\.kind), [.lan, .internet, .relay])

        let requests = server.requests
        XCTAssertEqual(requests.prefix(4).map(\.host), ["lan.fixture.invalid", "public.fixture.invalid", relayHost, relayHost])
        XCTAssertTrue(requests.filter { $0.host != relayHost }.allSatisfy { $0.authorization == nil }, "Only the route that proved itself receives the credential.")
        let declared = try XCTUnwrap(requests.first { $0.path == "/api/v1/connect" }?.body)
        let capabilities = (try JSONSerialization.jsonObject(with: declared) as? [String: Any])?["capabilities"] as? [String]
        XCTAssertEqual(capabilities?.contains("relay"), true)
        XCTAssertEqual(capabilities?.contains("relay.images"), true)
        await client.disconnect()
    }

    func testAReadyThatNamesRelayGivesAnOlderPairingItsRouteAndAnAddressRefreshKeepsIt() async throws {
        let id = relayID
        let server = RelayStubServer.begin(reachable: ["lan.fixture.invalid"], ready: { _ in #","relay":{"hostId":"\#(id)"}"# })
        let client = stubClient()
        let paired = try ConnectionEndpoint.parse(fixtureLink())
        XCTAssertEqual(paired.addresses.map(\.kind), [.lan, .internet])
        _ = try await client.connect(endpoint: paired, expectedComputerId: "fixture", generation: 1, onEvent: { _ in }, onDisconnect: {})
        let first = await client.resolvedEndpoint()
        let learned = try XCTUnwrap(first)
        XCTAssertEqual(learned.addresses.map(\.kind), [.lan, .internet, .relay])
        XCTAssertFalse(learned.textOnly)
        XCTAssertEqual(learned.httpURL.host, "lan.fixture.invalid")

        // The computer lists its LAN and public addresses, never Relay's: what a refresh takes from the list does not take the route away.
        server.setReady { _ in "" }
        _ = try await client.connect(endpoint: learned, expectedComputerId: "fixture", generation: 2, onEvent: { _ in }, onDisconnect: {})
        let second = await client.resolvedEndpoint()
        let refreshed = try XCTUnwrap(second)
        XCTAssertEqual(refreshed.addresses.map(\.kind), [.lan, .internet, .relay])
        let lan = try XCTUnwrap(refreshed.addresses.first { $0.kind == .lan })
        let internet = try XCTUnwrap(refreshed.addresses.first { $0.kind == .internet })
        var synced = try refreshed.selecting(internet)
        try synced.syncRoutes(from: [lan], relayHostID: nil, relayEnabled: false)
        XCTAssertEqual(synced.addresses, [lan])
        XCTAssertEqual(synced.httpURL.host, "public.fixture.invalid")
        await client.disconnect()
    }

    func testARelayIdOfTheWrongShapeIsIgnoredAndANewOneReplacesTheOld() async throws {
        let server = RelayStubServer.begin(reachable: ["lan.fixture.invalid"], ready: { _ in #","relay":{"hostId":"NOT A HOST ID"}"# })
        let client = stubClient()
        let paired = try ConnectionEndpoint.parse(fixtureLink())
        _ = try await client.connect(endpoint: paired, expectedComputerId: "fixture", generation: 1, onEvent: { _ in }, onDisconnect: {})
        let first = await client.resolvedEndpoint()
        XCTAssertEqual(try XCTUnwrap(first).addresses.map(\.kind), [.lan, .internet])
        server.setReady { _ in #","relay":"nonsense","textOnly":"yes""# }
        _ = try await client.connect(endpoint: paired, expectedComputerId: "fixture", generation: 2, onEvent: { _ in }, onDisconnect: {})
        let second = await client.resolvedEndpoint()
        let resolved = try XCTUnwrap(second)
        XCTAssertEqual(resolved.addresses.map(\.kind), [.lan, .internet])
        XCTAssertFalse(resolved.textOnly)
        await client.disconnect()

        var endpoint = try ConnectionEndpoint.parse(link([URLQueryItem(name: "relay", value: relayID)]))
        endpoint.adoptRelay(hostID: "bbbbbbbbbbbbbbbb")
        XCTAssertEqual(endpoint.addresses.filter { $0.kind == .relay }.map(\.url), ["https://bbbbbbbbbbbbbbbb.dudu-relay.nature-lang.cn"])
        endpoint.adoptRelay(hostID: nil)
        XCTAssertEqual(endpoint.addresses.filter { $0.kind == .relay }.count, 1, "A computer that says nothing keeps the route it has.")
        endpoint.adoptRelay(hostID: nil, enabled: false)
        XCTAssertTrue(endpoint.addresses.filter { $0.kind == .relay }.isEmpty, "Turning Relay off clears the saved route.")
    }

    private func stubClient() -> DuduHTTPClient {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [RelayStubURLProtocol.self]
        return DuduHTTPClient(configuration: configuration)
    }
}

// MARK: - The computer, answering only on the hosts it is told to

struct RelayStubRequest: Sendable {
    let host: String
    let path: String
    let authorization: String?
    let body: Data?
}

/// The computer `fixture` behind the `reachable` hosts: it proves itself to a probe and answers `connect` with a `ready` that carries what `ready(host)` adds; every other host refuses the connection.
final class RelayStubServer: @unchecked Sendable {
    private static let lock = NSLock()
    private static var current: RelayStubServer?

    static func begin(reachable: Set<String>, ready: @escaping @Sendable (String) -> String = { _ in "" }) -> RelayStubServer {
        let server = RelayStubServer(reachable: reachable, ready: ready)
        lock.lock(); current = server; lock.unlock()
        return server
    }

    static var active: RelayStubServer? {
        lock.lock(); defer { lock.unlock() }
        return current
    }

    private let guarded = NSLock()
    private let reachable: Set<String>
    private var ready: @Sendable (String) -> String
    private var recorded: [RelayStubRequest] = []

    private init(reachable: Set<String>, ready: @escaping @Sendable (String) -> String) {
        self.reachable = reachable
        self.ready = ready
    }

    var requests: [RelayStubRequest] {
        guarded.lock(); defer { guarded.unlock() }
        return recorded
    }

    func setReady(_ ready: @escaping @Sendable (String) -> String) {
        guarded.lock(); self.ready = ready; guarded.unlock()
    }

    /// nil: the request is not answered (a long poll waits until it is cancelled).
    func respond(to request: URLRequest) -> (status: Int, body: Data)? {
        let host = request.url?.host ?? ""
        let path = request.url?.path ?? ""
        let body = Self.body(of: request)
        guarded.lock()
        recorded.append(RelayStubRequest(host: host, path: path, authorization: request.value(forHTTPHeaderField: "Authorization"), body: body))
        let ready = self.ready
        guarded.unlock()
        guard reachable.contains(host) else { return (-1004, Data()) }
        switch path {
        case "/api/v1/probe":
            guard let body, let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
                  let nonce = object["nonce"] as? String, let device = object["deviceId"] as? String else { return (400, Data()) }
            let key = SymmetricKey(data: Data(SHA256.hash(data: Data(String(repeating: "a", count: 43).utf8))))
            let proof = Data(HMAC<SHA256>.authenticationCode(for: Data("dudu-route:v1:\(nonce):fixture:\(device)".utf8), using: key))
            let value: [String: Any] = [
                "protocol": 1, "computerId": "fixture", "deviceId": device,
                "deviceProof": proof.base64EncodedString().replacingOccurrences(of: "+", with: "-")
                    .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: ""),
            ]
            return (200, (try? JSONSerialization.data(withJSONObject: value)) ?? Data())
        case "/api/v1/connect":
            let addresses = #"[{"kind":"lan","url":"http://lan.fixture.invalid:3170"},{"kind":"public","url":"https://public.fixture.invalid"}]"#
            return (200, Data(#"{"type":"ready","protocol":1,"deviceId":"phone","computer":{"id":"fixture","name":"Desk","addresses":\#(addresses)}\#(ready(host))}"#.utf8))
        case "/api/v1/disconnect":
            return (200, Data(#"{"ok":true,"result":{}}"#.utf8))
        case "/api/v1/events":
            return nil
        default:
            return (404, Data(#"{"error":{"code":"NOT_FOUND"}}"#.utf8))
        }
    }

    private static func body(of request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count <= 0 { break }
            data.append(buffer, count: count)
        }
        return data.isEmpty ? nil : data
    }
}

private final class RelayStubURLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let answer = RelayStubServer.active?.respond(to: request) else { return }
        if answer.status < 0 {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        guard let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: answer.status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"]) else { return }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: answer.body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
