import XCTest
@testable import Dudu

final class SessionSubagentTests: XCTestCase {
    func testActivityClockFreezesWhenTheCatalogStopsRunning() throws {
        let timing = SessionSubagentTiming(
            settledMs: 1200, active: .init(since: 2000, through: 3000)
        )
        XCTAssertEqual(timing.elapsed(at: Date(timeIntervalSince1970: 5), running: true), 4200)
        XCTAssertEqual(timing.elapsed(at: Date(timeIntervalSince1970: 5), running: false), 2200)
        XCTAssertEqual(timing.elapsed(at: Date(timeIntervalSince1970: 1), running: true), 1200)
    }

    func testAnOlderPluginStillDecodesWithoutTasksOrTiming() throws {
        let answer = try JSONDecoder().decode(SessionTeamAnswer.self, from: Data(#"""
        {"members":[
          {"id":"parent","name":"Parent","state":"idle","canOpen":false,
           "session":{"id":"parent","title":"Parent","updatedAt":0,"status":"idle"}},
          {"id":"child","name":"/root/check","state":"working","canOpen":true,
           "session":{"id":"child","title":"/root/check","updatedAt":0,"status":"running"}}
        ]}
        """#.utf8))
        XCTAssertNil(answer.tasks)
        let children = answer.subagents(of: "parent")
        XCTAssertEqual(children.count, 1)
        XCTAssertEqual(children[0].displayName, "/root/check")
        XCTAssertTrue(children[0].isRunning)
        XCTAssertNil(children[0].elapsed(at: .now))
    }

    func testOnlyWhatRunsOrWaitsForAnAnswerStaysUnfolded() throws {
        func member(_ state: String, _ activity: String) -> String {
            #"{"id":"\#(state)-\#(activity)","name":"","state":"\#(state)","activity":"\#(activity)","canOpen":true,"#
                + #""session":{"id":"child","title":"","updatedAt":0,"status":"idle"}}"#
        }
        let members = [member("working", "running"), member("blocked", "idle"), member("completed", "completed"),
                       member("failed", "idle"), member("idle", "idle"), member("working", "completed")]
        let answer = try JSONDecoder().decode(SessionTeamAnswer.self, from: Data("{\"members\":[\(members.joined(separator: ","))]}".utf8))
        XCTAssertEqual(answer.members.filter(\.isCurrent).map(\.id), ["working-running", "blocked-idle"])
    }

    func testCatalogActivityAndTaskStatusAreIndependent() throws {
        let answer = try JSONDecoder().decode(SessionTeamAnswer.self, from: Data(#"""
        {"members":[
          {"id":"child","name":"Check","state":"working","activity":"completed","canOpen":true,
           "timing":{"settledMs":1200},"session":{"id":"child","title":"Check","updatedAt":0,"status":"running"}}
        ],"tasks":[
          {"id":"task-1","subject":"Blocked","description":"Wait for task-2","status":"pending","ready":false},
          {"id":"task-2","subject":"Running","description":"","status":"in_progress","ownerName":"Check","ready":true}
        ]}
        """#.utf8))
        XCTAssertFalse(answer.members[0].isRunning)
        XCTAssertTrue(answer.members[0].isCompleted)
        XCTAssertEqual(answer.tasks?.count, 2)
        XCTAssertTrue(try XCTUnwrap(answer.tasks?.first).isBlocked)
        XCTAssertTrue(try XCTUnwrap(answer.tasks?.last).isRunning)
    }
}
