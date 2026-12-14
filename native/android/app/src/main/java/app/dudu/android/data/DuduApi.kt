package app.dudu.android.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Connection
import okhttp3.ConnectionPool
import okhttp3.EventListener
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.RequestBody
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Response
import org.json.JSONObject
import org.json.JSONArray
import java.io.IOException
import java.util.Locale
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.Base64
import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** A request the plugin refused, by its code; `words` is the plugin's own message when it sent one (a settings act, the iPhone's `answer.message`): shown as it is, never logged. */
class ApiFailure(val code: String, val words: String? = null) : IOException(code)

/** A connection taken from the pool that the computer had already closed: the request found it dead before any answer came (`IOException.end_of_stream`), so the computer most likely never saw it. */
class StaleConnection(cause: IOException) : IOException(cause.message, cause)

/**
 * What the app says about itself when it connects: its platform, version and build, and the new shapes it understands (none yet). The plugin answers an app that says nothing as
 * the build that was first released (API v1); an app that says what it understands can be given more later (host/native-client.mjs).
 */
object AppDeclaration {
    /**
     * The new shapes this app draws. `settings.rich`: the long-press menus of the settings rows, the 状态 page as drawn on 2026-11-21 (strips, tiles, swatches, progress icons), inline fields.
     * `board.push`: it reads the board again when the computer says `board.changed` (a turn ended, something was read, an issue changed).
     * `board.latest`: its chat rows are drawn as the plugin sends them, so it may be sent the owner's own last message as a row's preview and time (the newest message of either side).
     * `notifications.events`: it shows a `notification` event as a notification (its background connection, `DuduConnectionService`), where the iPhone is pushed by Apple.
     * `conversation.handoff`: it draws the agent switch (`handoff` on a `user` entry of the transcript) as one line above the owner's message that carried it.
     * `conversation.handoff.pending`: it draws 待交接 (`handoffPending` of a watched conversation) after the last message while another agent is chosen and no message has carried it yet.
     * `relay`: it knows the `relay=<hostId>` route of a pairing link and of `ready.relay`, and the text mode of a connection that came through Relay (`ready.textOnly`: no pictures, videos or files).
     * `navigation.version`: it keeps the navigation list with the `version` the plugin gave it and sends that back as `known`, so that a list that did not change is not sent again (`unchanged`).
     * `board.version`: the same for the board (`board.list`): the version of the board it holds goes back as `known`, and a board that did not change is answered `unchanged`.
     * `sessions.archived`, `sessions.delta`, `board.delta`, `inbox.version`, `lists.push`: fetch archived sessions when requested and apply the computer's list changes to the cached version.
     * `board.sync`: use the board's change cursor with a computer that advertises it in ready.
     * `conversation.thinking.lazy`: load the full thinking text when its row is expanded.
     * `connection.id`: scope requests, event polls and disconnects to the exact connection token returned in ready.
     */
    val capabilities = listOf("settings.rich", "board.push", "board.latest", "notifications.events", "search.filters", "inbox.forward-note", "issues.models", "conversation.video-links", "conversation.video-stream", "conversation.handoff", "conversation.handoff.pending", "conversation.codex-speed", "relay", "relay.images", "navigation.version", "board.version", "sessions.version",
        "sessions.archived", "sessions.delta", "board.delta", "inbox.version", "lists.push", "board.sync", "board.messages", "board.fields", "conversation.sync", "conversation.tools.compact", "conversation.thinking.lazy", "catalog.version", "config.v1", "connection.id")
    @Volatile var version = ""
    @Volatile var build = ""
    fun json(): JSONObject = JSONObject().put("app", JSONObject().put("platform", "android").put("version", version).put("build", build))
        .put("capabilities", org.json.JSONArray(capabilities))
}

class DuduApi(endpoint: Endpoint, private val expectedComputer: String? = endpoint.computerId) {
    @Volatile var endpoint: Endpoint = endpoint
        private set
    var language: String = ""
    private val connecting = Mutex()
    @Volatile private var retired = false
    fun retire() { retired = true; client.dispatcher.cancelAll() }

    @Volatile private var facts = ConnectionFacts()
    @Volatile private var connectionId: String? = null
    val textOnly: Boolean get() = facts.textOnly
    val relayImages: Boolean get() = facts.relayImages
    @Volatile var supportsListUpdates = false
        private set
    @Volatile var supportsBoardSync = false
        private set
    @Volatile var supportsNativeConfig = false
        private set
    @Volatile private var offeredBoardCursor: String? = null

    /** A request that a text-only connection must not make is refused here, before it is sent: the computer would refuse it too (`FORBIDDEN`), and Relay would. */
    private fun requireFullConnection() { if (textOnly) throw ApiFailure("FORBIDDEN") }

    /** What one request met on its way, for the diagnostics: a connection made for it or one taken from the pool, and how long that one had lain idle. */
    private class Trace { @Volatile var fresh = false; @Volatile var idleMs: Long? = null }
    private val released = java.util.Collections.synchronizedMap(java.util.WeakHashMap<Connection, Long>())
    private val tracing = object : EventListener() {
        override fun connectStart(call: Call, inetSocketAddress: java.net.InetSocketAddress, proxy: java.net.Proxy) {
            call.request().tag(Trace::class.java)?.fresh = true
        }
        override fun connectionAcquired(call: Call, connection: Connection) {
            val trace = call.request().tag(Trace::class.java) ?: return
            if (!trace.fresh) released[connection]?.let { trace.idleMs = (System.nanoTime() - it) / 1_000_000 }
        }
        override fun connectionReleased(call: Call, connection: Connection) { released[connection] = System.nanoTime() }
    }
    private val client = OkHttpClient.Builder()
        .followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false)
        // The computer closes a connection that has lain idle for a few seconds (Node's keep-alive: five). One that the phone still held after that was reused by the next request and was dead
        // at once: `session.send` after 7.6 s of idleness failed with `IOException.end_of_stream` on three first sends in a row (owner, 2026-11-21: "发消息第一次总是提示连接暂时不可用，第二次才发出去").
        // The pool lets an idle connection go after four seconds, before the computer does; the next request then makes its own (a few milliseconds on a LAN).
        .connectionPool(ConnectionPool(5, 4, TimeUnit.SECONDS))
        .connectTimeout(12, TimeUnit.SECONDS).readTimeout(35, TimeUnit.SECONDS)
        .eventListener(tracing)
        .build()

    suspend fun connect(): JSONObject = connecting.withLock {
        try {
            if (endpoint.deviceId == null) {
                // Legacy links can authenticate only at their original origin. Upgrade their
                // identity before any alternative address is allowed to receive credentials.
                val computer = connectAt(endpoint)
                if (endpoint.deviceId == null || ConnectionAddress.parse(endpoint.origin).kind == "lan" ||
                    endpoint.addresses.none { it.kind == "lan" }) return@withLock computer
            }
            establish()
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            // In the iPhone's words: an address that did not answer in time is 连接超时, and a computer with a LAN address says which kind of address could not be reached (`routeFailure`).
            val code = when (error) {
                is ApiFailure -> error.code
                is java.io.InterruptedIOException -> "TIMEOUT"
                is IOException -> "CONNECTION_FAILED"
                else -> throw error
            }
            val route = routeFailure(code, endpoint.addresses.any { it.kind == ConnectionAddress.LAN }, endpoint.addresses.any { it.kind != ConnectionAddress.LAN })
            // A plain network failure keeps what was thrown, so that the diagnostics can still tell a refused connection from a reset one.
            throw when {
                route != code -> ApiFailure(route)
                error is ApiFailure -> error
                code == "TIMEOUT" -> ApiFailure("TIMEOUT")
                else -> error
            }
        }
    }

    private suspend fun establish(): JSONObject {
        var failure: Exception = ApiFailure("CONNECTION_FAILED")
        // The local network first, then the public address, and Relay only after both.
        for (kind in ConnectionAddress.KINDS) {
            val remaining = endpoint.addresses.filter { it.kind == kind }.toMutableList()
            while (remaining.isNotEmpty()) {
                val address = try { firstVerified(remaining) }
                catch (e: Exception) {
                    if (e is CancellationException) throw e
                    failure = failureOnRoute(kind, e); break
                }
                remaining.remove(address)
                try {
                    return connectAt(endpoint.selecting(address)).also {
                        DuduLog.record("connection.route", state = kind, counts = mapOf(
                            "lanAddressCount" to endpoint.addresses.count { it.kind == ConnectionAddress.LAN }.toLong(),
                            "publicAddressCount" to endpoint.addresses.count { it.kind == ConnectionAddress.PUBLIC }.toLong()))
                    }
                }
                catch (e: Exception) {
                    if (e is CancellationException) throw e
                    val failed = failureOnRoute(kind, e)
                    if (failed is ApiFailure && failed.code in listOf("AUTH_FAILED", "UNAUTHORIZED", "IDENTITY_MISMATCH", "PROTOCOL_ERROR")) throw failed
                    failure = failed
                }
            }
        }
        throw failure
    }

    /**
     * What a route that did not answer leaves as the connection's failure. Relay in front of a computer that is not there says its own words (`HOST_OFFLINE`, a refusal of a request's shape, or the
     * error page of the server in front of it, which is no answer the app can read), and no screen has a text for those: to the person it is the connection that failed, as any other route's
     * failure is, so the app tries again by itself. Only a computer that was reached and said no (a token or an identity that does not fit) is told as it is.
     */
    private fun failureOnRoute(kind: String, error: Exception): Exception =
        if (kind == ConnectionAddress.RELAY && error is ApiFailure && error.code !in listOf("AUTH_FAILED", "UNAUTHORIZED", "IDENTITY_MISMATCH"))
            ApiFailure("CONNECTION_FAILED")
        else error

    private fun JSONObject.connectionRoutes(): List<ConnectionAddress> = getJSONArray("addresses").objects().map {
        ConnectionAddress.parse(it.getString("url"), it.getString("kind"))
    }

    suspend fun syncRoutes(params: JSONObject): Boolean = connecting.withLock {
        val current = endpoint
        val computer = current.computerId ?: return@withLock false
        val routes = ConnectionFacts.parse(params)
        val updated = runCatching {
            current.identified(computer, current.deviceId, params.connectionRoutes(), routes.relayHostId, routes.relayEnabled)
        }.getOrNull() ?: return@withLock false
        if (current.addresses == updated.addresses) return@withLock false
        endpoint = updated
        true
    }

    private suspend fun connectAt(candidate: Endpoint): JSONObject {
        val ready = postAt("/api/v1/connect", AppDeclaration.json(), origin = candidate.origin, timeoutSeconds = 12)
        if (retired) throw CancellationException("Computer switched")
        if (ready.optString("type") != "ready" || ready.optInt("protocol") != 1)
            throw ApiFailure("PROTOCOL_ERROR")
        val computer = ready.getJSONObject("computer")
        val expected = expectedComputer ?: endpoint.computerId
        if (expected != null && computer.getString("id") != expected ||
            candidate.deviceId != null && ready.optString("deviceId") != candidate.deviceId)
            throw ApiFailure("IDENTITY_MISMATCH")
        val facts = ConnectionFacts.parse(ready)
        endpoint = try {
            require(computer.getString("name").isNotBlank())
            val routes = if (computer.has("addresses")) computer.connectionRoutes() else null
            candidate.identified(computer.getString("id"), ready.nullableString("deviceId"), routes, facts.relayHostId, facts.relayEnabled)
        } catch (_: Exception) { throw ApiFailure("PROTOCOL_ERROR") }
        this.facts = facts
        connectionId = ready.nullableString("connectionId")
        val capabilities = ready.optJSONArray("capabilities")?.strings().orEmpty()
        supportsListUpdates = "lists.push" in capabilities
        supportsBoardSync = "board.sync" in capabilities
        supportsNativeConfig = "config.v1" in capabilities
        offeredBoardCursor = null
        return computer
    }

    private suspend fun firstVerified(routes: List<ConnectionAddress>): ConnectionAddress = coroutineScope {
        val results = Channel<Pair<ConnectionAddress, Exception?>>(Channel.UNLIMITED)
        val jobs = routes.map { address -> launch {
            val failure = try { probe(address); null } catch (e: Exception) {
                if (e is CancellationException) throw e
                e
            }
            results.send(address to failure)
        } }
        try {
            var failure: Exception = ApiFailure("CONNECTION_FAILED")
            repeat(routes.size) {
                val (address, error) = results.receive()
                if (error == null) return@coroutineScope address
                if (failure !is ApiFailure || error is ApiFailure) failure = error
            }
            throw failure
        } finally { jobs.forEach { it.cancel() } }
    }

    private suspend fun probe(address: ConnectionAddress) {
        val expected = endpoint
        val computer = expected.computerId ?: throw ApiFailure("IDENTITY_MISMATCH")
        val device = expected.deviceId ?: throw ApiFailure("IDENTITY_MISMATCH")
        val nonce = UUID.randomUUID().toString().replace("-", "")
        val reply = postAt("/api/v1/probe", json("nonce" to nonce, "deviceId" to device),
            origin = address.origin, authenticated = false, maxBytes = 4096,
            timeoutSeconds = if (address.kind == "lan") 2 else 5)
        if (reply.optInt("protocol") != 1 || reply.optString("computerId") != computer ||
            reply.optString("deviceId") != device) throw ApiFailure("IDENTITY_MISMATCH")
        val signature = reply.optString("deviceProof")
        if (!signature.matches(Regex("[A-Za-z0-9_-]{43}"))) throw ApiFailure("IDENTITY_MISMATCH")
        val key = MessageDigest.getInstance("SHA-256").digest(expected.token.toByteArray(Charsets.UTF_8))
        val mac = Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(key, "HmacSHA256")) }
        val proof = mac.doFinal("dudu-route:v1:$nonce:$computer:$device".toByteArray(Charsets.UTF_8))
        if (!MessageDigest.isEqual(proof, Base64.getUrlDecoder().decode(signature))) throw ApiFailure("IDENTITY_MISMATCH")
    }

    /** `timeoutSeconds` bounds the whole request (the iPhone's `timeoutSeconds`); without it a request waits as long as the connection's own read timeout lets it. */
    suspend fun requestValue(method: String, params: JSONObject = JSONObject(), timeoutSeconds: Long? = null): Any {
        return when (method) {
            "session.list" -> sessionList(params.optBoolean("archived"), timeoutSeconds).getJSONArray("sessions")
            else -> fetchValue(method, params, timeoutSeconds)
        }
    }

    private suspend fun fetchValue(method: String, params: JSONObject, timeoutSeconds: Long? = null): Any {
        if (facts.let { it.textOnly && TextMode.refuses(method, params, it.relayImages) }) throw ApiFailure("FORBIDDEN")
        val id = UUID.randomUUID().toString()
        val body = json("id" to id, "method" to method, "params" to params)
        val envelope = try { postAt("/api/v1/request", body, timeoutSeconds = timeoutSeconds) }
        catch (error: IOException) {
            // A server may close an idle pooled socket just as a read starts.
            // Only these side-effect-free reads may reconnect; never replay a mutation. The one exception is a send that carries its own input id
            // (the computer keeps a message by that id and ignores a second copy, as the iPhone relies on) and that found a pooled connection already closed.
            val replay = method in replayableWrites && error is StaleConnection && params.has("requestId")
            if (error is ApiFailure || method !in repeatableReads && !replay) throw error
            DuduLog.record("http.request.retry", method = method, requestId = id, detail = DuduLog.describe(error))
            postAt("/api/v1/request", body, timeoutSeconds = timeoutSeconds)
        }
        if (retired) throw CancellationException("Computer switched")
        // The plugin answered, and said no: the request itself was delivered (`http.request.complete` is its line).
        fun refused(code: String, words: String? = null): ApiFailure {
            DuduLog.record("request.refused", "warn", method = method, requestId = id, code = code)
            return ApiFailure(code, words)
        }
        if (envelope.optString("id") != id) throw refused("PROTOCOL_ERROR")
        if (!envelope.optBoolean("ok")) throw refused(envelope.optJSONObject("error")?.optString("code") ?: "UPSTREAM_ERROR")
        val result = envelope.opt("result") ?: throw refused("PROTOCOL_ERROR")
        if (result is JSONObject && result.has("outcome") && result.optString("outcome") !in listOf("success", "no_op"))
            throw refused(result.optString("code", "UPSTREAM_ERROR"), result.nullableString("message")?.trim()?.takeIf { it.isNotEmpty() }?.take(500))
        return result
    }

    private val activeSessions = CachedNativeList("sessions")
    private val archivedSessions = CachedNativeList("sessions")
    private val board = CachedNativeList("conversations")
    private val inbox = mapOf("todo" to CachedNativeList("items"), "done" to CachedNativeList("items"))

    fun restoreLists(boardData: JSONObject?, sidebar: JSONObject, inboxData: JSONObject) {
        restoreBoard(boardData)
        activeSessions.restore(sidebar.optJSONObject("active"))
        archivedSessions.restore(sidebar.optJSONObject("archive"))
        inbox.forEach { (tab, list) -> list.restore(inboxData.optJSONObject(tab)) }
    }

    fun restoreBoard(value: JSONObject?) {
        board.restore(value)
        offeredBoardCursor = null
    }

    fun hasBoardCursor(): Boolean = board.cursor() != null
    fun needsBoardRead(): Boolean = !supportsBoardSync || !hasBoardCursor() || offeredBoardCursor != null

    suspend fun sessionList(archived: Boolean = false, timeoutSeconds: Long? = null): JSONObject {
        val list = if (archived) archivedSessions else activeSessions
        return list.read { known ->
            when (val result = fetchValue("session.list", json("archived" to archived, "known" to known), timeoutSeconds)) {
                is JSONObject -> result
                is JSONArray -> json("sessions" to result)
                else -> throw ApiFailure("PROTOCOL_ERROR")
            }
        }
    }

    suspend fun applySessions(update: JSONObject) = activeSessions.apply(update)

    suspend fun inboxPage(params: JSONObject): JSONObject {
        val page = inbox[params.optString("tab", "todo")]
        if (page == null || params.has("cursor") || params.has("connector")) return request("inbox.list", params)
        return page.read { known -> request("inbox.list", params.copyJson().put("known", known)) }
    }

    suspend fun applyInbox(tab: String, update: JSONObject) = inbox[tab]?.apply(update)

    private val replayableWrites = setOf("session.send")

    private val repeatableReads = setOf(
        "board.list", "catalog.get", "config.get", "navigation.get", "plugins.list", "quota.get",
        "workspace.list", "session.list", "session.summary", "session.search", "session.page", "session.tool", "session.thinking",
        "session.team", "session.jobs", "session.job.output", "session.changes", "session.diff",
        "files.list", "files.read", "issue.get", "issue.options", "issue.models", "issue.parents", "issue.pick",
        "inbox.list", "inbox.get", "tasks.list", "tasks.get", "tasks.options", "tasks.history",
        "settings.page", "settings.data", "assistant.todos", "assistant.reply.read",
    )

    suspend fun request(method: String, params: JSONObject = JSONObject(), timeoutSeconds: Long? = null): JSONObject =
        requestValue(method, params, timeoutSeconds) as? JSONObject ?: throw ApiFailure("PROTOCOL_ERROR")

    suspend fun array(method: String, params: JSONObject = JSONObject()): JSONArray =
        requestValue(method, params) as? JSONArray ?: throw ApiFailure("PROTOCOL_ERROR")

    private data class DecodedBoard(val source: JSONObject, val value: Pair<Home, String>)
    @Volatile private var decodedBoard: DecodedBoard? = null

    suspend fun home(update: JSONObject? = null): Pair<Home, String> {
        val sync = supportsBoardSync
        val key = if (sync) "syncCursor" else "version"
        return try {
            board.resolve(update, key, fetch = { known ->
                val params = json("tab" to Scope.All.wire, "layout" to "chat", "filterData" to true)
                if (sync) params.put("sync", true).put("syncCursor", known) else params.put("known", known)
                request("board.list", params)
            }) { raw ->
                val cached = decodedBoard?.takeIf { it.source === raw }
                cached?.value ?: withContext(Dispatchers.Default) {
                    Home.parse(raw, Scope.All) to raw.toString()
                }.also { decodedBoard = DecodedBoard(raw, it) }
            }
        } finally {
            offeredBoardCursor = null
        }
    }

    suspend fun options(): Options {
        val result = request("issue.options")
        val available = request("catalog.get")
        val providers = available.optJSONArray("providers")?.objects() ?: emptyList()
        return Options(
            result.getJSONArray("statuses").objects().map(Status::parse),
            result.getJSONArray("projects").objects().map { Project(it.getString("name"), it.nullableString("path")) },
            result.getJSONArray("labels").objects().map(Label::parse),
            providers.map { it.getString("id") }.distinct(),
            attachments = result.optBoolean("attachments"),
            modelSelection = result.optBoolean("modelSelection"),
        )
    }

    suspend fun events(cursor: Long, conversationCursor: String? = null): JSONObject {
        val boardCursor = if (supportsBoardSync) board.cursor()?.takeUnless { it == offeredBoardCursor } else null
        val params = json("cursor" to cursor, "waitMs" to 25000)
        if (boardCursor != null) params.put("boardCursor", boardCursor)
        if (conversationCursor != null) params.put("conversationCursor", conversationCursor)
        val result = post("events", params)
        if (boardCursor != null && boardCursor == board.cursor() && result.has("board")) offeredBoardCursor = boardCursor
        return result
    }

    suspend fun disconnect() {
        val currentConnectionId = connectionId
        connectionId = null
        facts = ConnectionFacts()
        supportsListUpdates = false
        supportsBoardSync = false
        supportsNativeConfig = false
        offeredBoardCursor = null
        postAt("/api/v1/disconnect", JSONObject(), timeoutSeconds = 2, allowRetired = true, connectionIdOverride = currentConnectionId)
    }

    suspend fun upload(id: String, name: String, length: Long?, open: () -> java.io.InputStream): JSONObject = withContext(Dispatchers.IO) {
        if (retired) throw CancellationException("Computer switched")
        requireFullConnection()
        val requestId = UUID.randomUUID().toString()
        val body = object : RequestBody() {
            override fun contentType() = "application/octet-stream".toMediaType()
            override fun contentLength() = length ?: -1
            override fun isOneShot() = true
            override fun writeTo(sink: okio.BufferedSink) {
                open().use { input ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        if (retired) throw IOException("Computer switched")
                        val count = input.read(buffer)
                        if (count < 0) break
                        sink.write(buffer, 0, count)
                    }
                }
            }
        }
        val url = "${endpoint.origin}/api/v1/file/upload".toHttpUrl().newBuilder()
            .addQueryParameter("id", id).addQueryParameter("name", name).build()
        val request = Request.Builder().url(url).header("Authorization", "Bearer ${endpoint.token}")
            .header("X-Dudu-Request-ID", requestId).header("X-Dudu-Client", "android")
            .header("Accept-Language", language.ifBlank { Locale.getDefault().toLanguageTag() })
            .apply { connectionId?.let { header("X-Dudu-Connection-Id", it) } }
            .post(body).build()
        val started = System.nanoTime()
        val response = try { client.newCall(request).await() } catch (error: Exception) {
            if (error !is CancellationException) DuduLog.failure("file.upload.fail", error, requestId = requestId,
                elapsedMs = (System.nanoTime() - started) / 1_000_000)
            throw error
        }
        response.use {
            DuduLog.record("file.upload.answer", requestId = requestId, elapsedMs = (System.nanoTime() - started) / 1_000_000,
                counts = mapOf("httpStatus" to it.code.toLong()))
            // A forwarding server in front of the computer (nginx and the like) refuses a body over its limit with an HTML page, not our JSON.
            if (it.code == 413) throw ApiFailure("LIMIT_EXCEEDED")
            val text = it.body?.source()?.let { source ->
                val buffer = okio.Buffer()
                while (true) { val count = source.read(buffer, 8192); if (count < 0) break; if (buffer.size > 65536) throw ApiFailure("PROTOCOL_ERROR") }
                buffer.readUtf8()
            } ?: throw ApiFailure("PROTOCOL_ERROR")
            val result = JSONObject(text)
            if (!it.isSuccessful || !result.optBoolean("ok")) throw ApiFailure(result.optJSONObject("error")?.optString("code") ?: "UPSTREAM_ERROR")
            if (result.optString("id") != requestId || retired) throw ApiFailure("PROTOCOL_ERROR")
            result.getJSONObject("result")
        }
    }

    suspend fun video(params: JSONObject, open: () -> java.io.OutputStream): String = withContext(Dispatchers.IO) {
        if (retired) throw CancellationException("Computer switched")
        requireFullConnection()
        val request = Request.Builder().url("${endpoint.origin}/api/v1/file/video")
            .header("Authorization", "Bearer ${endpoint.token}").header("X-Dudu-Request-ID", UUID.randomUUID().toString())
            .header("X-Dudu-Client", "android")
            .apply { connectionId?.let { header("X-Dudu-Connection-Id", it) } }
            .header("Accept", "video/*").post(params.toString().toRequestBody("application/json".toMediaType())).build()
        client.newCall(request).await().use { response ->
            if (!response.isSuccessful) throw ApiFailure("UPSTREAM_ERROR")
            val type = response.header("Content-Type").orEmpty().substringBefore(';')
            if (type !in listOf("video/mp4", "video/x-m4v", "video/quicktime")) throw ApiFailure("PROTOCOL_ERROR")
            val expected = response.header("X-Dudu-File-Bytes")?.toLongOrNull()?.takeIf { it > 0 } ?: throw ApiFailure("PROTOCOL_ERROR")
            val stream = response.body?.byteStream() ?: throw ApiFailure("PROTOCOL_ERROR")
            open().use { output ->
                val buffer = ByteArray(64 * 1024)
                var received = 0L
                while (true) {
                    currentCoroutineContext().ensureActive()
                    if (retired) throw CancellationException("Computer switched")
                    val count = stream.read(buffer)
                    if (count < 0) break
                    received += count
                    if (received > expected) throw ApiFailure("PROTOCOL_ERROR")
                    output.write(buffer, 0, count)
                }
                if (received != expected) throw ApiFailure("PROTOCOL_ERROR")
            }
            type
        }
    }

    suspend fun videoCover(params: JSONObject): JSONObject? = try {
        videoRequest("cover", params).first.optJSONObject("poster")
    } catch (error: ApiFailure) {
        if (error.code == "UNSUPPORTED") null else throw error
    }

    suspend fun videoStream(params: JSONObject): android.net.Uri {
        val (result, origin) = videoRequest("stream", params)
        val ticket = result.optString("ticket")
        if (!Regex("[A-Za-z0-9_-]{43}").matches(ticket)) throw ApiFailure("PROTOCOL_ERROR")
        return android.net.Uri.parse("$origin/api/v1/file/video/stream/$ticket")
    }

    private suspend fun videoRequest(action: String, params: JSONObject): Pair<JSONObject, String> = withContext(Dispatchers.IO) {
        requireFullConnection()
        val origin = endpoint.origin
        val id = UUID.randomUUID().toString()
        val envelope = postAt("/api/v1/file/video/$action", params, origin,
            maxBytes = 768 * 1024, timeoutSeconds = 20, transferId = id)
        if (retired || origin != endpoint.origin) throw CancellationException("Computer switched")
        if (envelope.optString("id") != id) throw ApiFailure("PROTOCOL_ERROR")
        if (!envelope.optBoolean("ok")) throw ApiFailure(envelope.optJSONObject("error")?.optString("code") ?: "UPSTREAM_ERROR")
        envelope.getJSONObject("result") to origin
    }

    suspend fun openPage(page: String, target: String?, sessionId: String?, computerId: String): OpenPage {
        requireFullConnection()
        val value = postAt("/web/open", json("page" to page).apply {
            target?.let { put("target", it) }; sessionId?.let { put("sessionId", it) }
        })
        return OpenPage.parse(value, endpoint.origin, computerId)
    }

    suspend fun closePage(page: OpenPage) = withContext(Dispatchers.IO) {
        val request = Request.Builder().url(page.url + "rpc")
            .header("Cookie", "dudu_ui=${page.cookie}").header("X-Dudu-Page", "1")
            .post(json("method" to "web.close", "params" to json()).toString()
                .toRequestBody("application/json".toMediaType())).build()
        runCatching {
            val call = client.newCall(request)
            call.timeout().timeout(3, TimeUnit.SECONDS)
            call.await().close()
        }
        Unit
    }

    private suspend fun post(route: String, body: JSONObject): JSONObject =
        postAt("/api/v1/$route", body)

    private suspend fun postAt(path: String, body: JSONObject, origin: String = endpoint.origin,
        authenticated: Boolean = true, maxBytes: Long = 24 * 1024 * 1024,
        timeoutSeconds: Long? = null, allowRetired: Boolean = false, transferId: String? = null,
        connectionIdOverride: String? = null): JSONObject = withContext(Dispatchers.IO) {
        if (retired && !allowRetired) throw CancellationException("Computer switched")
        val trace = Trace()
        val builder = Request.Builder().url("$origin$path")
            .header("X-Dudu-Client", "android")
            .header("Accept-Language", language.ifBlank { Locale.getDefault().toLanguageTag() })
            .header("Cache-Control", "no-store")
            .tag(Trace::class.java, trace)
        if (authenticated) builder.header("Authorization", "Bearer ${endpoint.token}")
        val activeConnectionId = connectionIdOverride ?: if (path == "/api/v1/connect" || path == "/api/v1/probe") null else connectionId
        activeConnectionId?.let { builder.header("X-Dudu-Connection-Id", it) }
        transferId?.let { builder.header("X-Dudu-Request-ID", it) }
        builder.post(body.toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
        // A request allowed longer than the connection's read timeout (adding a connector: 120 s) reads for that long; the client shares the same pool.
        val reader = if ((timeoutSeconds ?: 0) > 35) client.newBuilder().readTimeout(timeoutSeconds!!, TimeUnit.SECONDS).build() else client
        val call = reader.newCall(builder.build())
        timeoutSeconds?.let { call.timeout().timeout(it, TimeUnit.SECONDS) }
        // The diagnostics name a request by its route and method, the address by its kind, never by the address itself.
        val route = path.substringAfterLast('/')
        val method = if (route == "request") body.optString("method") else null
        val requestId = if (route == "request") body.optString("id") else null
        val started = System.nanoTime()
        var status = 0L
        var size = 0L
        fun elapsed() = (System.nanoTime() - started) / 1_000_000
        fun met() = "$route.${if (trace.fresh) "fresh" else "pooled"}.${runCatching { ConnectionAddress.parse(origin).kind }.getOrDefault("unknown")}"
        fun measured() = buildMap {
            if (status > 0) put("httpStatus", status)
            if (size > 0) put("payloadBytes", size)
            trace.idleMs?.let { put("idleMs", it) }
        }
        try {
            val response = call.await()
            response.use {
                status = it.code.toLong()
                if (transferId != null && status == 404L) throw ApiFailure("UNSUPPORTED")
                val source = it.body?.source() ?: throw ApiFailure("PROTOCOL_ERROR")
                // Bound decompressed bytes, including a response without Content-Length.
                val buffer = okio.Buffer()
                while (true) {
                    val count = source.read(buffer, 8192)
                    if (count == -1L) break
                    size += count
                    if (size > maxBytes) throw ApiFailure("LIMIT_EXCEEDED")
                }
                val data = try { JSONObject(buffer.readUtf8()) } catch (_: Exception) { throw ApiFailure("PROTOCOL_ERROR") }
                if (!it.isSuccessful) throw ApiFailure(data.optJSONObject("error")?.optString("code") ?: "UPSTREAM_ERROR")
                // A long poll that came back is counted by the one who polls (`events.batch`, `events.idle`): a line each would fill the file.
                if (route != "events") DuduLog.record("http.request.complete", method = method, requestId = requestId,
                    elapsedMs = elapsed(), counts = measured(), state = met())
                data
            }
        } catch (error: Exception) {
            if (error !is CancellationException) DuduLog.record("http.request.fail", "warn", method = method, requestId = requestId,
                elapsedMs = elapsed(), counts = measured(), state = met(), code = (error as? ApiFailure)?.code ?: "CONNECTION_FAILED",
                detail = if (error is ApiFailure) null else DuduLog.describe(error))
            // A pooled connection that died before any answer: the computer never had the request.
            throw if (error is IOException && error !is ApiFailure && status == 0L && !trace.fresh) StaleConnection(error) else error
        }
    }
}

internal suspend fun Call.await(): Response = suspendCancellableCoroutine { continuation ->
    continuation.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
            if (continuation.isActive) continuation.resumeWithException(e)
        }
        override fun onResponse(call: Call, response: Response) {
            continuation.resume(response) { _, resource, _ -> resource.close() }
        }
    })
}
