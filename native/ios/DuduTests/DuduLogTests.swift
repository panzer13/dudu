import XCTest
@testable import Dudu

final class DuduLogTests: XCTestCase {
    /// A request that failed is logged with the system's own number for why (2026-12-10), and with nothing of the request: not its URL, not its host, not the error's text.
    func testFailureStateNamesTheLowestSystemErrorAndNothingOfTheRequest() {
        let stream = NSError(domain: "kCFErrorDomainCFNetwork", code: -1004, userInfo: [
            "_kCFStreamErrorDomainKey": 1, "_kCFStreamErrorCodeKey": 61,
        ])
        let refused = NSError(domain: NSURLErrorDomain, code: -1004, userInfo: [
            NSUnderlyingErrorKey: stream,
            NSURLErrorFailingURLErrorKey: URL(string: "https://secret.example/api/v1/probe")!,
            NSLocalizedDescriptionKey: "Could not connect to the server secret.example",
        ])
        XCTAssertEqual(DuduLog.failureState(refused), "url.-1004.posix.61")

        let noRoute = NSError(domain: NSURLErrorDomain, code: -1004, userInfo: [
            NSUnderlyingErrorKey: NSError(domain: NSPOSIXErrorDomain, code: 65),
        ])
        XCTAssertEqual(DuduLog.failureState(noRoute), "url.-1004.posix.65")

        XCTAssertEqual(DuduLog.failureState(NSError(domain: NSURLErrorDomain, code: -1001)), "url.-1001")
        XCTAssertEqual(DuduLog.failureState(NSError(domain: NSPOSIXErrorDomain, code: 61)), "posix.61")

        // `record` keeps 32 characters of a state at most: a longer one falls back to the top error.
        let long = NSError(domain: "elsewhere", code: 1_000_000, userInfo: [
            NSUnderlyingErrorKey: NSError(domain: NSOSStatusErrorDomain, code: -1_000_000),
        ])
        XCTAssertLessThanOrEqual(DuduLog.failureState(long).count, 32)
    }
}
