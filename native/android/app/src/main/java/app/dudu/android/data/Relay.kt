package app.dudu.android.data

import org.json.JSONObject

/**
 * Relay, the way to a computer that none of its own addresses reaches (docs/relay.md). The app builds the computer's address itself from its `hostId`, so that nothing the person sees, copies or
 * reads in a log ever holds it: the route is called by its name, and `ConnectionAddress` keeps the address out of its `toString`. The root domain is written here and nowhere else.
 */
object Relay {
    /** What the person sees for this route: a proper name, the same in every language. */
    const val NAME = "Relay"
    const val DOMAIN = "dudu-relay.nature-lang.cn"
    private val hostIdPattern = Regex("[a-z2-7]{16}")
    private val originPattern = Regex("https://([a-z2-7]{16})\\.${Regex.escape(DOMAIN)}")

    fun isHostId(value: String?): Boolean = value != null && hostIdPattern.matches(value)

    /** The computer's own origin under the Relay domain. */
    fun origin(hostId: String): String {
        require(isHostId(hostId))
        return "https://$hostId.$DOMAIN"
    }

    /** The `hostId` an origin built by [origin] holds, null for any other address. */
    fun hostId(origin: String): String? = originPattern.matchEntire(origin)?.groupValues?.get(1)
}

/**
 * The optional Relay fields in `ready`. `textOnly` is the legacy restriction flag; `relayImages`
 * permits native photos while those restrictions continue to apply to files, video and DSH pages.
 *
 * `relayHostId` is sent while Relay is on so an already paired phone can learn its route.
 */
data class ConnectionFacts(val textOnly: Boolean = false, val relayHostId: String? = null, val relayEnabled: Boolean? = null, val relayImages: Boolean = false) {
    companion object {
        fun parse(ready: JSONObject) = ConnectionFacts(
            textOnly = ready.opt("textOnly") == true,
            relayHostId = (ready.optJSONObject("relay")?.opt("hostId") as? String)?.takeIf(Relay::isHostId),
            relayEnabled = ready.opt("relayEnabled") as? Boolean,
            relayImages = ready.opt("textOnly") == true && ready.opt("relayImages") == true,
        )
    }
}

/** Apply the plugin's Relay restrictions before sending an RPC. */
object TextMode {
    fun refuses(method: String, params: JSONObject, images: Boolean): Boolean = when (method) {
        "session.file", "file.upload" -> true
        "session.attachment", "assistant.reply.image" -> !images || params.optString("kind") == "video"
        "session.send", "assistant.forward", "issue.create" -> {
            val attachments = params.optJSONArray("attachments")
            (method == "assistant.forward" && (params.optJSONArray("files")?.length() ?: 0) > 0) ||
                (0 until (attachments?.length() ?: 0)).any { !images || attachments?.optJSONObject(it)?.has("receiptId") == true }
        }
        else -> method.startsWith("web.")
    }
}
