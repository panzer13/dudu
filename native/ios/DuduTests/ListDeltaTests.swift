import XCTest
@testable import Dudu

final class ListDeltaTests: XCTestCase {
    private struct Row: Decodable, Identifiable, Sendable, Equatable {
        var id: String
        var n: Int
    }

    private func delta(_ json: String) throws -> ListDelta<Row> {
        try JSONDecoder().decode(ListDelta<Row>.self, from: Data(json.utf8))
    }

    /// What the computer sends instead of a list that changed (2026-12-10): the rows that are new or different with the row each comes after, and the ids that are gone.
    func testADeltaMakesTheNewListOfTheRowsThePhoneHoldsAndIsRefusedWhenItDoesNotFit() throws {
        let held = [Row(id: "a", n: 1), Row(id: "b", n: 1), Row(id: "c", n: 1)]

        // b changed and goes first, c is gone, d is new and comes after a.
        let fits = try delta(#"{"base":"v1","upserts":[{"after":null,"row":{"id":"b","n":2}},{"after":"a","row":{"id":"d","n":1}}],"removed":["c"],"count":3}"#)
        XCTAssertEqual(fits.base, "v1")
        XCTAssertEqual(fits.applied(to: held), [Row(id: "b", n: 2), Row(id: "a", n: 1), Row(id: "d", n: 1)])

        // Nothing changed.
        XCTAssertEqual(try delta(#"{"base":"v1","upserts":[],"removed":[],"count":3}"#).applied(to: held), held)

        // The rows the phone holds are not the ones the delta is made of: the count is not what the computer says, or a row comes after one that is not there. Both are the cue to read the whole list.
        XCTAssertNil(try delta(#"{"base":"v1","upserts":[],"removed":["c"],"count":3}"#).applied(to: held))
        XCTAssertNil(try delta(#"{"base":"v1","upserts":[{"after":"zzz","row":{"id":"d","n":1}}],"removed":[],"count":4}"#).applied(to: held))
    }

    func testCompactBoardRowsExpandOnDeviceAndFieldUpdatesDoNotCarryOrdering() async throws {
        let compact = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"outcome":"success","tab":"all","pins":["issue:2"],"unreadCount":0,"syncCursor":"board:1","compactRows":[{"id":"issue:1","title":"First","receivedAt":100,"sessionState":"idle","deepSleep":false,"readSeq":-1,"issue":{"status":"done","priority":"high","updatedAt":5}},{"id":"issue:2","title":"Second","receivedAt":200,"issue":{"status":"todo","priority":"none","updatedAt":10}}]}"#.utf8))
        let expanded = try BoardRowPatch.expandSnapshot(compact)
        let answer = try JSONDecoder().decode(BoardAnswer.self, from: JSONEncoder().encode(expanded))
        let rows = try XCTUnwrap(answer.conversations)

        XCTAssertEqual(rows.map(\.id), ["issue:1", "issue:2"], "the wire row identity order is stable by id")
        XCTAssertEqual(rows[1].issue?.id, 2, "the issue id is recovered from the row id")
        XCTAssertEqual(rows[1].issue?.title, "Second")
        XCTAssertFalse(rows[1].pinned, "pins are carried once at the board level")
        XCTAssertEqual(answer.pins, ["issue:2"])
        XCTAssertEqual(rows[1].sessionState, .idle)
        XCTAssertEqual(rows[1].readSeq, -1)
        let displayRows = await BoardPreviewPreparation().prepare(rows, pins: answer.pins, sortByRecency: true)
        XCTAssertEqual(displayRows.map(\.id), ["issue:2", "issue:1"])

        let patch = try JSONDecoder().decode(BoardRowPatch.self, from: Data(#"{"rows":[{"id":"issue:1","receivedAt":300,"preview":"New"}],"removed":[],"count":2}"#.utf8))
        let updated = try patch.apply(to: rows, id: \.id) { previous, fields in
            let base = try previous.map { try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode($0)) }
            return try JSONDecoder().decode(BoardConversation.self, from: JSONEncoder().encode(BoardRowPatch.merge(fields, into: base)))
        }
        XCTAssertEqual(updated.map(\.id), ["issue:1", "issue:2"], "a field patch retains the stored identity order")
        XCTAssertEqual(updated[0].preview, "New")
        let reordered = await BoardPreviewPreparation().prepare(updated, pins: answer.pins, sortByRecency: true)
        XCTAssertEqual(reordered.map(\.id), ["issue:1", "issue:2"], "the updated timestamp changes the local display order")
    }
}
