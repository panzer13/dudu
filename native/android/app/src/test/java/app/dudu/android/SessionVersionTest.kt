package app.dudu.android

import app.dudu.android.data.*
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

/** The drawer asks for the whole list of sessions every few seconds, about 225 KB on a computer with a thousand of them: `sessions.version` lets the computer answer `unchanged`. */
class SessionVersionTest {
    private val token = "a".repeat(43)

    private fun serve(asked: MutableList<String?>, answer: (known: String?) -> Any): MockWebServer {
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/api/v1/connect") return MockResponse().setBody("""{"type":"ready","protocol":1,"computer":{"id":"mac","name":"Mac"}}""")
                val body = JSONObject(request.body.readUtf8())
                val known = body.optJSONObject("params")?.optString("known")?.takeIf { it.isNotEmpty() }
                asked += known
                return MockResponse().setBody(JSONObject().put("id", body.optString("id")).put("ok", true).put("result", answer(known)).toString())
            }
        }
        server.start()
        return server
    }

    @Test fun theVersionOfTheListGoesBackAndAnUnchangedAnswerGivesTheListHeldAgain() = runBlocking {
        val asked = mutableListOf<String?>()
        val server = serve(asked) { known ->
            if (known == "v1") JSONObject("""{"unchanged":true,"version":"v1"}""")
            else JSONObject("""{"sessions":[{"id":"a","title":"一"},{"id":"b","title":"二"}],"version":"v1"}""")
        }
        val client = DuduApi(Endpoint.parse("${server.url("/")}?pair=$token"))
        try {
            client.connect()
            assertTrue("sessions.version" in AppDeclaration.capabilities)
            val first = client.requestValue("session.list") as JSONArray
            assertEquals(2, first.length())
            val again = client.requestValue("session.list") as JSONArray
            assertSame("what is held is handed back, so that the drawer reads the same list", first, again)
            assertEquals(listOf(null, "v1"), asked)
        } finally { client.retire(); server.shutdown() }
    }

    @Test fun anOlderComputerThatSendsTheArrayItselfIsAskedForTheWholeListEachTime() = runBlocking {
        val asked = mutableListOf<String?>()
        val server = serve(asked) { JSONArray("""[{"id":"a","title":"一"}]""") }
        val client = DuduApi(Endpoint.parse("${server.url("/")}?pair=$token"))
        try {
            client.connect()
            assertEquals(1, (client.requestValue("session.list") as JSONArray).length())
            assertEquals(1, (client.requestValue("session.list") as JSONArray).length())
            assertEquals(listOf<String?>(null, null), asked)
        } finally { client.retire(); server.shutdown() }
    }

    @Test fun cachedArchiveAndActiveListsKeepSeparateVersionsAndPushOnlyChangesTheActiveList() = runBlocking {
        val asked = mutableListOf<String?>()
        val server = serve(asked) { known -> json("unchanged" to true, "version" to known) }
        val client = DuduApi(Endpoint.parse("${server.url("/")}?pair=$token"))
        try {
            client.connect()
            client.restoreLists(null, JSONObject("""{
                "active":{"archived":false,"sessions":[{"id":"live","title":"Before"}],"version":"active-1"},
                "archive":{"archived":true,"sessions":[{"id":"old","title":"Archived","archived":true}],"version":"archived-1"}
            }"""), json())
            assertEquals("Before", client.sessionList().rows("sessions").single().getString("title"))
            val push = JSONObject("""{
                "archived":false,"version":"active-2",
                "delta":{"base":"active-1","count":1,"removed":[],"upserts":[{"after":null,"row":{"id":"live","title":"After"}}]}
            }""")
            val before = server.requestCount
            assertEquals("After", client.applySessions(push)?.rows("sessions")?.single()?.getString("title"))
            assertEquals(before, server.requestCount)
            assertEquals("old", client.sessionList(archived = true).rows("sessions").single().getString("id"))
            assertEquals(listOf("active-1", "archived-1"), asked)
        } finally { client.retire(); server.shutdown() }
    }
}
