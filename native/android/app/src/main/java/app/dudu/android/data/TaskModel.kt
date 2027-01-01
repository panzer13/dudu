package app.dudu.android.data

import org.json.JSONObject

/**
 * The model of a task, the route it is on (one id can be on an account's route and on an API key's) and its thinking level: they go together, as the iPhone's `TaskDraft`. No model is the
 * provider's default, which has no level of its own.
 */
data class TaskModel(val model: String? = null, val provider: String? = null, val effort: String? = null) {
    /** The model among the computer's. A task that names no route is on the first one that has the model, as the plugin takes it. */
    fun among(choices: List<IssueModelChoice>) = choices.find { it.model == model && (provider == null || it.provider == provider) }

    /** What is sent with the task's other fields. Only a plugin that knows levels gave the route: an older one refuses a field it does not know. */
    fun fields(): JSONObject = json("model" to model).apply {
        if (model != null && provider != null) {
            put("modelProvider", provider)
            put("reasoningEffort", effort ?: JSONObject.NULL)
        }
    }

    companion object {
        fun of(selection: IssueModelSelection?) = TaskModel(selection?.model, selection?.provider, selection?.reasoningEffort)
        /** The model a task or a conversation has: its own `modelProvider` and level when the plugin sends them. */
        fun parse(value: JSONObject) = value.nullableString("model")?.takeIf(String::isNotBlank)?.let {
            TaskModel(it, value.nullableString("modelProvider"), value.nullableString("reasoningEffort"))
        } ?: TaskModel()

        /**
         * The models to choose from with their levels; null from an older plugin, which sends the ids alone. A conversation that is named (`existing`) keeps its own level, so there is none to
         * choose for it.
         */
        fun choices(provider: JSONObject?, mode: String): List<IssueModelChoice>? {
            if (provider?.optJSONArray("modelChoices") == null) return null
            val models = provider.rows("modelChoices").map(IssueModelChoice::parse)
            return if (mode == "existing") models.map { it.copy(efforts = emptyList(), defaultEffort = null) } else models
        }

        /** The model of a stored task and, behind it, its level, by the names the computer has for them; null is the provider's default. */
        fun text(task: JSONObject): String? = task.nullableString("model")?.let { model ->
            listOfNotNull(task.nullableString("modelName") ?: model, task.nullableString("effortName") ?: task.nullableString("reasoningEffort")).joinToString("  ")
        }
    }
}
