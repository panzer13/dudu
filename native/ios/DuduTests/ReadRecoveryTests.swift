import XCTest
@testable import Dudu

final class ReadRecoveryTests: XCTestCase {
    @MainActor
    func testConnectionFailuresRetryAndRecover() async throws {
        var attempts = 0
        var waits: [Duration] = []
        let result = try await ReadRecovery.read(while: { true }, wait: { waits.append($0) }) {
            attempts += 1
            if attempts < 3 { throw DuduFailure.disconnected }
            return "loaded"
        }
        XCTAssertEqual(result, "loaded")
        XCTAssertEqual(attempts, 3)
        XCTAssertEqual(waits, [.seconds(1), .seconds(2)])
    }

    @MainActor
    func testOtherReadFailuresRetryUntilTheyRecover() async throws {
        var attempts = 0
        var waits: [Duration] = []
        let failures: [Error] = [DuduFailure.remote("NOT_FOUND"), DuduFailure.protocolError,
                                 DuduFailure.remote("UNAUTHORIZED")]
        let result = try await ReadRecovery.read(while: { true }, wait: { waits.append($0) }) {
            attempts += 1
            if attempts <= failures.count { throw failures[attempts - 1] }
            return "loaded"
        }
        XCTAssertEqual(result, "loaded")
        XCTAssertEqual(attempts, 4)
        XCTAssertEqual(waits, [.seconds(1), .seconds(2), .seconds(4)])
    }

    @MainActor
    func testAReadCanStopRetryingForAnUnavailableResource() async {
        var attempts = 0
        var waits: [Duration] = []
        do {
            let _: String = try await ReadRecovery.read(while: { true }, wait: { waits.append($0) },
                shouldRetry: { ($0 as? DuduFailure) != .remote("NOT_FOUND") }) {
                    attempts += 1
                    throw DuduFailure.remote("NOT_FOUND")
                }
            XCTFail("Expected the unavailable resource error")
        } catch {
            XCTAssertEqual(error as? DuduFailure, .remote("NOT_FOUND"))
        }
        XCTAssertEqual(attempts, 1)
        XCTAssertTrue(waits.isEmpty)
    }

    @MainActor
    func testSwitchingTargetsStopsBeforeAnotherRequest() async {
        var current = true
        var attempts = 0
        do {
            let _: String = try await ReadRecovery.read(while: { current }, wait: { _ in current = false }) {
                attempts += 1
                throw DuduFailure.timedOut
            }
            XCTFail("Expected cancellation")
        } catch {
            XCTAssertTrue(error is CancellationError)
        }
        XCTAssertEqual(attempts, 1)
    }

    @MainActor
    func testCancellationDuringBackoffStopsRetrying() async {
        var attempts = 0
        do {
            let _: String = try await ReadRecovery.read(while: { true }, wait: { _ in throw CancellationError() }) {
                attempts += 1
                throw DuduFailure.connectionFailed
            }
            XCTFail("Expected cancellation")
        } catch {
            XCTAssertTrue(error is CancellationError)
        }
        XCTAssertEqual(attempts, 1)
    }
}
