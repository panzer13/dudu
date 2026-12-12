package app.dudu.android.data

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject

/** Keeps the exact server rows used as the base for version checks and cursor updates. */
internal class CachedNativeList(private val field: String) {
    private val mutex = Mutex()
    @Volatile private var held: JSONObject? = null

    fun restore(value: JSONObject?) {
        held = value?.takeIf { it.optJSONArray(field) != null }
    }

    fun cursor(): String? = held?.nullableString("syncCursor")?.takeIf { it.isNotBlank() && it.length <= 128 }

    suspend fun read(fetch: suspend (String?) -> JSONObject): JSONObject =
        resolve(fetch = fetch) { it }

    suspend fun <T> resolve(
        update: JSONObject? = null,
        key: String = "version",
        fetch: suspend (String?) -> JSONObject,
        prepare: suspend (JSONObject) -> T,
    ): T = mutex.withLock {
        val known = held?.nullableString(key)
        val value = update?.let { materialize(it, key) }
            ?: materialize(fetch(known), key) ?: materialize(fetch(null), key)
            ?: throw ApiFailure("PROTOCOL_ERROR")
        val prepared = prepare(value)
        held = value
        prepared
    }

    suspend fun apply(update: JSONObject): JSONObject? = mutex.withLock {
        materialize(update)?.also { held = it }
    }

    private fun materialize(value: JSONObject, key: String = "version"): JSONObject? {
        val previous = held
        val known = previous?.nullableString(key)
        val version = value.nullableString(key)
        if (known != null && version == known) return previous
        if (value.optBoolean("unchanged") || value.optBoolean("reset")) return null
        val fieldPatches = field == "conversations" && value.has("rowPatches")
        if (key == "syncCursor" && (fieldPatches || value.has("patches"))) {
            if (known == null || version == null || value.nullableString("syncBase") != known) return null
            val patchKey = if (fieldPatches) "rowPatches" else "patches"
            val patches = value.optJSONArray(patchKey) ?: return null
            if (patches.length() == 0) return null
            var rows = previous.optJSONArray(field) ?: return null
            for (index in 0 until patches.length()) {
                val delta = patches.optJSONObject(index) ?: return null
                rows = (if (fieldPatches) applyBoardFields(rows, delta) else applyDelta(rows, delta)) ?: return null
            }
            if (fieldPatches) {
                rows = JSONArray(rows.objects().map { row ->
                    row.shallowCopy().put("pinned", false)
                }.sortedWith(compareByDescending<JSONObject>(::boardTime).thenBy { it.getString("id") }))
            }
            return value.copyJson().apply {
                remove("syncBase")
                remove(patchKey)
                put(field, rows)
            }
        }
        if (field == "conversations" && value.has("compactRows")) return expandBoard(value)
        if (!value.has("delta")) return value.takeIf { it.optJSONArray(field) != null }
        val rows = previous?.optJSONArray(field) ?: return null
        val delta = value.optJSONObject("delta") ?: return null
        if (known == null || version == null || delta.nullableString("base") != known) return null
        val merged = applyDelta(rows, delta) ?: return null
        return value.copyJson().apply {
            remove("delta")
            put(field, merged)
        }
    }

    private fun expandBoard(value: JSONObject): JSONObject? {
        val compact = value.optJSONArray("compactRows") ?: return null
        val pins = value.optJSONArray("pins")?.strings()?.toSet() ?: return null
        val rows = JSONArray()
        for (index in 0 until compact.length()) {
            val row = compact.optJSONObject(index)?.copyJson() ?: return null
            val id = row.opt("id") as? String ?: return null
            row.optJSONObject("issue")?.let { issue ->
                if (!issue.has("id") && id.startsWith("issue:")) {
                    id.substringAfter("issue:").toLongOrNull()?.let { issue.put("id", it) }
                }
                if (!issue.has("title")) issue.put("title", row.opt("title"))
                if (!issue.has("sessionId")) issue.put("sessionId", row.opt("sessionId"))
                if (!issue.has("statusType")) issue.put("statusType", issue.opt("status"))
                if (!issue.has("priority")) issue.put("priority", "none")
            }
            row.put("pinned", id in pins)
            if (!row.has("sessionState")) row.put("sessionState", "idle")
            if (!row.has("deepSleep")) row.put("deepSleep", false)
            if (!row.has("unread")) row.put("unread", false)
            if (!row.has("readSeq")) row.put("readSeq", -1L)
            rows.put(row)
        }
        val ordered = JSONArray(rows.objects().sortedWith(compareByDescending<JSONObject>(::boardTime).thenBy { it.getString("id") }))
        return value.copyJson().apply {
            remove("compactRows")
            put(field, ordered)
        }
    }

    private fun applyBoardFields(rows: JSONArray, patch: JSONObject): JSONArray? {
        val byId = linkedMapOf<String, JSONObject>()
        for (index in 0 until rows.length()) {
            val row = rows.optJSONObject(index) ?: return null
            val id = row.opt("id") as? String ?: return null
            if (id.isEmpty() || byId.put(id, row) != null) return null
        }
        val removed = patch.optJSONArray("removed") ?: return null
        val gone = mutableSetOf<String>()
        for (index in 0 until removed.length()) {
            val id = removed.opt(index) as? String ?: return null
            if (!gone.add(id) || byId.remove(id) == null) return null
        }
        val edits = patch.optJSONArray("rows") ?: return null
        val changed = mutableSetOf<String>()
        for (index in 0 until edits.length()) {
            val edit = edits.optJSONObject(index) ?: return null
            val id = edit.opt("id") as? String ?: return null
            if (id.isEmpty() || id in gone || !changed.add(id)) return null
            val next = byId[id]?.shallowCopy() ?: JSONObject()
            for (key in edit.keys()) {
                val incoming = edit.opt(key)
                val issue = if (key == "issue") next.optJSONObject(key) else null
                if (issue != null && incoming is JSONObject) {
                    val merged = issue.shallowCopy()
                    for (name in incoming.keys()) {
                        if (incoming.isNull(name)) merged.remove(name) else merged.put(name, incoming.get(name))
                    }
                    next.put(key, merged)
                } else if (edit.isNull(key)) next.remove(key) else next.put(key, incoming)
            }
            byId[id] = next
        }
        return if (byId.size == patch.optInt("count", -1)) JSONArray(byId.values) else null
    }

    private fun JSONObject.shallowCopy() = JSONObject(this, keys().asSequence().toList().toTypedArray())

    private fun boardTime(row: JSONObject): Long {
        val preview = row.optLong("previewSeq", -1)
        val entry = row.rows("messageEntries").firstOrNull { preview >= 0 && it.optLong("seq", -1) == preview }
        val received = entry?.optLong("time", row.optLong("receivedAt")) ?: row.optLong("receivedAt")
        return if (received > 0) received else row.optJSONObject("issue")?.optLong("createdAt") ?: 0
    }

    private fun applyDelta(rows: JSONArray, delta: JSONObject): JSONArray? {
        fun key(id: Any?): String? = when (id) {
            is String -> id.takeIf(String::isNotEmpty)
            is Int, is Long -> id.toString()
            else -> null
        }
        val removed = delta.optJSONArray("removed") ?: return null
        val gone = mutableSetOf<String>()
        for (index in 0 until removed.length()) {
            if (!gone.add(key(removed.opt(index)) ?: return null)) return null
        }
        val upserts = delta.optJSONArray("upserts") ?: return null
        val inserts = mutableListOf<Pair<String?, JSONObject>>()
        val replaced = mutableSetOf<String>()
        for (index in 0 until upserts.length()) {
            val entry = upserts.optJSONObject(index) ?: return null
            val row = entry.optJSONObject("row") ?: return null
            val id = key(row.opt("id")) ?: return null
            val after = if (entry.has("after") && entry.isNull("after")) null else key(entry.opt("after")) ?: return null
            if (!replaced.add(id) || id in gone) return null
            inserts.add(after to row)
        }
        val result = mutableListOf<JSONObject>()
        val ids = mutableSetOf<String>()
        val previous = mutableMapOf<String, JSONObject>()
        for (index in 0 until rows.length()) {
            val row = rows.optJSONObject(index) ?: return null
            val id = key(row.opt("id")) ?: return null
            if (!ids.add(id)) return null
            if (field == "conversations" && id in replaced) previous[id] = row
            if (id !in gone && id !in replaced) result.add(row)
        }
        if (!ids.containsAll(gone)) return null
        for ((after, row) in inserts) {
            val position = if (after == null) 0 else result.indexOfFirst { key(it.opt("id")) == after } + 1
            if (after != null && position == 0) return null
            val held = previous[key(row.opt("id"))]
            val entries = held?.optJSONArray("messageEntries")
            result.add(position, if (entries != null && row.has("messageRead") && !row.has("messageEntries")
                && row.nullableString("sessionId") == held.nullableString("sessionId")) {
                row.copyJson().put("messageEntries", entries)
            } else row)
        }
        return JSONArray(result).takeIf { result.size == delta.optInt("count", -1) }
    }
}
