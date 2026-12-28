package app.dudu.android.data

import org.json.JSONObject

data class IssueModelSelection(val provider: String, val model: String, val reasoningEffort: String? = null) {
    fun json() = json("provider" to provider, "model" to model).apply {
        reasoningEffort?.let { put("reasoningEffort", it) }
    }

    companion object {
        fun parse(value: JSONObject) = IssueModelSelection(value.getString("provider"), value.getString("model"),
            value.nullableString("reasoningEffort"))
    }
}

/** The catalog's short label beside a model's name: its text, the Chinese entry when there is one, and how loud it is (neutral, info, success, warning). */
data class IssueModelBadge(val text: String, val zh: String?, val tone: String) {
    fun label(chinese: Boolean) = if (chinese) zh ?: text else text

    companion object {
        /** The `badge` object a computer sends beside a model (absent, or without text, is none). */
        fun parse(value: JSONObject?) = value?.nullableString("text")?.takeIf { it.isNotBlank() }
            ?.let { IssueModelBadge(it, value.nullableString("zh"), value.nullableString("tone") ?: "neutral") }
    }
}

data class IssueModelChoice(val id: String, val provider: String, val model: String, val name: String,
    val efforts: List<Pair<String, String>>, val defaultEffort: String?,
    /** The catalog's group of the model (an account, an API key, a route); a computer that does not send it leaves the list in one piece. */
    val group: String? = null, val badge: IssueModelBadge? = null) {
    val selection get() = IssueModelSelection(provider, model, defaultEffort)
    fun matches(selection: IssueModelSelection?) = selection != null && provider == selection.provider && model == selection.model

    companion object {
        fun parse(item: JSONObject) = IssueModelChoice(item.getString("id"), item.getString("provider"), item.getString("model"), item.getString("name"),
            item.rows("efforts").map { it.getString("id") to it.getString("name") }, item.nullableString("defaultEffort"),
            item.nullableString("group"),
            IssueModelBadge.parse(item.optJSONObject("badge")))
    }
}

data class IssueModelOptions(val models: List<IssueModelChoice>, val selection: IssueModelSelection?) {
    companion object {
        fun parse(value: JSONObject) = IssueModelOptions(
            value.getJSONArray("models").objects().map(IssueModelChoice::parse),
            value.optJSONObject("selection")?.let(IssueModelSelection::parse),
        )
    }
}
