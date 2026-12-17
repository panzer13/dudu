package app.dudu.android.data

import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

internal fun JSONObject.issueLabel(): String {
    val title = optString("title")
    return optJSONObject("parent")?.nullableString("title")?.let { "$it#$title" } ?: title
}

internal fun JSONObject.matchesIssue(words: String): Boolean {
    val parent = optJSONObject("parent")
    return issueLabel().contains(words, true) || (nullableString("ref") ?: "#${optLong("id")}").contains(words, true)
        || (parent != null && (parent.nullableString("ref") ?: "#${parent.optLong("id")}").contains(words, true))
}

enum class Scope(val wire: String) {
    Active("active"), Unread("unread"), All("all");

    /** 未读 is about reading, not workflow: it holds every unread conversation, whatever its status. */
    fun includes(row: Conversation): Boolean = when (this) {
        Active -> row.id == "assistant" || row.issue?.statusType in activeTypes
        Unread -> row.unread
        All -> true
    }

    private companion object {
        val activeTypes = setOf("todo", "in_progress", "in_review")
    }
}

data class Project(val name: String, val path: String?) {
    fun json() = json("name" to name, "path" to path)
}
data class Status(val id: String, val name: String?, val type: String, val isDefault: Boolean,
    val color: String? = null, val iconProgress: Float? = null) {
    companion object {
        fun parse(o: JSONObject) = Status(o.getString("id"), o.nullableString("name"),
            o.getString("type"), o.optBoolean("isDefault"), o.nullableString("color"),
            if (o.isNull("iconProgress")) null else o.getDouble("iconProgress").toFloat())
    }
}
data class Label(val id: Long, val name: String, val color: String? = null) {
    companion object {
        fun parse(o: JSONObject) = Label(o.getLong("id"), o.getString("name"), o.nullableString("color"))
    }
}
data class Options(val statuses: List<Status>, val projects: List<Project>, val labels: List<Label>,
    val agents: List<String>, val attachments: Boolean = false, val modelSelection: Boolean = false) {
    val initialStatus: Status? get() = statuses.firstOrNull { it.type == "in_progress" }
        ?: statuses.firstOrNull { it.isDefault } ?: statuses.firstOrNull()
}
data class Issue(
    val id: Long, val ref: String?, val title: String, val agent: String?, val status: String,
    val statusType: String, val priority: String, val project: Project?, val description: String,
    val parent: String?, val subTotal: Int, val subDone: Int,
    val dueAt: Long? = null, val labels: List<Label> = emptyList(),
    val createdAt: Long? = null, val source: String? = null, val sessionState: String? = null,
) {
    val labelIds: Set<Long> get() = labels.mapTo(mutableSetOf(), Label::id)

    companion object {
        fun parse(o: JSONObject): Issue {
            val p = o.optJSONObject("projectInfo")
            return Issue(o.getLong("id"), o.nullableString("ref"), o.getString("title"),
                o.nullableString("agent"), o.getString("status"), o.optString("statusType", o.getString("status")),
                o.optString("priority", "none"), p?.let { Project(it.getString("name"), it.nullableString("path")) }
                    ?: o.nullableString("project")?.let { Project(it, null) },
                o.optString("description"), o.optJSONObject("parent")?.optString("title"),
                o.optJSONObject("subIssues")?.optInt("total") ?: 0,
                o.optJSONObject("subIssues")?.optInt("done") ?: 0,
                if (o.isNull("dueAt")) null else o.getLong("dueAt"),
                o.optJSONArray("labels")?.objects()?.map(Label::parse).orEmpty(),
                if (o.isNull("createdAt")) null else o.getLong("createdAt"),
                o.nullableString("source"), o.nullableString("sessionState"))
        }
    }
}
data class Conversation(
    val id: String, val title: String, val sessionId: String?, val issue: Issue?, val preview: String,
    val receivedAt: Long, val sessionState: String, val unread: Boolean, val readSeq: Long, val pinned: Boolean,
    val previewSeq: Long? = null, val previewEntryId: String? = null,
    val messageEntries: List<JSONObject> = emptyList(), val unreadMessage: Boolean = false,
) {
    /** An issue that no agent has been given has no conversation to open: a tap says so (「请分配智能体」), and the long press has the Agent action. */
    val needsAgent: Boolean get() = issue?.agent == null && id != "assistant"
    val messagePosition: BoardMessagePosition? get() = sessionId?.takeIf { previewSeq != null || previewEntryId != null || unreadMessage }
        ?.let { BoardMessagePosition(it, if (unreadMessage) readSeq else previewSeq, previewEntryId, messageEntries) }

    companion object {
        fun parse(o: JSONObject): Conversation {
            val entries = o.rows("messageEntries")
            val read = o.optJSONObject("messageRead")
            val readSeq = o.getLong("readSeq")
            val latestSeq = o.optLong("previewSeq", -1)
            val latest = entries.firstOrNull { it.optLong("seq", -1) == latestSeq }
            val unreadEntry = read?.optString("kind") == "message" && entries.any { it.optLong("seq", -1) == readSeq }
            val unread = if (read == null) o.getBoolean("unread") else read.optBoolean("manual") ||
                (readSeq > read.getLong("through") && (read.optString("kind") != "message" || unreadEntry))
            val body = latest?.nullableString("text")?.trim()?.takeIf(String::isNotEmpty)?.let {
                if (latest.optString("type") == "assistant") it.substringAfterLast("\n\n") else it
            }?.take(300)
            val sessionState = o.getString("sessionState")
            val receivedAt = o.optLong("receivedAt", 0)
            return Conversation(
                o.getString("id"), o.getString("title"), o.nullableString("sessionId"),
                o.optJSONObject("issue")?.let(Issue::parse), plainPreview(body ?: o.optString("preview")),
                latest?.optLong("time", receivedAt) ?: receivedAt,
                if (read == null || sessionState == "processing") sessionState else if (unread) "unread" else "idle",
                unread, readSeq, o.getBoolean("pinned"), latestSeq.takeIf { it >= 0 }, o.nullableString("previewEntryId"),
                entries, unread && unreadEntry,
            )
        }
    }
}

data class BoardMessagePosition(
    val sessionId: String, val seq: Long?, val entryId: String?, val entries: List<JSONObject> = emptyList(),
) {
    fun isCoveredBy(session: Session?): Boolean {
        val transcript = session?.takeIf { it.id == sessionId }?.transcript ?: return false
        return if (seq != null) transcript.rows("entries").any {
            val position = it.optLong("seq", -1)
            (if (entries.isEmpty()) position >= seq else position == seq) && (it.optString("type") == "user" ||
                it.optString("type") == "assistant" && it.optString("text").isNotEmpty())
        }
            else transcript.rows("entries").any { it.optString("id") == entryId && it.optString("outcome") == "success" }
    }

    /** Reuse the board's messages as visible history without advancing the watch cursor. */
    fun seed(session: Session?, watchId: String): Session? {
        if (entries.isEmpty()) return session
        val old = session?.transcript
        val held = old?.rows("entries").orEmpty()
        val ids = held.mapTo(mutableSetOf()) { it.optString("id") }
        val hidden = old?.optJSONArray("hidden")?.strings()?.toSet().orEmpty()
        val missing = entries.filter { it.optLong("seq", -1).toString() !in hidden && ids.add(it.optString("id")) }
        if (missing.isEmpty()) return session
        val rows = (held + missing.map { it.copyJson().put("fromBoard", true) }).sortedBy { it.optLong("seq", -1) }
        val raw = session?.raw?.copyJson() ?: json("session" to json("id" to sessionId, "state" to "idle"))
        val transcript = (old?.copyJson() ?: json()).put("entries", JSONArray(rows))
        return Session.parse(raw.put("transcript", transcript), watchId, cached = true)
    }
}

fun unreadSessionCount(rows: List<Conversation>): Int =
    rows.filter { it.unread }.mapNotNull { it.sessionId }.toSet().size

data class Home(val rows: List<Conversation>, val pins: List<String>, val unreadCount: Int,
    val statuses: List<Status> = emptyList()) {
    val pinnedRows: List<Conversation> = if (pins.isEmpty()) emptyList() else {
        val byId = rows.associateBy(Conversation::id)
        pins.mapNotNull(byId::get)
    }

    companion object {
        fun parse(o: JSONObject, scope: Scope): Home {
            require(o.getString("outcome") == "success" && o.getString("tab") == scope.wire)
            val source = o.getJSONArray("conversations").objects()
            val rows = source.map(Conversation::parse)
            require(rows.map { it.id }.distinct().size == rows.size)
            val pins = o.getJSONArray("pins")
            val count = if (source.any { it.has("messageRead") }) unreadSessionCount(rows) else o.getInt("unreadCount")
            return Home(rows, (0 until pins.length()).map(pins::getString), count,
                o.optJSONArray("statuses")?.objects()?.map(Status::parse).orEmpty())
        }
    }
}
data class Message(val id: String, val role: String, val text: String, val streaming: Boolean,
    val requestId: String? = null, val reasoning: String = "", val attachments: List<JSONObject> = emptyList(),
    val raw: JSONObject = json(), val pending: Boolean = false) {
    internal fun sentPhoto(session: String, index: Int) = requestId?.let { SentPhoto(session, it, index) }
}
data class Session(
    val id: String, val watchId: String, val messages: List<Message>, val queue: List<Message>,
    val readPosition: JSONObject?, val state: String, val canceledRequestIds: Set<String> = emptySet(),
    val raw: JSONObject = json(), val cached: Boolean = false,
    /**
     * Inputs the computer has taken for the agent's next step and has not written into the history yet (a queued message after 插话发送).
     * They are shown at the end of the history as messages on their way, as the iPhone and DSH show them, and never in the queue:
     * a message that stayed in the queue's list after its 插话发送 looked as if the button had done nothing (owner, 2026-11-19).
     */
    val pendingInputs: List<Message> = emptyList(),
    val displayRows: List<TranscriptRow> = transcriptRows(messages, raw.optJSONObject("transcript"),
        state in listOf("running", "processing") || raw.optJSONObject("session")?.optString("status") == "running"),
) {
    val transcript get() = raw.optJSONObject("transcript")
    val processing get() = state in listOf("running", "processing") ||
        raw.optJSONObject("session")?.optString("status") == "running"
    /**
     * The turn is still open, but only for a harness's background work: the model has answered (owner, 2026-11-23: 「电脑早就结束了，只有一个后台任务在跑」). The running line and the stop
     * button go by `answering`, as the desktop draws it; sending and the queue still go by `processing`. The iPhone's `SessionSummary.backgroundOnly`.
     */
    val backgroundOnly get() = raw.optJSONObject("session")?.optBoolean("backgroundOnly") == true
    val answering get() = processing && !backgroundOnly
    private val known: Set<String> by lazy {
        (messages + queue + pendingInputs).flatMapTo(mutableSetOf()) { listOfNotNull(it.id, it.requestId) }
    }
    fun observed(requestId: String) = requestId in canceledRequestIds || requestId in known

    fun visibleMessages(pending: Message?): List<Message> {
        return visibleMessages(listOfNotNull(pending))
    }

    fun visibleMessages(pending: List<Message>): List<Message> {
        val seen = mutableSetOf<String>()
        val waiting = (queue + pending).filter {
            it.id !in canceledRequestIds && it.requestId !in canceledRequestIds
        }
        return (messages + waiting).filter { seen.add(it.requestId ?: it.id) }
    }

    companion object {
        fun parse(o: JSONObject, watchId: String, previous: Session? = null, cached: Boolean = false): Session {
            val raw = o.copyJson()
            raw.optJSONObject("transcript")?.let {
                raw.put("transcript", mergeTranscript(previous?.takeIf { it.id == o.getJSONObject("session").getString("id") }?.transcript, it))
            }
            fun messages(array: JSONArray?) = array?.objects()?.map {
                Message(it.getString("id"), it.optString("role", "user"), it.optString("text"),
                    it.optString("status") == "streaming", it.nullableString("requestId"),
                    it.optString("reasoning"), it.rows("attachments"), it)
            } ?: emptyList()
            val transcript = raw.optJSONObject("transcript")
            val entries = transcript?.rows("entries")?.map {
                Message(it.getString("id"), it.optString("type"), it.optString("text"), false,
                    it.nullableString("requestId"), it.optString("reasoning"), it.rows("attachments"), it)
            }
            val live = transcript?.optJSONObject("live")?.let {
                Message(it.getString("id"), "assistant", it.optString("text"), true,
                    reasoning = it.optString("reasoning"), raw = it)
            }
            return Session(o.getJSONObject("session").getString("id"), watchId,
                entries?.plus(listOfNotNull(live)) ?: messages(o.optJSONArray("messages")),
                messages(o.optJSONArray("queuedMessages")),
                o.optJSONObject("readPosition"), o.getJSONObject("session").optString("state",
                    o.getJSONObject("session").optString("status")),
                o.optJSONArray("canceledRequestIds")?.let { array ->
                    (0 until array.length()).map(array::getString).toSet()
                } ?: emptySet(), raw, cached,
                pendingInputs = messages(transcript?.optJSONArray("pendingInputs")).map { it.copy(pending = true) })
        }
    }
}

fun json(vararg entries: Pair<String, Any?>) = JSONObject().apply {
    entries.forEach { (key, value) -> put(key, value ?: JSONObject.NULL) }
}
fun JSONObject.nullableString(key: String) =
    if (isNull(key)) null else optString(key).takeIf(String::isNotEmpty)
fun JSONArray.objects() = (0 until length()).map(::getJSONObject)

fun initials(title: String): String {
    val value = title.trim()
    Regex("^[A-Za-z0-9]+").find(value)?.value?.let {
        return (if (it.length <= 3) it else it.take(2)).uppercase(Locale.ROOT)
    }
    Regex("^\\p{IsHan}{1,2}").find(value)?.let { return it.value }
    return String(value.codePoints().limit(2).toArray(), 0, minOf(value.codePointCount(0, value.length), 2))
}

/** How many tones a letter avatar has: the twelve of the Desktop (`--tone-0` to `--tone-11`) and the iPhone, seven until 2026-11-18 (owner: "加到 12 种吧"). */
const val AVATAR_TONES = 12

fun avatarTone(title: String): Int {
    var hash = 0L
    title.codePoints().forEach { hash = (hash * 31 + it) and 0xffffffffL }
    return (hash % AVATAR_TONES).toInt()
}

fun plainPreview(value: String): String = value
    .replace(Regex("!\\[[^]]*]\\([^)]*\\)"), "［图片］")
    .replace(Regex("\\[([^]]+)]\\([^)]*\\)"), "$1")
    .replace(Regex("```[\\s\\S]*?```")) { it.value.removePrefix("```").removeSuffix("```") }
    .replace(Regex("[*`#>_~]"), "")
    .replace(Regex("\\s+"), " ").trim()
