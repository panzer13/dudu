package app.dudu.android.data

import org.json.JSONObject

data class BoardDisplayProperties(val project: Boolean = false, val priority: Boolean = false) {
    fun saved(): String = json("project" to project, "priority" to priority).toString()

    companion object {
        fun parse(text: String?): BoardDisplayProperties = runCatching {
            val saved = JSONObject(text ?: "{}")
            BoardDisplayProperties(project = saved.optBoolean("project"), priority = saved.optBoolean("priority"))
        }.getOrDefault(BoardDisplayProperties())
    }
}
