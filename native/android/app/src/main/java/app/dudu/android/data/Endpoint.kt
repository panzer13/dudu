package app.dudu.android.data

import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.util.Locale

data class ConnectionAddress(val origin: String, val kind: String) {
    /** The address as it is said to the person: without its scheme, and for a Relay route only its name. */
    val display: String get() = if (kind == RELAY) Relay.NAME else origin.substringAfter("://").trimEnd('/')

    /** A Relay route's address is not written out: not into a log, an error or anything else that prints it. */
    override fun toString() = if (kind == RELAY) "ConnectionAddress(relay)" else "ConnectionAddress(origin=$origin, kind=$kind)"

    companion object {
        const val LAN = "lan"
        const val PUBLIC = "public"
        const val RELAY = "relay"

        /** The order the routes are tried in, wherever they are: the local network, the public address, and only then Relay. */
        val KINDS = listOf(LAN, PUBLIC, RELAY)

        fun relay(hostId: String) = ConnectionAddress(Relay.origin(hostId), RELAY)

        /** A Relay origin is a Relay route whatever kind it was given: its address must never be taken for one a person typed. */
        fun parse(value: String, kind: String? = null): ConnectionAddress {
            val uri = URI(value.trim())
            require(uri.scheme in listOf("http", "https") && !uri.host.isNullOrBlank())
            require(uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null)
            require(uri.path in listOf("", "/") && uri.port in -1..65535 && uri.port != 0)
            require(kind == null || kind in KINDS)
            val origin = URI(uri.scheme, null, uri.host.lowercase(Locale.ROOT), uri.port, null, null, null).toString()
            val isRelay = Relay.hostId(origin) != null
            require(kind != RELAY || isRelay)
            return ConnectionAddress(origin, if (isRelay) RELAY else kind ?: if (localHost(uri.host)) LAN else PUBLIC)
        }

        /** The routes of one computer, checked; Relay, the last way, is kept after the others. */
        fun validate(values: List<ConnectionAddress>): List<ConnectionAddress> {
            require(values.size in 1..33)
            val result = values.map { parse(it.origin, it.kind) }
            require(result.groupBy { it.origin }.values.all { group -> group.map { it.kind }.distinct().size == 1 })
            val (others, relays) = result.distinctBy { it.origin }.partition { it.kind != RELAY }
            require(others.size <= 32 && relays.size <= 1)
            return others + relays
        }
    }
}

class Endpoint private constructor(
    val origin: String,
    val token: String,
    val computerId: String?,
    val deviceId: String?,
    val name: String,
    val addresses: List<ConnectionAddress>,
) {
    override fun toString() = "Endpoint(computerId=$computerId)"

    /** The route this endpoint is aimed at now: the address it was last selected on. */
    val route: ConnectionAddress get() = addresses.firstOrNull { it.origin == origin }
        ?: runCatching { ConnectionAddress.parse(origin) }.getOrNull() ?: ConnectionAddress(origin, ConnectionAddress.PUBLIC)

    /** The address in use as it is said to the person: without its scheme, and only the name Relay for a Relay route. */
    val displayAddress: String get() = route.display

    /** The computer's Relay route, when it has one. */
    val relayRoute: ConnectionAddress? get() = addresses.firstOrNull { it.kind == ConnectionAddress.RELAY }

    fun selecting(address: ConnectionAddress): Endpoint {
        require(address in addresses)
        return Endpoint(address.origin, token, computerId, deviceId, name, addresses)
    }

    /** Relay is not an address a person edits: whatever is saved for the others, its route stays. */
    fun withAddresses(values: List<ConnectionAddress>): Endpoint {
        require(computerId != null && deviceId != null)
        val edited = ConnectionAddress.validate(values).filter { it.kind != ConnectionAddress.RELAY }
        val routes = ConnectionAddress.validate(edited + addresses.filter { it.kind == ConnectionAddress.RELAY })
        return Endpoint(routes.find { it.origin == origin }?.origin ?: routes.first().origin,
            token, computerId, deviceId, name, routes)
    }

    /**
     * Identity and addresses as the computer answered them. Its own list of addresses leaves Relay out (an app that does not know the kind could not read it), so the Relay route this endpoint
     * has stays through it. The computer's own word is the newest: the hostId it names now (`ready.relay.hostId`) is the Relay route, whether there was none or an older one (a computer that lost
     * its key has a new hostId); without one, or with one that is no hostId, the route stays as it was. The computer was reached and identified over a route that was checked before this.
     */
    fun identified(computer: String, device: String?, routes: List<ConnectionAddress>?, relayHostId: String? = null, relayEnabled: Boolean? = null): Endpoint {
        require(identity.matches(computer) && (device == null || identity.matches(device)))
        val relay = if (relayEnabled == false) emptyList()
        else relayHostId?.takeIf(Relay::isHostId)?.let { listOf(ConnectionAddress.relay(it)) }
            ?: addresses.filter { it.kind == ConnectionAddress.RELAY }
        val known = ConnectionAddress.validate((routes ?: addresses).filter { it.kind != ConnectionAddress.RELAY } + relay)
        return Endpoint(origin, token, computer, device ?: deviceId, name, known)
    }

    fun storedLink(): String {
        val fields = mutableListOf("pair" to token, "name" to name)
        computerId?.let { fields += "computer" to it }
        deviceId?.let {
            fields += "device" to it
            // The current origin can stay connected after it has been removed from the saved routes.
            if (addresses.none { route -> route.origin == origin }) fields += "routes" to "1"
            // A Relay route is written as the computer's hostId, from which the app builds its address again; the address itself is never stored.
            addresses.forEach { address ->
                if (address.kind == ConnectionAddress.RELAY) Relay.hostId(address.origin)?.let { id -> fields += "relay" to id }
                else fields += address.kind to address.origin
            }
        }
        return "$origin/?" + fields.joinToString("&") { (key, value) ->
            "$key=${URLEncoder.encode(value, "UTF-8")}"
        }
    }

    companion object {
        private val identity = Regex("[A-Za-z0-9_-]{1,100}")

        fun parse(value: String): Endpoint {
            require(value.length <= 131072)
            var uri = URI(relaySafe(value.trim()))
            if (uri.scheme in listOf("dudu", "harness-mobile")) {
                require(uri.host == "connect")
                val targets = query(uri)["url"]
                require(targets?.size == 1)
                uri = URI(relaySafe(targets.single()))
            }
            require(!uri.host.isNullOrEmpty() && uri.rawUserInfo == null && uri.rawFragment == null)
            require(uri.path in listOf("", "/", "/api/remote.mux"))
            val query = query(uri)
            val tokens = query["pair"]
            require(tokens?.size == 1 && tokens.single().matches(Regex("[A-Za-z0-9_-]{43}")))
            fun optionalIdentity(key: String): String? {
                val values = query[key] ?: return null
                require(values.size == 1 && values.single().matches(identity))
                return values.single()
            }
            val computer = optionalIdentity("computer")
            val device = optionalIdentity("device")
            require(device == null || computer != null)
            require(uri.port in -1..65535 && uri.port != 0)
            val scheme = when (uri.scheme?.lowercase(Locale.ROOT)) {
                "https", "wss" -> "https"
                "http" -> "http"
                "ws" -> {
                    require(localHost(uri.host))
                    "http"
                }
                else -> error("Invalid scheme")
            }
            val port = if (localHost(uri.host) && uri.port in listOf(3097, 3107)) 3170 else uri.port
            val origin = URI(scheme, null, uri.host.lowercase(Locale.ROOT), port, null, null, null).toString()
            val alternatives = listOf(ConnectionAddress.LAN, ConnectionAddress.PUBLIC).flatMap { kind ->
                query[kind].orEmpty().map { ConnectionAddress.parse(it, kind) }
            }
            require(alternatives.isEmpty() || device != null)
            // Relay is one more route, after the others: a `relay=` item that is repeated or not a hostId is ignored, it never fails the link.
            val relay = relayHostId(uri)?.let(ConnectionAddress::relay)
            val synced = device != null && query["routes"] == listOf("1")
            val routes = alternatives + listOfNotNull(relay)
            val addresses = ConnectionAddress.validate(
                if (synced || routes.any { it.origin == origin }) routes else listOf(ConnectionAddress.parse(origin)) + routes
            )
            return Endpoint(origin, tokens.single(), computer, device,
                query["name"]?.firstOrNull()?.trim()?.take(80)?.ifEmpty { null } ?: if (Relay.hostId(origin) != null) Relay.NAME else uri.host, addresses)
        }

        /**
         * `java.net.URI` refuses a link that has an illegal character or a broken escape anywhere in it, and the `relay=` item must never be what fails a link. One whose value is not plain letters and
         * digits (a hostId is nothing else) is made `relay=x`, which is ignored later like any other value that is not a hostId, and still counts as an item if the link repeats it.
         */
        private fun relaySafe(link: String): String {
            val start = link.indexOf('?')
            if (start < 0) return link
            val end = link.indexOf('#', start).let { if (it < 0) link.length else it }
            val items = link.substring(start + 1, end).split("&").map { item ->
                if (item.startsWith("relay=") && !item.drop(6).all { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' }) "relay=x" else item
            }
            return link.substring(0, start + 1) + items.joinToString("&") + link.substring(end)
        }

        /** The query items by name; an item that cannot be decoded fails the link, except `relay=`, which is only ever ignored. */
        private fun query(uri: URI): Map<String, List<String>> =
            uri.rawQuery?.split("&")?.mapNotNull { item ->
                try { decode(item.substringBefore("=")) to decode(item.substringAfter("=", "")) }
                catch (error: IllegalArgumentException) { if (item.substringBefore("=") == "relay") null else throw error }
            }?.groupBy({ it.first }, { it.second }) ?: emptyMap()

        /** The computer's hostId from `relay=<hostId>`: one item and a well-formed id (only a-z and 2-7, so nothing in it is encoded), else null. */
        private fun relayHostId(uri: URI): String? =
            uri.rawQuery?.split("&")?.filter { it.substringBefore("=") == "relay" }?.singleOrNull()
                ?.substringAfter("=", "")?.takeIf(Relay::isHostId)

        private fun decode(value: String) = URLDecoder.decode(value, "UTF-8")

        internal fun localHost(value: String): Boolean {
            val host = value.lowercase(Locale.ROOT).trim('[', ']').trimEnd('.')
            if (host == "localhost" || host.endsWith(".localhost") || host.endsWith(".local")
                || host == "::1" || host.startsWith("fe80:") || host.startsWith("fc") && host.contains(":")
                || host.startsWith("fd") && host.contains(":")) return true
            val parts = host.split(".").map { it.toIntOrNull() }
            if (parts.size != 4 || parts.any { it == null || it !in 0..255 }) return false
            val a = parts[0]!!
            val b = parts[1]!!
            return a == 10 || a == 127 || a == 192 && b == 168 || a == 172 && b in 16..31 ||
                a == 169 && b == 254 || a == 100 && b in 64..127
        }
    }
}

private fun localHost(value: String) = Endpoint.localHost(value)
