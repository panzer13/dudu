package app.dudu.android

import app.dudu.android.data.*
import org.junit.Assert.*
import org.junit.Test

class TaskScopeTest {
    @Test fun onlyExplicitAndReusedConversationsBelongToTheCurrentSession() {
        assertTrue(taskBelongsToSession(json("target" to json("mode" to "existing", "sessionId" to "here")), "here"))
        assertTrue(taskBelongsToSession(json("target" to json("mode" to "reuse"), "sessionId" to "here"), "here"))
        assertFalse(taskBelongsToSession(json("target" to json("mode" to "existing", "sessionId" to "other")), "here"))
        assertFalse(taskBelongsToSession(json("target" to json("mode" to "new"), "sessionId" to "here"), "here"))
        assertFalse(taskBelongsToSession(json("target" to json("mode" to "reuse")), "here"))
    }

    @Test fun theTasksListLeavesOutWhatAConversationMadeForItself() {
        assertFalse(taskIsListed(json("origin" to "session")))
        assertTrue(taskIsListed(json("origin" to "app")))
        assertTrue(taskIsListed(json("origin" to "assistant")))
        assertTrue(taskIsListed(json("id" to "made before origins were recorded")))
        // That conversation's own list still has it.
        assertTrue(taskBelongsToSession(json("origin" to "session", "target" to json("mode" to "existing", "sessionId" to "here")), "here"))
    }

    // A model, its route and its level go together; an older plugin refuses a field it does not know, so they are sent only when it gave a route.
    @Test fun theLevelOfATaskGoesWithItsModelAndIsSentOnlyToAPluginThatKnowsIt() {
        assertFalse(TaskModel("opus").fields().has("reasoningEffort"))
        val sent = TaskModel("opus", "claude", "max").fields()
        assertEquals("claude", sent.getString("modelProvider"))
        assertEquals("max", sent.getString("reasoningEffort"))
        assertTrue(TaskModel("opus", "claude").fields().isNull("reasoningEffort"))
        assertEquals(setOf("model"), TaskModel().fields().keys().asSequence().toSet())

        assertNull(TaskModel.choices(json("models" to org.json.JSONArray(listOf("flash"))), "new"))
        fun choice(route: String) = json("id" to "$route:flash", "provider" to route, "model" to "flash", "name" to "Flash",
            "efforts" to org.json.JSONArray(listOf(json("id" to "max", "name" to "Max"))), "defaultEffort" to "max")
        val provider = json("modelChoices" to org.json.JSONArray(listOf(choice("account"), choice("key"))))
        val choices = TaskModel.choices(provider, "reuse")!!
        assertEquals("account", TaskModel("flash").among(choices)?.provider)
        assertEquals("key", TaskModel("flash", "key").among(choices)?.provider)
        // A conversation that is named keeps its own level.
        assertTrue(TaskModel.choices(provider, "existing")!!.all { it.efforts.isEmpty() && it.selection.reasoningEffort == null })
    }
}
