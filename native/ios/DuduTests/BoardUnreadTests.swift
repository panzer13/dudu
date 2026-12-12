import XCTest
@testable import Dudu

final class BoardUnreadTests: XCTestCase {
    func testBoardMessageIsVisibleWithoutMovingTheHistoryCursor() throws {
        let rowData = Data("""
        {"id":"issue:1","title":"Chat","sessionId":"chat","sessionState":"unread","deepSleep":false,"readSeq":12,"pinned":false,
         "previewSeq":12,"messageRead":{"through":8,"manual":false,"kind":"message"},
         "messageEntries":[{"id":"reply","seq":12,"type":"assistant","text":"New reply","time":100}]}
        """.utf8)
        var row = try JSONDecoder().decode(BoardConversation.self, from: rowData)
        row.projectMessages()
        XCTAssertEqual(row.preview, "New reply")
        XCTAssertEqual(row.receivedAt, 100)
        XCTAssertTrue(row.unread)
        let position = try XCTUnwrap(row.messagePosition)
        let cached = Transcript(entries: [], turns: [], live: nil, throughSeq: 8, synchronized: true)
        let shown = try XCTUnwrap(Transcript.includingBoardMessages(position.entries, in: cached))
        XCTAssertTrue(position.isCovered(by: shown))
        XCTAssertEqual(shown.entries.map(\.id), ["reply"])
        XCTAssertEqual(shown.throughSeq, 8)

        var receipt = row
        receipt.messageRead?.through = 12
        receipt.messageEntries = nil
        receipt = receipt.retainingMessages(from: row)
        receipt.projectMessages()
        XCTAssertFalse(receipt.unread)
        XCTAssertEqual(receipt.messagePosition?.entries, position.entries)
    }

    func testUnreadCountsTheScopeAndPinsOncePerSession() throws {
        let rows = try JSONDecoder().decode([BoardConversation].self, from: Data("""
        [
          {"id":"issue:1","title":"Active","sessionId":"active","preview":"","receivedAt":1,"sessionState":"unread","deepSleep":false,"unread":true,"readSeq":1,"pinned":true,
           "issue":{"id":1,"title":"Active","status":"todo","statusType":"todo","priority":"none","updatedAt":1}},
          {"id":"issue:2","title":"Complete","sessionId":"done","preview":"","receivedAt":1,"sessionState":"unread","deepSleep":false,"unread":true,"readSeq":1,"pinned":false,
           "issue":{"id":2,"title":"Complete","status":"done","statusType":"done","priority":"none","updatedAt":1}},
          {"id":"issue:3","title":"Plan","sessionId":"plan","preview":"","receivedAt":1,"sessionState":"unread","deepSleep":false,"unread":true,"readSeq":1,"pinned":true,
           "issue":{"id":3,"title":"Plan","status":"backlog","statusType":"backlog","priority":"none","updatedAt":1}},
          {"id":"assistant","title":"Dudu","preview":"","receivedAt":0,"sessionState":"idle","deepSleep":false,"unread":true,"readSeq":-1,"pinned":false}
        ]
        """.utf8))
        let active = rows.filter(BoardTab.active.includes)
        let pinned = rows.filter(\.pinned)
        XCTAssertEqual(BoardConversation.unreadSessionCount(in: active), 1)
        XCTAssertEqual(BoardConversation.unreadSessionCount(in: active + pinned), 2)
        XCTAssertEqual(BoardConversation.unreadSessionCount(in: rows), 3)
        var read = rows[0]
        read.unread = false
        XCTAssertEqual(BoardConversation.unreadSessionCount(in: [read]), 0)
        // 未读 holds every unread conversation whatever its workflow, and drops a row once it is read.
        XCTAssertEqual(BoardConversation.unreadSessionCount(in: rows.filter(BoardTab.unread.includes)), 3)
        XCTAssertTrue([read].filter(BoardTab.unread.includes).isEmpty)
    }
}
