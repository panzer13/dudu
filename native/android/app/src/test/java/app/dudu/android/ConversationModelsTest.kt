package app.dudu.android

import app.dudu.android.data.*
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test

class ConversationModelsTest {
    @Test fun sentPhotosMatchQueuePendingAndHistoryByRequestAndImageOrder() {
        val outgoing = Outgoing("send-1", "photos", listOf(
            json("dataBase64" to "first"), json("receiptId" to "file"), json("dataBase64" to "second")))
        val saved = outgoing.photos("chat").associate { (photo, data) -> photo.key("computer") to data }
        fun message(id: String) = json("id" to id, "requestId" to "send-1", "type" to "user",
            "attachments" to JSONArray(listOf(json("kind" to "image", "id" to "$id:1"),
                json("kind" to "file"), json("kind" to "image", "id" to "$id:3"))))
        val session = Session.parse(json("session" to json("id" to "chat"),
            "queuedMessages" to JSONArray(listOf(message("queue:m"))),
            "transcript" to json("pendingInputs" to JSONArray(listOf(message("pending:m"))),
                "entries" to JSONArray(listOf(message("m"))))), "watch")
        for (row in session.queue + session.pendingInputs + session.messages) {
            val images = row.attachments.filter { it.optString("kind") == "image" }
            assertEquals(listOf("first", "second"), images.indices.map {
                saved[row.sentPhoto(session.id, it)!!.key("computer")]
            })
        }
        val row = session.messages.single()
        assertNull(saved[row.sentPhoto("other", 0)!!.key("computer")])
        assertNull(saved[row.sentPhoto("chat", 0)!!.key("other")])
        assertNull(saved[row.copy(requestId = "send-2").sentPhoto("chat", 0)!!.key("computer")])
        assertNull(row.copy(requestId = null).sentPhoto("chat", 0))
    }

    @Test fun duduAndAnAssignedAgentUseTheirOwnProviderCatalogs() {
        val catalog = json("providers" to JSONArray(listOf(json("id" to "deepseek", "modelIds" to JSONArray(listOf("ds"))),
            json("id" to "codex", "modelIds" to JSONArray(listOf("gpt"))))),
            "models" to JSONArray(listOf(json("id" to "ds"), json("id" to "gpt"))))
        assertEquals(listOf("ds"), conversationModels(catalog, "codex", true).map { it.getString("id") })
        assertEquals(listOf("gpt"), conversationModels(catalog, "codex", false).map { it.getString("id") })
        assertTrue(conversationModels(json("models" to catalog.getJSONArray("models")), null, true).isEmpty())
    }
}
