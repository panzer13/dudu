package app.dudu.android

import app.dudu.android.data.*
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

/** The board is read whole each time the computer says it changed, about 85 KB: `board.version` (docs/phone-connection.md) lets the computer answer `unchanged` when it did not. */
class BoardVersionTest {
    private val token = "a".repeat(43)

    @Test fun compactBoardRowsExpandWithPinsAndFieldPatchesKeepClientOrdering() = runBlocking {
        val list = CachedNativeList("conversations")
        val snapshot = JSONObject("""
            {"outcome":"success","tab":"all","pins":["issue:2"],"unreadCount":0,"syncCursor":"board:1",
             "compactRows":[
               {"id":"issue:1","title":"First","receivedAt":100,"sessionState":"idle","deepSleep":false,"readSeq":-1,
                "issue":{"status":"done","priority":"high","updatedAt":5}},
               {"id":"issue:2","title":"Second","receivedAt":200,"issue":{"status":"todo","priority":"none","updatedAt":10}}
             ]}
        """.trimIndent())
        val home = list.resolve(update = snapshot, key = "syncCursor", fetch = { error("Unexpected fetch") }) { value ->
            Home.parse(value, Scope.All)
        }
        assertEquals("the app sorts by message recency", listOf("issue:2", "issue:1"), home.rows.map(Conversation::id))
        assertTrue(home.rows.first().pinned)
        assertEquals(2L, home.rows.first().issue?.id)
        assertEquals(listOf("issue:2"), home.pins)

        val patch = JSONObject("""
            {"outcome":"success","tab":"all","syncBase":"board:1","syncCursor":"board:2","pins":[],"unreadCount":0,
             "rowPatches":[{"rows":[{"id":"issue:1","receivedAt":300,"preview":"New"}],"removed":[],"count":2}]}
        """.trimIndent())
        val updated = list.resolve(update = patch, key = "syncCursor", fetch = { error("Unexpected fetch") }) { value ->
            Home.parse(value, Scope.All)
        }
        assertEquals(listOf("issue:1", "issue:2"), updated.rows.map(Conversation::id))
        assertEquals("New", updated.rows.first().preview)
        assertFalse(updated.rows.last().pinned)
    }

    private fun board(version: String, unread: Int) = JSONObject("""{"outcome":"success","tab":"all","conversations":[],"pins":[],"unreadCount":$unread,"version":"$version"}""")

    @Test fun aBoardReceiptKeepsTheMessageThatOpensTheCachedChat() = runBlocking {
        val row = JSONObject("""
            {"id":"issue:1","title":"Chat","sessionId":"chat","sessionState":"unread","readSeq":12,"pinned":false,
             "previewSeq":12,"messageRead":{"through":8,"manual":false,"kind":"message"},
             "messageEntries":[{"id":"reply","seq":12,"type":"assistant","text":"New reply","time":100}]}
        """)
        val first = board("one", 0).put("syncCursor", "one").put("conversations", org.json.JSONArray(listOf(row)))
        val list = CachedNativeList("conversations")
        list.restore(first)
        val conversation = Home.parse(first, Scope.All).rows.single()
        val position = checkNotNull(conversation.messagePosition)
        val seed = position.seed(null, "watch")
        assertEquals("New reply", conversation.preview)
        assertEquals(100L, conversation.receivedAt)
        assertTrue(conversation.unread)
        assertTrue(position.isCoveredBy(seed))
        assertEquals("reply", seed?.messages?.single()?.id)
        assertFalse(checkNotNull(seed?.transcript).has("throughSeq"))

        val receipt = JSONObject(row.toString()).apply {
            getJSONObject("messageRead").put("through", 12)
            remove("messageEntries")
        }
        val update = board("two", 0).put("syncBase", "one").put("syncCursor", "two").put("patches", org.json.JSONArray(listOf(
            json("count" to 1, "removed" to org.json.JSONArray(),
                "upserts" to org.json.JSONArray(listOf(json("after" to null, "row" to receipt)))),
        )))
        val read = list.resolve(update, "syncCursor", fetch = { error("Unexpected fetch") }) {
            Home.parse(it, Scope.All).rows.single()
        }
        assertFalse(read.unread)
        assertEquals("New reply", read.preview)
        assertEquals("reply", read.messageEntries.single().getString("id"))
    }

    @Test fun theVersionOfTheBoardGoesBackAndAnUnchangedAnswerKeepsTheBoard() = runBlocking {
        val server = MockWebServer()
        val asked = mutableListOf<String?>()
        val answers = ArrayDeque<JSONObject>()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/api/v1/connect") return MockResponse().setBody("""{"type":"ready","protocol":1,"computer":{"id":"mac","name":"Mac"}}""")
                val body = JSONObject(request.body.readUtf8())
                assertFalse(body.getJSONObject("params").has("sync"))
                asked += body.optJSONObject("params")?.optString("known")?.takeIf { it.isNotEmpty() }
                return MockResponse().setBody(JSONObject().put("id", body.optString("id")).put("ok", true).put("result", answers.removeFirst()).toString())
            }
        }
        server.start()
        val client = DuduApi(Endpoint.parse("${server.url("/")}?pair=$token"))
        try {
            client.connect()
            assertTrue("board.version" in AppDeclaration.capabilities)
            answers += board("v1", 2)
            val (first, firstRaw) = client.home()
            assertEquals(2, first.unreadCount)
            // Nothing changed: the computer says so, and the board this phone holds is what it gets again, the same one.
            answers += JSONObject("""{"unchanged":true,"version":"v1"}""")
            val (again, againRaw) = client.home()
            assertSame(first, again)
            assertEquals(firstRaw, againRaw)
            val beforePush = server.requestCount
            val pushed = JSONObject("""{"outcome":"success","tab":"all","pins":[],"unreadCount":3,"version":"v1b","delta":{"base":"v1","upserts":[],"removed":[],"count":0}}""")
            assertEquals(3, client.home(pushed).first.unreadCount)
            assertEquals(beforePush, server.requestCount)
            // A new board replaces it, and the version it came with is the one sent next.
            answers += board("v2", 5)
            val missed = JSONObject("""{"outcome":"success","tab":"all","pins":[],"unreadCount":4,"version":"missed","delta":{"base":"elsewhere","upserts":[],"removed":[],"count":0}}""")
            assertEquals(5, client.home(missed).first.unreadCount)
            answers += JSONObject("""{"unchanged":true,"version":"v2"}""")
            assertEquals(5, client.home().first.unreadCount)
            assertEquals(listOf(null, "v1", "v1b", "v2"), asked)
        } finally { client.retire(); server.shutdown() }
    }

    @Test fun aRestoredCursorReplaysTwoChangesBeforeTheNextPollAcknowledgesIt() = runBlocking {
        val old = board("old", 0).apply { remove("version"); put("syncCursor", "queue:1") }
        val requests = mutableListOf<JSONObject>()
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val body = JSONObject(request.body.readUtf8())
                    return when (request.path) {
                        "/api/v1/connect" -> MockResponse().setBody("""{"type":"ready","protocol":1,"computer":{"id":"mac","name":"Mac"},"capabilities":["board.sync"]}""")
                        "/api/v1/events" -> {
                            requests += body
                            val response = if (body.optString("boardCursor") == "queue:1") """
                                {"cursor":0,"events":[],"board":{"outcome":"success","tab":"all","pins":[],"unreadCount":1,
                                 "syncBase":"queue:1","syncCursor":"queue:3","patches":[
                                   {"removed":[],"count":1,"upserts":[{"after":null,"row":{"id":"a","title":"Before","preview":"one","receivedAt":1,
                                      "sessionState":"unread","sessionId":"s","unread":true,"readSeq":1,"pinned":false}}]},
                                   {"removed":[],"count":1,"upserts":[{"after":null,"row":{"id":"a","title":"After","preview":"two","receivedAt":2,
                                      "sessionState":"unread","sessionId":"s","unread":true,"readSeq":2,"pinned":false}}]}
                                 ]}}
                            """ else """{"cursor":0,"events":[]}"""
                            MockResponse().setBody(response)
                        }
                        else -> MockResponse().setResponseCode(404)
                    }
                }
            }
            server.start()
            val client = DuduApi(Endpoint.parse("${server.url("/")}?pair=$token"))
            try {
                client.restoreBoard(old)
                client.connect()
                val update = client.events(0).getJSONObject("board")
                client.events(0)
                assertFalse(requests.last().has("boardCursor"))
                val (home, raw) = client.home(update)
                assertEquals("After", home.rows.single().title)
                assertEquals("queue:3", JSONObject(raw).getString("syncCursor"))
                assertFalse(JSONObject(raw).has("patches"))
                client.events(0)
                assertEquals(listOf("queue:1", "", "queue:3"), requests.map { it.optString("boardCursor") })
                assertEquals(4, server.requestCount)
            } finally { client.retire() }
        }
    }

    @Test fun aComputerThatSendsNoVersionIsAskedForTheWholeBoardEachTime() = runBlocking {
        val server = MockWebServer()
        val asked = mutableListOf<String?>()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/api/v1/connect") return MockResponse().setBody("""{"type":"ready","protocol":1,"computer":{"id":"mac","name":"Mac"}}""")
                val body = JSONObject(request.body.readUtf8())
                asked += body.optJSONObject("params")?.optString("known")?.takeIf { it.isNotEmpty() }
                val old = JSONObject("""{"outcome":"success","tab":"all","conversations":[],"pins":[],"unreadCount":1}""")
                return MockResponse().setBody(JSONObject().put("id", body.optString("id")).put("ok", true).put("result", old).toString())
            }
        }
        server.start()
        val client = DuduApi(Endpoint.parse("${server.url("/")}?pair=$token"))
        try {
            client.connect()
            client.home(); client.home()
            assertEquals(listOf<String?>(null, null), asked)
        } finally { client.retire(); server.shutdown() }
    }

    /** An answer through Relay may come gzipped (host/native-server.mjs): the phone's own network library asks for it and unpacks it, and nothing of this app is in the way. */
    @Test fun aGzippedAnswerIsAskedForAndUnpackedByTheNetworkLibraryItself() = runBlocking {
        val server = MockWebServer()
        var acceptEncoding: String? = null
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/api/v1/connect") return MockResponse().setBody("""{"type":"ready","protocol":1,"computer":{"id":"mac","name":"Mac"}}""")
                acceptEncoding = request.getHeader("Accept-Encoding")
                val body = JSONObject(request.body.readUtf8())
                val answer = JSONObject().put("id", body.optString("id")).put("ok", true).put("result", board("v1", 4)).toString().toByteArray()
                val packed = java.io.ByteArrayOutputStream().also { sink -> java.util.zip.GZIPOutputStream(sink).use { it.write(answer) } }.toByteArray()
                return MockResponse().setHeader("Content-Encoding", "gzip").setBody(okio.Buffer().write(packed))
            }
        }
        server.start()
        val client = DuduApi(Endpoint.parse("${server.url("/")}?pair=$token"))
        try {
            client.connect()
            assertEquals(4, client.home().first.unreadCount)
            assertTrue("the request said it takes gzip: $acceptEncoding", acceptEncoding?.contains("gzip") == true)
        } finally { client.retire(); server.shutdown() }
    }
}

