package app.dudu.android.data

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONObject

internal object NativeWorkflowConfig {
    // The indices are the built-in IDs and type codes in config.v1.
    private val types = listOf("backlog", "todo", "in_progress", "in_review", "done", "canceled")
    private val progress = listOf(null, null, 0.5f, 0.75f, null, null)
    val defaults = types.mapIndexed { index, type ->
        Status(type, name = null, type = type, isDefault = index == 1, iconProgress = progress[index])
    }

    fun decode(data: JSONObject): List<Status> {
        if (!data.has("s")) return defaults
        val ids = if (data.has("i")) data.getJSONArray("i") else null
        val statuses = data.getJSONArray("s").objects().map { row ->
            val code = row.intCode("i")
            val type = if (row.has("t")) row.intCode("t") else code
            val statusType = types.getOrNull(type) ?: throw ApiFailure("PROTOCOL_ERROR")
            val id = if (code < 0) ids?.opt(-(code + 1)) as? String else types.getOrNull(code)
            if (id.isNullOrEmpty()) throw ApiFailure("PROTOCOL_ERROR")
            val iconProgress = if (row.has("p")) (row.opt("p") as? Number)?.toFloat() else progress.getOrNull(code)
            Status(id, row.opt("n") as? String, statusType, (row.opt("f") as? Number)?.toInt() == 1,
                row.opt("c") as? String, iconProgress)
        }
        if (statuses.map(Status::id).toSet().size != statuses.size) throw ApiFailure("PROTOCOL_ERROR")
        return statuses
    }

    private fun JSONObject.intCode(key: String): Int {
        val number = (opt(key) as? Number)?.toDouble() ?: throw ApiFailure("PROTOCOL_ERROR")
        val code = number.toInt()
        if (code.toDouble() != number) throw ApiFailure("PROTOCOL_ERROR")
        return code
    }
}

/** Keep the last confirmed workflow for this computer, including across app restarts. */
internal class NativeConfigCache(private val vault: Vault) {
    private data class Record(val version: String, val statuses: List<Status>)
    private val versionPattern = Regex("[0-9a-f]{16}")
    private val maxBytes = 1024 * 1024

    suspend fun cached(computer: String): List<Status>? = load(computer)?.statuses
    suspend fun remove(computer: String) = vault.delete(name(computer))

    suspend fun read(computer: String, fetch: suspend (String?) -> JSONObject): List<Status> {
        val held = load(computer)
        currentCoroutineContext().ensureActive()
        val reply = fetch(held?.version)
        currentCoroutineContext().ensureActive()
        val version = reply.version()
        if (!reply.has("d")) {
            if (held == null || held.version != version) throw ApiFailure("PROTOCOL_ERROR")
            return held.statuses
        }
        val data = reply.getJSONObject("d")
        val statuses = NativeWorkflowConfig.decode(data)
        val encoded = json("v" to version, "d" to data).toString()
        if (encoded.toByteArray().size <= maxBytes) {
            try { vault.write(name(computer), encoded) }
            catch (error: Exception) {
                if (error is CancellationException) throw error
                DuduLog.failure("config.cache.save.fail", error)
            }
        }
        return statuses
    }

    private suspend fun load(computer: String): Record? {
        val stored = vault.read(name(computer)) ?: return null
        if (stored.length > maxBytes) return null
        return runCatching {
            val record = JSONObject(stored)
            Record(record.version(), NativeWorkflowConfig.decode(record.getJSONObject("d")))
        }.getOrNull()
    }

    private fun name(computer: String) = "config-v1-$computer"
    private fun JSONObject.version() = (opt("v") as? String)?.takeIf(versionPattern::matches) ?: throw ApiFailure("PROTOCOL_ERROR")
}
