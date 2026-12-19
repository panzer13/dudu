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
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.net.URLEncoder

/** Relay (docs/relay.md): the route in a pairing link, its place among the routes, what is said of it, and the text mode of a connection that came through it. */
class RelayTest {
    private val token = "a".repeat(43)
    private val host = "abcdefghijklmnop"
    private val other = "qrstuvwxyz234567"
    private val relayOrigin = "https://$host.dudu-relay.nature-lang.cn"

    private fun enc(value: String) = URLEncoder.encode(value, "UTF-8")
    private fun link(extra: String = "") = "http://192.168.1.2:3170/?pair=$token&computer=mac&device=phone&name=Mac" +
        "&lan=${enc("http://192.168.1.2:3170")}&public=${enc("https://home.example")}$extra"

    @Test fun aRelayItemIsOneMoreRouteAndNeverFailsTheLink() {
        val with = Endpoint.parse(link("&relay=$host"))
        assertEquals(listOf("lan", "public", "relay"), with.addresses.map { it.kind })
        assertEquals(relayOrigin, with.relayRoute?.origin)
        val without = Endpoint.parse(link())
        assertEquals(listOf("lan", "public"), without.addresses.map { it.kind })
        assertNull(without.relayRoute)
        // Malformed, empty or repeated: the item is ignored and the link is the one it was without it.
        listOf("&relay=ABCDEFGHIJKLMNOP", "&relay=short", "&relay=$host$host", "&relay=", "&relay=%zz", "&relay=1abcdefghijklmno",
            "&relay=$host&relay=$other", "&relay=$host&relay=$host").forEach {
            val endpoint = Endpoint.parse(link(it))
            assertNull(it, endpoint.relayRoute)
            assertEquals(it, listOf("lan", "public"), endpoint.addresses.map { route -> route.kind })
        }
        // A link made before the pairing has no device yet; its route is still kept for the stored computer, and so is one inside `dudu://connect`.
        assertEquals(listOf("lan", "relay"), Endpoint.parse("http://192.168.1.2:3170/?pair=$token&relay=$host").addresses.map { it.kind })
        assertEquals(relayOrigin, Endpoint.parse("dudu://connect?url=${enc(link("&relay=$host"))}").relayRoute?.origin)
    }

    @Test fun routesAreOrderedLocalNetworkThenPublicThenRelayWhereverTheyComeFrom() {
        assertEquals(listOf("lan", "public", "relay"), ConnectionAddress.KINDS)
        val early = Endpoint.parse("http://192.168.1.2:3170/?pair=$token&computer=mac&device=phone&relay=$host" +
            "&public=${enc("https://home.example")}&lan=${enc("http://192.168.1.2:3170")}")
        assertEquals(listOf("lan", "public", "relay"), early.addresses.map { it.kind })
        // The computer's own list leaves Relay out; what it sends does not push Relay out of its place at the end.
        val renewed = Endpoint.parse(link("&relay=$host")).identified("mac", "phone", listOf(
            ConnectionAddress.parse("https://home.example", "public"), ConnectionAddress.parse("http://192.168.1.2:3170", "lan")))
        assertEquals(listOf("public", "lan", "relay"), renewed.addresses.map { it.kind })
        assertEquals("relay", ConnectionAddress.validate(listOf(ConnectionAddress.relay(host), ConnectionAddress.parse("https://a.example"))).last().kind)
    }

    @Test fun theRelayRouteSurvivesSavingEditedAddressesAndTheStoredLink() {
        val endpoint = Endpoint.parse(link("&relay=$host"))
        val edited = endpoint.withAddresses(listOf(ConnectionAddress.parse("https://new.example", "public")))
        assertEquals(listOf("public", "relay"), edited.addresses.map { it.kind })
        assertEquals(relayOrigin, edited.relayRoute?.origin)
        val stored = edited.storedLink()
        assertTrue(stored.contains("relay=$host"))
        assertEquals(edited.addresses, Endpoint.parse(stored).addresses)
        // Connected through Relay, the stored link starts from it and comes back as the same computer with the same routes.
        val through = Endpoint.parse(endpoint.selecting(endpoint.relayRoute!!).storedLink())
        assertEquals(relayOrigin, through.origin)
        assertEquals(endpoint.addresses, through.addresses)
        val ordinary = (1..32).map { ConnectionAddress.parse("https://pc-$it.example") }
        val full = through.identified("mac", "phone", ordinary)
        assertEquals(full.addresses, Endpoint.parse(full.storedLink()).addresses)
        assertEquals(endpoint.addresses, through.withAddresses(listOf(
            ConnectionAddress.parse("http://192.168.1.2:3170", "lan"), ConnectionAddress.parse("https://home.example", "public"))).addresses)
    }

    @Test fun relayIsCalledRelayAndItsAddressIsNeverSaidAnywhere() {
        val endpoint = Endpoint.parse(link("&relay=$host"))
        assertEquals("Relay", endpoint.relayRoute?.display)
        assertEquals("192.168.1.2:3170", endpoint.displayAddress)
        val through = endpoint.selecting(endpoint.relayRoute!!)
        assertEquals("Relay", through.displayAddress)
        assertEquals("Relay", shortAddress(through.storedLink()))
        val attempt = pairingAttemptOf("$relayOrigin/?pair=$token&computer=mac&device=phone&relay=$host", "CONNECTION_FAILED")!!
        assertEquals("Relay", attempt.address)
        assertEquals("Relay", attempt.name)
        listOf(through.displayAddress, shortAddress(through.storedLink()), attempt.address, attempt.name, attempt.toString(), through.toString(),
            through.relayRoute.toString(), through.route.toString()).forEach {
            assertFalse(it, it!!.contains(host) || it.contains("dudu-relay"))
        }
    }

    @Test fun whatAComputerSaysOfARelayConnectionIsOptionalAndTeachesTheRoute() {
        val plain = ConnectionFacts.parse(JSONObject("""{"type":"ready","protocol":1,"computer":{"id":"mac","name":"Mac"}}"""))
        assertEquals(ConnectionFacts(false, null), plain)
        val said = ConnectionFacts.parse(JSONObject("""{"type":"ready","textOnly":true,"relay":{"hostId":"$host"}}"""))
        assertEquals(ConnectionFacts(true, host), said)
        assertEquals(ConnectionFacts(false, null), ConnectionFacts.parse(JSONObject(
            """{"textOnly":"true","relay":{"hostId":"short"}}""")))
        assertEquals(ConnectionFacts(false, null), ConnectionFacts.parse(JSONObject("""{"textOnly":false,"relay":"x"}""")))
        assertTrue("relay" in AppDeclaration.capabilities)
        // A computer paired before Relay existed gets the route from `ready`; the hostId the computer names now replaces an older one (its key was lost), and what is not a hostId changes nothing.
        val lanAndPublic = listOf(ConnectionAddress.parse("http://192.168.1.2:3170", "lan"), ConnectionAddress.parse("https://home.example", "public"))
        val learned = Endpoint.parse(link()).identified("mac", "phone", lanAndPublic, host)
        assertEquals(relayOrigin, learned.relayRoute?.origin)
        val renamed = learned.identified("mac", "phone", lanAndPublic, other)
        assertEquals(Relay.origin(other), renamed.relayRoute?.origin)
        assertEquals(1, renamed.addresses.count { it.kind == ConnectionAddress.RELAY })
        assertEquals(1, learned.identified("mac", "phone", null, other).addresses.count { it.kind == ConnectionAddress.RELAY })
        assertEquals(relayOrigin, learned.identified("mac", "phone", lanAndPublic, "nope").relayRoute?.origin)
        assertNull(Endpoint.parse(link()).identified("mac", "phone", lanAndPublic, "nope").relayRoute)
        assertNull(learned.identified("mac", "phone", lanAndPublic, null, relayEnabled = false).relayRoute)
        assertEquals(ConnectionFacts(false, null, false), ConnectionFacts.parse(JSONObject("""{"relayEnabled":false}""")))
        assertEquals(relayOrigin, Endpoint.parse(learned.storedLink()).relayRoute?.origin)
        val public = lanAndPublic.last()
        val synced = learned.selecting(public).identified("mac", "phone", listOf(lanAndPublic.first()), relayEnabled = false)
        assertEquals("the live connection keeps its own origin", public.origin, synced.origin)
        assertEquals(listOf(lanAndPublic.first()), Endpoint.parse(synced.storedLink()).addresses)
        assertEquals(
            ConnectionFacts(textOnly = true, relayImages = true),
            ConnectionFacts.parse(JSONObject("""{"textOnly":true,"relayImages":true}""")),
        )
    }

    @Test fun aTextOnlyConnectionSendsNoPictureVideoFileOrPageAndEachHandshakeSaysItAgain() = runBlocking {
        val server = MockWebServer()
        var through = true
        var images = false
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/api/v1/connect") {
                    val ready = JSONObject("""{"type":"ready","protocol":1,"computer":{"id":"mac","name":"Mac"}}""")
                    if (through) ready.put("textOnly", true).put("relay", JSONObject().put("hostId", host))
                    if (images) ready.put("relayImages", true)
                    return MockResponse().setBody(ready.toString())
                }
                val id = JSONObject(request.body.readUtf8()).optString("id")
                return MockResponse().setBody(JSONObject().put("id", id).put("ok", true).put("result", JSONObject()).toString())
            }
        }
        server.start()
        val client = DuduApi(Endpoint.parse("${server.url("/")}?pair=$token"))
        try {
            client.connect()
            assertTrue(client.textOnly)
            assertEquals(relayOrigin, client.endpoint.relayRoute?.origin)
            val sent = server.requestCount
            suspend fun refused(block: suspend () -> Unit) {
                try { block(); fail("a text-only connection must refuse this") }
                catch (failure: ApiFailure) { assertEquals("FORBIDDEN", failure.code) }
            }
            refused { client.request("session.attachment", json("id" to "s")) }
            refused { client.request("session.file", json("id" to "s")) }
            refused { client.request("file.upload", json("id" to "s")) }
            refused { client.upload("s", "a.bin", 3) { ByteArrayInputStream(ByteArray(3)) } }
            refused { client.video(json()) { ByteArrayOutputStream() } }
            refused { client.videoCover(json()) }
            refused { client.videoStream(json()) }
            refused { client.openPage("plugins", null, null, "mac") }
            assertEquals("nothing was sent", sent, server.requestCount)
            client.request("board.list")
            assertEquals(sent + 1, server.requestCount)

            images = true
            client.connect()
            assertTrue(client.textOnly)
            assertTrue(client.relayImages)
            client.request("session.attachment", json("id" to "s"))
            refused { client.request("session.attachment", json("id" to "s", "kind" to "video")) }
            refused { client.request("session.file", json("id" to "s")) }
            assertEquals(sent + 3, server.requestCount)

            // The next handshake is over another route and says nothing: the connection is a full one again.
            through = false
            images = false
            client.connect()
            assertFalse(client.textOnly)
            assertFalse(client.relayImages)
            client.request("session.attachment", json("id" to "s"))
            assertEquals(sent + 5, server.requestCount)
        } finally { client.retire(); server.shutdown() }
    }

}
