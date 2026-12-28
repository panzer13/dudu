package app.dudu.android

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import androidx.compose.ui.unit.IntRect
import app.dudu.android.data.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

sealed interface Panel {
    data object Computers : Panel
    data object Create : Panel
    data object Quota : Panel
    data class Actions(val row: Conversation, val anchor: IntRect = IntRect.Zero) : Panel
    data class EditIssue(val issue: Issue, val property: IssueProperty) : Panel
    data class Rename(val issue: Issue) : Panel
    data class Delete(val issue: Issue, val token: String) : Panel
}

enum class IssueProperty { Priority, Agent, Status, Due, Labels, Project }

data class Route(val name: String, val title: String = "", val target: String? = null,
    val params: JSONObject = json())

/**
 * A quick sheet of 嘟嘟's chat (`kind`: todo, info, task) as it was when 打开会话 / 打开事项 / 关联会话 left it, for the chat of `sessionId` on `computerId` (the iPhone's `AssistantQuickSheetState`):
 * its tab, where its list was scrolled to, the row that was open and the record or task that was open in it.
 */
data class QuickSheetReturn(val kind: String, val computerId: String, val sessionId: String, val tab: String? = null,
    val scrollIndex: Int = 0, val scrollOffset: Int = 0, val expanded: Long? = null, val detail: Route? = null)

data class IssueDraft(
    val title: String = "", val description: String = "", val project: Project? = null,
    val agent: String? = null, val status: String? = null, val priority: String = "none",
    val labels: Set<Long> = emptySet(), val dueAt: Long? = null, val parent: Long? = null,
    val record: Long? = null,
    val photos: List<JSONObject> = emptyList(),
    val preparingPhotos: Boolean = false,
    val selection: IssueModelSelection? = null,
) {
    val valid get() = !preparingPhotos && title.isNotBlank() && (agent == null || !project?.path.isNullOrBlank())
    fun params() = json("title" to title.trim(), "description" to description, "project" to project?.json(),
        "priority" to priority, "labels" to JSONArray(labels.toList())).apply {
        status?.let { put("status", it) }
        agent?.let { put("agent", it) }
        if (agent != null) selection?.let { put("selection", it.json()) }
        dueAt?.let { put("dueAt", it) }; parent?.let { put("parent", it) }
        record?.let { put("record", it) }
        if (photos.isNotEmpty()) put("attachments", JSONArray(photos))
    }
}

/** An attempt to connect that the person has to wait for. A saved computer that is only being tried again (`retrying`) is not one: the computer pages stay usable. */
val UiState.connectionInFlight: Boolean get() = connecting && !retrying

data class UiState(
    val initialized: Boolean = false, val computer: String = "", val connected: Boolean = false,
    val connecting: Boolean = false,
    /** A saved computer that could not be reached is tried again every two seconds while the app is in front (`connectSaved`); `connecting` stays true all that time. Nothing is in flight that the person must wait for: adding, switching or editing a computer replaces that attempt. */
    val retrying: Boolean = false,
    val scope: Scope = Scope.Active, val home: Home? = null,
    val refreshing: Boolean = false, val problem: String? = null, val panel: Panel? = null,
    val busy: Boolean = false, val options: Options? = null, val draft: IssueDraft = IssueDraft(),
    val session: Session? = null, val conversationTitle: String? = null, val opening: Boolean = false,
    val awaitingPreview: Boolean = false,
    val message: String = "", val sending: Boolean = false, val pending: Message? = null,
    val quota: JSONObject? = null, val quotaLoading: Boolean = false,
    val computers: List<SavedComputer> = emptyList(), val computerId: String = "",
    val route: Route? = null, val navigation: JSONObject = json(), val catalog: JSONObject = json(),
    val sidebarData: JSONObject = json(), val inboxPages: JSONObject = json(), val supportsListUpdates: Boolean = false,
    val archiveRevision: Int = 0,
    val attachments: List<JSONObject> = emptyList(), val outbox: List<Outgoing> = emptyList(),
    val issueId: Long? = null, val pageLoading: Boolean = false, val language: String = "",
    val readOnly: Boolean = false,
    val isAssistant: Boolean = false,
    /** 回复 asked for outside the conversation's own rows (a todo row of the quick sheet): the conversation page takes it once the sheet has closed (the iPhone's `GroupReplyRequest`). */
    val replyRequest: JSONObject? = null,
    /** The message at the top of the page (`DuduToastOverlay`), the iPhone's toast. */
    val toast: Toast? = null,
    val preferences: JSONObject = json(),
    val conversationKey: String = "",
    val boardFilters: BoardFilters = BoardFilters(),
    val configStatuses: List<Status>? = null,
    val boardDisplayProperties: BoardDisplayProperties = BoardDisplayProperties(),
    val computerUnavailable: Boolean = false,
    // Connection recovery must survive dismissing a panel or clearing its transient error.
    val connectionFailure: String? = null,
    val pairingRequired: Boolean = false,
    /** The pairing link that did not connect (the connection guide marks it on its card; the iPhone's `failedPairing`). In memory only: it carries the pairing token. */
    val pairingAttempt: PairingAttempt? = null,
    val boardLoadFailed: Boolean = false,
    val homeTab: HomeTab = HomeTab.Board,
    val inboxWaiting: Int = 0,
    val inboxUnread: Int = 0,
    /** The board rows a pin, a read mark or 完成 is being saved for (the iPhone's `BoardModel.changing`): each shows its own spinner, and nothing else on the board waits for it. */
    val changing: Set<String> = emptySet(),
    /** The plugin on the computer predates `navigation.get` (the iPhone's `NavigationAvailability.unsupported`): the drawer says why DSH's entries are missing. */
    val navigationUnsupported: Boolean = false,
    /** A restricted Relay connection. Pictures may be enabled separately by the Relay operator. */
    val textOnly: Boolean = false,
    val relayImages: Boolean = false,
    /** What the search page remembers for this computer: the words searched for and when each conversation was opened (`SearchMemory`). */
    val searchMemory: SearchMemory = SearchMemory(),
) {
    val allowsImages: Boolean get() = !textOnly || relayImages

    /** The connection guide stands in for the board (the iPhone's `needsConnectionGuide`): no computer yet, or one the app must not try again by itself (pairing, or a plugin to update). */
    val showsConnectionGuide: Boolean
        get() = conversationTitle == null &&
            (computerId.isEmpty() || !connected && (pairingRequired || !retriesConnection(connectionFailure)))
}

class DuduViewModel(application: Application) : AndroidViewModel(application) {
    private var inboxReadRevision = 0
    private val vault = Vault(application)
    private val configCache = NativeConfigCache(vault)
    private var configJob: Job? = null
    private val mutable = MutableStateFlow(UiState())
    val state = mutable.asStateFlow()
    private var api: DuduApi? = null
    private var computerId = ""
    private var generation = 0
    /** Filling in records' context (`inbox.complete`), followed until the computer says it is over (the iPhone's `CollectorModel.completing`). */
    val inboxCompletions = InboxCompletions(viewModelScope, { generation }, { method, params -> request(method, params) }) { problem ->
        if (problem.isEmpty()) toast(word("更改没能保存"), ToastKind.Error) else toast(problem, ToastKind.Error, literal = true)
    }
    /** The search page's words, range and choices, and its latest answer (`search.query`): kept here so that the page is as it was when a conversation opened from it is closed. */
    val search = SearchModel(viewModelScope, { generation }) { params -> request("search.query", params) }
    private val inboxChangesFlow = MutableStateFlow<Pair<Int, Long?>>(0 to null)
    /** Counts the records that left the inbox other than by its own lists' marks (an issue made of one, the record's id second): the lists read again and that record in full goes back to them. */
    val inboxChanges = inboxChangesFlow.asStateFlow()
    /** A quick sheet of 嘟嘟's chat that 打开会话 / 打开事项 / 关联会话 left (the iPhone's `returningQuickSheet`): it comes back as it was when 嘟嘟's chat is shown again. */
    private var quickSheetReturn: QuickSheetReturn? = null
    val collectorNotifications = CollectorNotifications(viewModelScope, { generation }) { body ->
        request("settings.act", body)
        // A bell turned on or off decides whether the background connection that shows the notifications runs.
        syncBackgroundNotifications()
        Unit
    }
    private var refreshRevision = 0
    private var eventCursor = 0L
    private var eventJob: Job? = null
    private var connectionJob: Job? = null
    private var refreshJob: Job? = null
    private var boardRefreshPending = false
    private var inboxAsked = 0L
    private var quotaJob: Job? = null
    private var quotaRevision = 0
    private var watchJob: Job? = null
    private var historyPageJob: Job? = null
    private var historyPageRequestId: String? = null
    private var watchId: String? = null
    private var conversationCursor: String? = null
    private var conversationPosition: BoardMessagePosition? = null
    private var openingSessionId: String? = null
    private var visible = false
    private val homes = mutableMapOf<Scope, Home>()
    private var savedHomeJson: String? = null
    private val draftWrites = Mutex()
    private var inputRequestId: String? = null
    private val issueDrafts = mutableMapOf<Pair<String, String>, IssueDraft>()
    private var issueDraftKey: Pair<String, String>? = null
    private val observedInputs = mutableSetOf<String>()
    private val sessions = mutableMapOf<String, Session>()
    private val cachedSessions = mutableMapOf<String, Session>()
    private val outboxes = mutableMapOf<String, List<Outgoing>>()
    private val outboxWrites = Mutex()
    /** The delivery of each outgoing message on its way, by its input id, and the order kept within one conversation (`submit`). */
    private val deliveries = mutableMapOf<String, Job>()
    private val deliveryOrder = mutableMapOf<String, Mutex>()
    private val pendingWrites = Mutex()
    private val sessionWrites = Mutex()
    // A snapshot rebuilds every message's JSONObject from scratch, so an attachment row backed by a new object still names the same
    // picture; without this, scrolling or an unrelated event during a long poll re-downloaded and re-decoded it each time (measured:
    // one photo fetched seven times in a minute). Keyed by the exact request this image would send, which already names it uniquely.
    // (Named `attachmentCache`, not `attachments`: `UiState.attachments` is the composer's own staged files and a same-named
    // property on this class would read as the same thing at a glance.)
    private val attachmentCache = LinkedHashMap<String, JSONObject>()
    /** What the computer last said of a conversation's sub-agents, jobs and tasks, kept while the App runs: the menu and the sheets show it at once and read again behind it. */
    private val activityAnswers = LinkedHashMap<String, JSONObject>()
    private val attachmentWrites = Mutex()
    private val routes = mutableListOf<Route>()
    private val conversationBack = ConversationTrail()
    private var subagentAddress: JSONObject? = null
    private var pendingLink: String? = null
    // The phone's default network, as last told (declared before `init`, which registers the callback).
    private var network: android.net.Network? = null
    private var networkKnown = false
    private var networkChange: Job? = null
    private val networkCallback = object : android.net.ConnectivityManager.NetworkCallback() {
        override fun onAvailable(next: android.net.Network) { viewModelScope.launch { networkChanged(next) } }
        override fun onLost(lost: android.net.Network) { viewModelScope.launch { if (lost == network) networkChanged(null) } }
    }

    init {
        runCatching {
            val info = application.packageManager.getPackageInfo(application.packageName, 0)
            AppDeclaration.version = info.versionName.orEmpty()
            // `longVersionCode` is API 28; the app supports 26.
            @Suppress("DEPRECATION")
            AppDeclaration.build = (if (android.os.Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()).toString()
        }
        // The diagnostics follow what the person sees: the 电脑未连接 notice, the connection and the problem code, each as it changes.
        // The line just before says what raised it (`board.load.fail`, `events.fail`, `http.request.fail` …).
        viewModelScope.launch {
            state.map { it.computerUnavailable }.distinctUntilChanged().collect {
                DuduLog.record(if (it) "notice.unavailable.on" else "notice.unavailable.off", if (it) "warn" else "info",
                    state = if (visible) "foreground" else "background")
            }
        }
        viewModelScope.launch {
            state.map { if (it.connected) "connected" else if (it.connecting) "connecting" else "disconnected" }
                .distinctUntilChanged().collect { DuduLog.record("connection.state", state = it) }
        }
        viewModelScope.launch {
            state.map { it.problem }.distinctUntilChanged().collect {
                if (it == null) DuduLog.record("problem.clear") else DuduLog.record("problem.set", "warn", code = it)
            }
        }
        viewModelScope.launch {
            state.map { it.initialized && it.showsConnectionGuide }.distinctUntilChanged().collect { shown ->
                DuduLog.record(if (shown) "connection.guide.show" else "connection.guide.hide",
                    code = if (shown) state.value.connectionFailure else null)
            }
        }
        viewModelScope.launch {
            val computers = vault.read("computers")?.let {
                runCatching { JSONArray(it).objects().map(SavedComputer::parse) }.getOrNull()
            }.orEmpty()
            // The in-app language choice is gone (owner, 2026-11-21): the app follows the system, as the iPhone does, and an old stored choice is ignored.
            val language = ""
            val preferences = vault.read("preferences")?.let { runCatching { JSONObject(it) }.getOrNull() } ?: json()
            // The board always opens on 进行中, as the iPhone's does (a scope chosen earlier is not remembered).
            mutable.update { it.copy(computers = computers, language = language, preferences = preferences, scope = Scope.Active) }
            val saved = vault.read("computer")
            if (saved != null) {
                try {
                    val data = JSONObject(saved)
                    computerId = data.getString("id")
                    val link = data.getString("link")
                    if (!computerId.matches(Regex("[A-Za-z0-9_-]{1,100}"))) error("Invalid identity")
                    // Cached content belongs to the saved identity, not to a successful handshake
                    // or a still-current pairing link. An upgrade must not hide that cache.
                    restoreHomes()
                    val filters = savedBoardFilters(computerId)
                    val display = savedBoardDisplay(computerId)
                    val searched = savedSearchMemory(computerId)
                    val cachedNavigation = readListCache(navigationCacheName(computerId))
                    val cachedStatuses = configCache.cached(computerId)
                    val sidebar = readListCache("sidebar-$computerId")
                    val inbox = readListCache("inbox-$computerId")
                    mutable.update { it.copy(computer = data.getString("name"),
                        home = cachedHome(it.scope), computerId = computerId, boardFilters = filters,
                        boardDisplayProperties = display, searchMemory = searched, navigation = cachedNavigation,
                        configStatuses = cachedStatuses,
                        sidebarData = sidebar, inboxPages = inbox) }
                    inbox.optJSONObject("todo")?.let { countInbox(it) }
                    val endpoint = try { Endpoint.parse(link) } catch (error: Exception) {
                        DuduLog.record("connection.restore.fail", "warn", code = "INVALID_LINK",
                            detail = DuduLog.describe(error), at = DuduLog.place(error))
                        throw ApiFailure("INVALID_LINK")
                    }
                    api = DuduApi(endpoint, computerId)
                    mutable.update { it.copy(initialized = true) }
                    DuduLog.record("app.restore", state = "paired", counts = mapOf("rowCount" to (cachedHome(Scope.All)?.rows?.size ?: 0).toLong()))
                    if (visible) connect(link)
                } catch (error: Exception) {
                    if (error is CancellationException) throw error
                    DuduLog.failure("app.restore.fail", error,
                        counts = mapOf("rowCount" to state.value.home?.rows.orEmpty().size.toLong()))
                    val failure = (error as? ApiFailure)?.code ?: "INVALID_LINK"
                    mutable.update { it.copy(initialized = true, problem = failure, connectionFailure = failure,
                        pairingRequired = true) }
                }
            } else {
                DuduLog.record("app.restore", state = "unpaired")
                mutable.update { it.copy(initialized = true) }
            }
            pendingLink?.let { pendingLink = null; showPairing(it) }
        }
        // A change of network reaches the computer again at once, as the iPhone's `networkPathChanged` does.
        runCatching { application.getSystemService(android.net.ConnectivityManager::class.java)?.registerDefaultNetworkCallback(networkCallback) }
            .onFailure { DuduLog.failure("network.monitor.fail", it) }
    }

    override fun onCleared() {
        runCatching { getApplication<Application>().getSystemService(android.net.ConnectivityManager::class.java)?.unregisterNetworkCallback(networkCallback) }
        super.onCleared()
    }

    /**
     * A `dudu://connect?url=…` link (the pairing QR code read by the phone's camera): the pairing form opens with the link filled in, as the iPhone's `handlePairingURL` does; nothing is paired
     * until the person taps 添加并连接.
     */
    fun openPairingLink(value: String) {
        val link = pairingLinkTarget(value) ?: return
        DuduLog.record("pairing.link.prefill")
        if (!state.value.initialized) pendingLink = link else showPairing(link)
    }

    /** The pairing form as a sheet (the guide's 粘贴配对链接, a pairing link from outside): `link` fills it in. */
    fun showPairing(link: String? = null) {
        navigate(Route("pair", params = json("sheet" to true, "link" to link)))
    }

    /** The computer on screen, reached again (the iPhone's `reconnect`): its 重新连接 rows, the guide's button, a change of network. What is open stays open. */
    fun reconnect(reason: String = "manual") {
        val saved = state.value.computers.find { it.id == computerId } ?: return
        DuduLog.record("computer.reconnect", state = reason)
        connect(saved.link, reportsFailure = reason != "network")
    }

    /** The phone's network changed (the first answer is only what it is now): 300 ms later the computer is reached again, unless an attempt the person waits for is already on its way. */
    private fun networkChanged(next: android.net.Network?) {
        if (networkKnown && next == network) return
        val first = !networkKnown
        networkKnown = true
        network = next
        if (first) return
        networkChange?.cancel()
        networkChange = viewModelScope.launch {
            delay(300)
            val shown = state.value
            if (!visible || api == null || computerId.isEmpty() || shown.connectionInFlight || shown.pairingRequired ||
                !retriesConnection(shown.connectionFailure)) return@launch
            DuduLog.record("network.path.changed", state = if (network == null) "lost" else "available")
            reconnect("network")
        }
    }

    /**
     * The conversation that was open when the computer was reached again: watched again under its own watch, as the events loop does after its reconnect, so that what it shows, its draft
     * and its queue stay. One that was still opening is opened again; one there is nothing to open again by is closed.
     */
    private fun resumeConversation(client: DuduApi, currentGeneration: Int) {
        val shown = state.value
        val active = shown.session
        if (active == null) {
            if (openingSessionId == null && shown.issueId == null && !shown.isAssistant) {
                mutable.update { it.copy(conversationTitle = null, opening = false) }
                return
            }
            val kept = routes.toList()
            openSession(openingSessionId, shown.conversationTitle.orEmpty(), shown.issueId, shown.isAssistant, subagentAddress,
                rememberReturn = false, position = conversationPosition)
            routes.clear(); routes.addAll(kept)
            mutable.update { it.copy(route = shown.route) }
            return
        }
        watchJob?.cancel()
        watchJob = viewModelScope.launch {
            try {
                rewatchConversation(client, active, currentGeneration)
                DuduLog.record("conversation.resume", requestId = active.watchId)
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                DuduLog.failure("conversation.resume.fail", error, requestId = active.watchId)
                if (currentGeneration == generation && state.value.session?.id == active.id)
                    mutable.update { it.copy(opening = false, problem = code(error)) }
            }
        }
    }

    fun foreground(active: Boolean) {
        val resumed = active && !visible
        if (visible != active) DuduLog.record(if (active) "app.foreground" else "app.background",
            state = if (state.value.connected) "connected" else if (state.value.connecting) "connecting" else "disconnected")
        visible = active
        // The background service waits while the app is in front: the computer keeps one connection for this phone and lets one request wait on it, and the app holds it then.
        app.dudu.android.background.DuduConnectionService.appVisible = active
        if (!active) {
            cancelOlder()
            eventJob?.cancel()
            configJob?.cancel()
            mutable.update { it.copy(computerUnavailable = false) }
            return
        }
        // The board the background service wrote while the app was away is shown now, before the computer is reached again.
        viewModelScope.launch { adoptWrittenBoard() }
        if (state.value.connected) {
            val retake = api
            if (app.dudu.android.background.DuduConnectionService.holding && retake != null) {
                // The service held this phone's connection while the app was away: taking it back is a request of its own, not an events poll that is refused and waits (which showed a refresh every 30 s).
                val current = generation
                viewModelScope.launch {
                    try {
                        retake.connect()
                        persistConnectedRoutes(retake, current)
                        if (current != generation) return@launch
                        eventCursor = 0
                        conversationCursor = null
                        mutable.update { it.copy(textOnly = retake.textOnly, relayImages = retake.relayImages, supportsListUpdates = retake.supportsListUpdates) }
                        refreshConfigStatuses()
                        if (state.value.conversationTitle != null) resumeConversation(retake, current)
                    }
                    catch (error: Exception) { if (error is CancellationException) throw error; DuduLog.failure("connection.retake.fail", error) }
                    if (visible) {
                        startEvents()
                        if (state.value.conversationTitle == null && retake.needsBoardRead()) refresh(quiet = true)
                    }
                }
                return
            }
            startEvents()
            if (resumed) refreshConfigStatuses()
            if (state.value.conversationTitle == null && retake?.needsBoardRead() == true) refresh(quiet = true)
        }
        // Back in front, the computer is tried again, a plugin that asked to be updated too (it may have been), as the iPhone's `resume` does; never a pairing that failed.
        else if (state.value.initialized && api != null && connectionJob?.isActive != true
            && !state.value.pairingRequired && !requiresNewPairing(state.value.connectionFailure)) {
            viewModelScope.launch {
                vault.read("computer")?.let { connect(JSONObject(it).getString("link")) }
            }
        }
    }

    fun pair(link: String) {
        if (!state.value.connectionInFlight) connect(link, pairing = true, reportsFailure = true)
    }

    private fun connect(link: String, pairing: Boolean = false, reportsFailure: Boolean = false,
        retainedAttempt: PairingAttempt? = null) {
        val endpoint = try { Endpoint.parse(link) } catch (_: Exception) {
            // Why the link cannot be used, in the iPhone's words: no pairing token, an unencrypted public address, or anything else.
            val failure = pairingLinkFailure(link)
            DuduLog.record("connection.fail", "warn", code = failure)
            // From the pairing form: said in the toast, and the page behind it stays as it was (the iPhone's `pair(link:)` stops at the parse, before it touches anything).
            if (pairing) failureToast(failure)
            else mutable.update { it.copy(problem = failure,
                connectionFailure = if (!it.connected && !it.connecting) failure else it.connectionFailure,
                pairingRequired = it.pairingRequired || !it.connected && !it.connecting) }
            if (!pairing && reportsFailure) failureToast(failure)
            return
        }
        val began = System.nanoTime()
        DuduLog.record("connection.begin", state = if (visible) "foreground" else "background", counts = mapOf(
            "lanAddressCount" to endpoint.addresses.count { it.kind == "lan" }.toLong(),
            "publicAddressCount" to endpoint.addresses.count { it.kind == "public" }.toLong()))
        connectionJob?.cancel()
        eventJob?.cancel()
        refreshJob?.cancel()
        watchJob?.cancel()
        configJob?.cancel()
        stopQuota()
        val previousApi = api
        previousApi?.retire()
        val next = ++generation
        val savedComputer = state.value.computers.firstOrNull { saved -> runCatching {
            val previous = Endpoint.parse(saved.link)
            previous.token == endpoint.token && (previous.origin == endpoint.origin || saved.id == endpoint.computerId)
        }.getOrDefault(false) }
        val known = savedComputer?.id ?: computerId.takeIf {
            it.isNotEmpty() && previousApi?.endpoint?.origin == endpoint.origin && previousApi.endpoint.token == endpoint.token
        }
        // A scan or a form submission is a pairing even when we have seen that code before.
        val previousLink = if (pairing) state.value.computers.firstOrNull { it.id == computerId }?.link else null
        val candidate = DuduApi(endpoint, endpoint.computerId ?: known)
        candidate.language = state.value.language
        // The computer already on screen, connected again (重新连接, the app back in front, a change of network): what is open stays open, as the iPhone's `reconnect` keeps it.
        val resuming = !pairing && known != null && known == computerId && state.value.computerId == known
        mutable.update { if (resuming) it.copy(connecting = true, retrying = false, connected = false, busy = false, sending = false,
            refreshing = false, problem = null, computerUnavailable = false, boardLoadFailed = false, changing = emptySet())
        else it.copy(connecting = true, retrying = false, connected = false, busy = false, sending = false, refreshing = false,
            session = null, conversationTitle = null, opening = false, problem = null, computerUnavailable = false,
            boardLoadFailed = false, homeTab = HomeTab.Board, inboxWaiting = 0, inboxUnread = 0, changing = emptySet(),
            navigationUnsupported = false, textOnly = false, relayImages = false, supportsListUpdates = false) }
        connectionJob = viewModelScope.launch {
            try {
                previousApi?.let { runCatching { it.disconnect() } }
                val computer = connectSaved(candidate, next, !pairing && known != null, reportsFailure)
                if (next != generation) return@launch
                val id = computer.getString("id")
                val name = if (pairing) endpoint.name else savedComputer?.name ?: computer.getString("name")
                require(id.matches(Regex("[A-Za-z0-9_-]{1,100}")))
                if (computerId != id) {
                    homes.clear(); savedHomeJson = null; sessions.clear(); cachedSessions.clear(); outboxes.clear()
                    attachmentCache.clear()
                    catalogVersion = null
                }
                computerId = id
                if (!resuming) {
                    routes.clear()
                    search.reset()
                    conversationBack.clear(); subagentAddress = null
                    quickSheetReturn = null
                    watchId = null
                    conversationPosition = null
                    openingSessionId = null
                }
                conversationCursor = null
                api = candidate
                eventCursor = 0
                restoreHomes()
                if (next != generation) return@launch
                val savedLink = candidate.endpoint.storedLink()
                vault.write("computer", json("id" to id, "name" to name, "link" to savedLink).toString())
                if (next != generation) return@launch
                val allComputers = state.value.computers.updating(SavedComputer(id, name, savedLink))
                vault.write("computers", JSONArray(allComputers.map { it.json() }).toString())
                if (next != generation) return@launch
                val cachedNavigation = readListCache(navigationCacheName(id))
                val cachedStatuses = if (candidate.supportsNativeConfig) configCache.cached(id) else null
                val sidebar = readListCache("sidebar-$id")
                val inbox = readListCache("inbox-$id")
                val keptFilters = savedBoardFilters(id)
                val keptDisplay = savedBoardDisplay(id)
                val keptSearch = savedSearchMemory(id)
                if (next != generation) return@launch
                candidate.restoreLists(savedHomeJson?.let(::JSONObject), sidebar, inbox)
                inboxAsked = 0
                boardRefreshPending = false
                mutable.update {
                    // Reconnected to the same computer, the page, the sheet and the conversation on screen stay; anything else starts on the board.
                    val kept = if (resuming) it.copy(navigation = if (it.navigation.length() > 0) it.navigation else cachedNavigation)
                    else it.copy(panel = null, session = null, conversationTitle = null, message = "", pending = null, route = null,
                        attachments = emptyList(), outbox = emptyList(), navigation = cachedNavigation, catalog = json())
                    kept.copy(initialized = true, computer = name,
                    textOnly = candidate.textOnly, relayImages = candidate.relayImages,
                    connected = true, connecting = false, retrying = false, home = cachedHome(it.scope),
                    sidebarData = sidebar, inboxPages = inbox, supportsListUpdates = candidate.supportsListUpdates,
                    // Another computer has another board: it opens on 进行中, as the iPhone's `BoardModel.reset` does.
                    scope = if (it.computerId == id) it.scope else Scope.Active,
                    // …with the filter last chosen on it (nothing when none was kept).
                    boardFilters = if (it.computerId == id) it.boardFilters else keptFilters,
                    configStatuses = cachedStatuses,
                    boardDisplayProperties = if (it.computerId == id) it.boardDisplayProperties else keptDisplay,
                    searchMemory = if (it.computerId == id) it.searchMemory else keptSearch,
                    computers = allComputers, computerId = id, computerUnavailable = false,
                    connectionFailure = null, pairingRequired = false, pairingAttempt = retainedAttempt,
                    quota = if (it.computerId == id) it.quota else null) }
                inbox.optJSONObject("todo")?.let { countInbox(it) }
                DuduLog.record("connection.ready", elapsedMs = (System.nanoTime() - began) / 1_000_000,
                    state = if (resuming) "resumed" else "fresh")
                resumePending(id)
                syncBackgroundNotifications(restart = !resuming)
                pendingNotification?.let { target -> if (target == id) { pendingNotification = null; selectHomeTab(HomeTab.Inbox) } }
                if (pairing) DuduLog.record("pairing.success", counts = mapOf("computerCount" to allComputers.size.toLong()))
                if (candidate.needsBoardRead() || !visible) refresh()
                loadInitialNavigation(includeCatalog = !candidate.supportsBoardSync || state.value.conversationTitle != null)
                if (visible) {
                    refreshConfigStatuses()
                    startEvents()
                }
                if (resuming && state.value.conversationTitle != null) resumeConversation(candidate, next)
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                DuduLog.failure("connection.fail", error, elapsedMs = (System.nanoTime() - began) / 1_000_000,
                    state = if (next == generation) "current" else "superseded")
                if (pairing) DuduLog.failure("pair.fail", error)
                if (next == generation) {
                    val failure = code(error)
                    val attempt = if (pairing) pairingAttemptOf(link, failure) else null
                    if (previousLink != null) {
                        // The pairing failed and the phone had a computer: it is connected again, and the page the person is on keeps the link that failed.
                        mutable.update { it.copy(connecting = false, retrying = false, pairingAttempt = attempt) }
                        connect(previousLink, retainedAttempt = attempt)
                    } else {
                        mutable.update { it.copy(connecting = false, retrying = false, problem = failure,
                            connectionFailure = failure,
                            pairingRequired = it.pairingRequired || requiresNewPairing(failure),
                            computerUnavailable = visible && isConnectionProblem(failure),
                            pairingAttempt = attempt ?: it.pairingAttempt) }
                    }
                    if (reportsFailure) failureToast(failure)
                }
            } finally {
                if (next == generation && !state.value.connected)
                    mutable.update { it.copy(connecting = false, retrying = false) }
            }
        }
    }

    /**
     * Reuse this connection job for saved-computer retries; never retry pairing or a mutation. It waits longer after each failure, 1, 2, 4, 8, 16 s and then every 30 s, as the iPhone's
     * `scheduleReconnect` does; a change of network or a 重新连接 starts a new attempt at once.
     */
    private suspend fun connectSaved(client: DuduApi, currentGeneration: Int, saved: Boolean, reportsFailure: Boolean): JSONObject {
        var attempt = 0
        while (true) {
            try { return client.connect() }
            catch (error: Exception) {
                if (error is CancellationException || !saved || !visible || currentGeneration != generation ||
                    !isConnectionProblem(code(error))) throw error
                attempt++
                DuduLog.failure("connection.retry", error, state = "foreground", counts = mapOf("attempt" to attempt.toLong()))
                mutable.update { it.copy(connectionFailure = code(error), problem = code(error), computerUnavailable = true, retrying = true) }
                if (attempt == 1 && reportsFailure) failureToast(code(error))
                delay(reconnectDelayMillis(attempt))
                if (!visible || currentGeneration != generation) throw CancellationException("Connection suspended")
            }
        }
    }

    suspend fun value(method: String, params: JSONObject = json(), timeoutSeconds: Long? = null): Any {
        val client = api ?: throw ApiFailure("CONNECTION_FAILED")
        val current = generation
        val result = try { client.requestValue(method, params, timeoutSeconds) }
        catch (error: Exception) {
            if (error is CancellationException) throw error
            if (current == generation && visible && isConnectionProblem(code(error)))
                mutable.update { it.copy(computerUnavailable = true) }
            throw error
        }
        if (current != generation) throw CancellationException("Computer switched")
        return result
    }

    suspend fun request(method: String, params: JSONObject = json(), timeoutSeconds: Long? = null) =
        value(method, params, timeoutSeconds) as? JSONObject ?: throw ApiFailure("PROTOCOL_ERROR")

    private var catalogVersion: String? = null

    private fun refreshConfigStatuses() {
        configJob?.cancel()
        val client = api ?: return
        if (!client.supportsNativeConfig) {
            mutable.update { it.copy(configStatuses = null) }
            return
        }
        val current = generation
        val computer = state.value.computerId
        configJob = viewModelScope.launch {
            val statuses = retryConnectionRead(isCurrent = { visible && current == generation && client.supportsNativeConfig }) {
                configCache.read(computer) { version ->
                    client.request("config.get", if (version == null) json() else json("v" to version))
                }
            }
            if (current == generation) mutable.update { it.copy(configStatuses = statuses) }
        }
    }

    /**
     * The model catalog, asked again each time a conversation opens. A computer that knows `catalog.version` answers "unchanged" while the catalog held is
     * the one it has (the version is a digest of the catalog itself, so a match means the same content); an older one sends it whole, as before (2026-12-11).
     */
    suspend fun catalog(): JSONObject {
        val held = state.value.catalog.takeIf { it.length() > 0 }
        val known = catalogVersion
        val result = request("catalog.get", JSONObject().apply { if (held != null && known != null) put("known", known) })
        if (result.optBoolean("unchanged") && held != null) return held
        catalogVersion = result.optString("version").ifEmpty { null }
        return result
    }

    private fun activityKey(method: String, params: JSONObject) =
        listOf(state.value.computerId.orEmpty(), method, params.optString("id")).joinToString("/")

    fun lastActivity(method: String, params: JSONObject): JSONObject? = activityAnswers[activityKey(method, params)]

    suspend fun readActivity(method: String, params: JSONObject): JSONObject {
        val key = activityKey(method, params)
        return read(method, params).also { answer ->
            activityAnswers.remove(key)
            activityAnswers[key] = answer
            if (activityAnswers.size > 40) activityAnswers.remove(activityAnswers.keys.first())
        }
    }

    /** Passive reads keep retrying for the same computer until their screen stops them, or `stillWanted` says the answer is no longer to be had (a connection that turned text-only). */
    suspend fun read(method: String, params: JSONObject = json(), stillWanted: () -> Boolean = { true },
        onRetry: () -> Unit = {}, shouldRetry: (Exception) -> Boolean = { true }): JSONObject {
        val computer = state.value.computerId
        return retryConnectionRead(isCurrent = { computer == state.value.computerId && stillWanted() },
            onRetry = onRetry, shouldRetry = shouldRetry) {
            try {
                request(method, params)
            } catch (error: CancellationException) {
                currentCoroutineContext().ensureActive()
                if (computer != state.value.computerId) throw error
                throw ApiFailure("DISCONNECTED")
            }
        }
    }

    /** Which connection a page was opened on: a page of DSH kept for later is no use once the computer has been reached again (`EmbeddedPagePool`). */
    val connectionRevision: Int get() = generation

    /** DSH's entries again (the iPhone's `refreshNavigation`), as the DSH 设置 list reads them when it opens: false when the computer did not answer, the last good list is kept. */
    suspend fun refreshNavigation(): Boolean {
        val current = generation
        return try {
            val result = request("navigation.get", navigationRequest(mutable.value.navigation))
            if (current != generation) return false
            if (navigationUnchanged(result)) return true
            if (result.toString() != state.value.navigation.toString() || state.value.navigationUnsupported) {
                mutable.update { it.copy(navigation = result, navigationUnsupported = false) }
                writeListCache(navigationCacheName(state.value.computerId), result)
            }
            true
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            if (current == generation && isUnsupportedMethod(code(error))) mutable.update { it.copy(navigationUnsupported = true) }
            DuduLog.failure("navigation.load.fail", error)
            false
        }
    }

    /** The models and permissions again, after DSH's own settings were open (the iPhone refreshes its catalog when a settings page was changed). */
    fun refreshCatalog() {
        if (!state.value.connected) return
        val current = generation
        viewModelScope.launch {
            runCatching { catalog() }.onSuccess { result ->
                if (current == generation) mutable.update { it.copy(catalog = result) }
            }.onFailure { if (it is CancellationException) throw it }
        }
    }

    /**
     * What this connection's plugin does about the settings pages, with the connection's generation: it answers `settings.data` (true: the computer sends values and the app lays the page out,
     * `SettingsPages`) or it is older and answered the unknown method (false: it still lays the page out, `settings.page`). A new connection asks again, the plugin may have been updated.
     */
    private var settingsData: Pair<Int, Boolean>? = null

    /** True while this connection's plugin lays the settings pages out itself: the page that comes back with an act is then the one to draw. */
    fun settingsPagesFromComputer() = settingsData?.takeIf { it.first == generation }?.second == false

    /**
     * One page of 嘟嘟's settings: the values from `settings.data`, laid out here (owner, 2026-11-21: "从 api 获取的是值，而不是布局"). A plugin that does not know the method gets the old
     * request, `settings.page`, for the rest of the connection; any other failure is the page's failure.
     */
    suspend fun settingsPage(section: String, target: String?, words: SettingsWords): JSONObject {
        val params = json("section" to section).apply { target?.let { put("target", it) } }
        val computer = state.value.computerId
        return retryConnectionRead(isCurrent = { computer == state.value.computerId }) {
            val current = generation
            if (settingsData?.takeIf { it.first == current }?.second != false) {
                try {
                    val values = request("settings.data", params).getJSONObject("data")
                    if (settingsData?.first != current) DuduLog.record("settings.layout", state = "app")
                    settingsData = current to true
                    return@retryConnectionRead withContext(Dispatchers.Default) {
                        try { SettingsPages.page(section, target, values, words) } catch (_: org.json.JSONException) { throw ApiFailure("PROTOCOL_ERROR") }
                    }
                } catch (error: ApiFailure) {
                    if (!isUnsupportedMethod(error.code)) throw error
                    DuduLog.record("settings.layout", state = "computer")
                    settingsData = current to false
                }
            }
            request("settings.page", params).getJSONObject("page")
        }
    }

    /**
     * Like `request`, but for a payload that never changes once the computer has answered once (an attachment's bytes): the exact
     * request this would send is already that attachment's identity, so it serves a repeat of the same request from memory instead
     * of asking again. Never used for a mutation.
     */
    suspend fun attachment(method: String, params: JSONObject): JSONObject {
        val key = "$method:$params"
        attachmentCache[key]?.let { return it }
        // Stop retrying an attachment read if the current route no longer permits it.
        fun refused() = api?.let { it.textOnly && TextMode.refuses(method, params, it.relayImages) } == true
        if (refused()) throw ApiFailure("FORBIDDEN")
        val result = read(method, params, stillWanted = { !refused() })
        rememberAttachment(key, result)
        return result
    }

    internal suspend fun sentPhoto(photo: SentPhoto): JSONObject? {
        val computer = computerId
        val key = photo.key(computer)
        attachmentCache[key]?.let { return it }
        val data = vault.read(key)
        if (computer != computerId) throw CancellationException("Computer switched")
        if (data == null) return null
        val payload = json("dataBase64" to data)
        rememberAttachment(key, payload)
        return payload
    }

    private suspend fun cacheSentPhotos(session: String, outgoing: Outgoing) {
        val computer = computerId
        val photos = outgoing.photos(session)
        if (photos.isEmpty()) return
        // The watch can replace the outbox row before the HTTP receipt arrives.
        for ((photo, data) in photos) rememberAttachment(photo.key(computer), json("dataBase64" to data))
        viewModelScope.launch {
            try { vault.savePhotos(computer, photos) }
            catch (error: CancellationException) { throw error }
            catch (error: Exception) { DuduLog.failure("conversation.image.cache.fail", error) }
        }
    }

    private suspend fun rememberAttachment(key: String, result: JSONObject) {
        // Pictures are small, but a delivered file read for its preview can be tens of MB: the cache holds at most 40 answers and 48 MB of data, and none over 8 MB.
        val bytes = result.optString("dataBase64", result.optString("data")).length.toLong()
        if (bytes > 8L * 1024 * 1024) return
        attachmentWrites.withLock {
            attachmentCache[key] = result
            var held = attachmentCache.values.sumOf { it.optString("dataBase64", it.optString("data")).length.toLong() }
            while (attachmentCache.size > 40 || held > 48L * 1024 * 1024) {
                val oldest = attachmentCache.keys.first()
                held -= attachmentCache.remove(oldest)?.let { it.optString("dataBase64", it.optString("data")).length.toLong() } ?: 0
            }
        }
    }

    suspend fun openPage(page: String, target: String?, sessionId: String?): OpenPage {
        val client = api ?: throw ApiFailure("CONNECTION_FAILED")
        val current = generation
        val opened = client.openPage(page, target, sessionId, computerId)
        if (current != generation) throw CancellationException("Computer switched")
        return opened
    }
    suspend fun closePage(page: OpenPage) { api?.closePage(page) }
    fun releasePage(page: OpenPage) {
        val client = api ?: return
        if (client.endpoint.origin != page.origin) return
        viewModelScope.launch(Dispatchers.IO) { runCatching { client.closePage(page) } }
    }

    fun navigate(route: Route?) {
        DuduLog.record(if (route == null) "route.close" else "route.open", state = route?.name)
        stopQuota()
        if (route == null) routes.clear()
        else state.value.route?.let { routes.add(it) }
        mutable.update { it.copy(route = route, panel = null, problem = null,
            draft = it.draft.copy(preparingPhotos = false)) }
    }
    fun backRoute() {
        mutable.update { it.copy(route = if (routes.isEmpty()) null else routes.removeAt(routes.lastIndex), problem = null) }
    }
    fun routesBehindCurrent(): List<Route> = routes.toList()

    /**
     * The page the conversation on screen was opened from (the search page, a list), null when it was opened from the board: where its back goes (`leaveConversation` puts that route back as the
     * current one). One opened from inside another conversation is first back in that one, `conversationReturnsToConversation`.
     */
    fun conversationReturnRoute(): Route? = conversationBack.origin
    fun conversationReturnsToConversation(): Boolean = conversationBack.returnsToConversation

    /** A quick sheet leaves for a conversation or an issue: kept until 嘟嘟's chat is shown again (the iPhone's `leaveQuickSheet`). */
    fun leaveQuickSheet(sheet: QuickSheetReturn) {
        quickSheetReturn = sheet
        DuduLog.record("quick.sheet.leave", state = sheet.kind)
    }

    /** The kind of the quick sheet that comes back now, if one was left from this chat of this computer; it is taken by `takeQuickSheetReturn` when the sheet opens. */
    fun returningQuickSheet(computerId: String, sessionId: String?, assistant: Boolean): String? {
        val sheet = quickSheetReturn ?: return null
        if (!assistant || sheet.computerId != computerId || sheet.sessionId != sessionId) return null
        return sheet.kind
    }

    fun takeQuickSheetReturn(kind: String, computerId: String, sessionId: String?): QuickSheetReturn? {
        val sheet = quickSheetReturn?.takeIf { it.kind == kind && it.computerId == computerId && it.sessionId == sessionId } ?: return null
        quickSheetReturn = null
        DuduLog.record("quick.sheet.restore", state = kind)
        return sheet
    }

    /** The conversation of an issue, when it has one (`issue.open`, as the iPhone's `BoardModel.session(ofIssue:)`); nil otherwise, and on a failure, which is logged. */
    suspend fun issueSession(id: Long): String? = try {
        request("issue.open", json("id" to id)).nullableString("sessionId")
    } catch (error: Exception) {
        if (error is CancellationException) throw error
        DuduLog.failure("issue.open.fail", error)
        null
    }

    /** An issue was made of a record (`IssueDraft.record`): the inbox's lists read again, and the record in full goes back to its list. */
    private fun inboxChanged(record: Long) {
        inboxChangesFlow.value = (inboxChangesFlow.value.first + 1) to record
        viewModelScope.launch { refreshInboxCount() }
    }

    fun selectHomeTab(tab: HomeTab) {
        quickSheetReturn = null
        if (state.value.conversationTitle != null) {
            conversationBack.clear()
            leaveConversation()
        }
        routes.clear()
        stopQuota()
        mutable.update { it.copy(homeTab = tab, route = null, panel = null, problem = null) }
        DuduLog.record("home.tab.select", state = tab.name.lowercase())
    }

    private fun receiveInboxCount(total: Int? = null, unread: Int) {
        mutable.update { it.copy(inboxWaiting = total?.coerceAtLeast(0) ?: it.inboxWaiting,
            inboxUnread = unread.coerceAtLeast(0)) }
    }

    private fun countInbox(result: JSONObject, todo: Boolean = true) {
        receiveInboxCount(result.optInt("total", result.rows("items").size).takeIf { todo }, result.optInt("unreadCount"))
    }

    suspend fun refreshInboxCount(ifDue: Boolean = false) {
        val interval = if (state.value.supportsListUpdates) 30_000_000_000L else 5_000_000_000L
        if (ifDue && inboxAsked != 0L && System.nanoTime() - inboxAsked < interval - 500_000_000L) return
        try {
            val client = api ?: return
            if (client.supportsBoardSync) {
                val asked = System.nanoTime()
                inboxAsked = asked
                val current = generation
                val revision = inboxReadRevision
                val summary = client.request("inbox.list", json("tab" to "todo", "summary" to true))
                if (current == generation && revision == inboxReadRevision && inboxAsked == asked) {
                    receiveInboxCount(summary.getInt("total"), summary.getInt("unreadCount"))
                }
            } else inboxList(json("tab" to "todo"))
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            DuduLog.failure("inbox.count.fail", error)
        }
    }

    suspend fun inboxList(params: JSONObject): JSONObject {
        val client = api ?: throw ApiFailure("CONNECTION_FAILED")
        val current = generation
        val revision = inboxReadRevision
        val tab = params.optString("tab", "todo")
        val firstPage = !params.has("cursor") && !params.has("connector")
        if (firstPage && tab == "todo") inboxAsked = System.nanoTime()
        val result = client.inboxPage(params)
        if (current != generation) throw CancellationException("Computer switched")
        if (revision == inboxReadRevision) {
            countInbox(result, tab == "todo" && !params.has("connector"))
            if (firstPage) keepInbox(tab, result)
        }
        return result
    }

    private suspend fun keepInbox(tab: String, result: JSONObject) {
        val before = state.value.inboxPages
        if (before.optJSONObject(tab)?.toString() == result.toString()) return
        val updated = before.copyJson().put(tab, result)
        mutable.update { it.copy(inboxPages = updated) }
        writeListCache("inbox-$computerId", updated)
    }

    private suspend fun applyInboxUpdates(client: DuduApi, updates: JSONObject, current: Int) {
        for (tab in listOf("todo", "done")) {
            if (!updates.has(tab) || current != generation) continue
            try {
                val revision = inboxReadRevision
                val page = updates.optJSONObject(tab)?.let { client.applyInbox(tab, it) }
                if (current != generation) return
                if (page == null) inboxList(json("tab" to tab))
                else if (revision == inboxReadRevision) {
                    if (tab == "todo") inboxAsked = System.nanoTime()
                    countInbox(page, tab == "todo")
                    keepInbox(tab, page)
                }
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                DuduLog.failure("inbox.update.fail", error)
            }
        }
    }

    suspend fun refreshSidebar(includeArchive: Boolean = false) {
        val client = api ?: throw ApiFailure("CONNECTION_FAILED")
        val current = generation
        val workspaces = client.array("workspace.list")
        val active = client.sessionList()
        if (current != generation) throw CancellationException("Computer switched")
        saveSidebar(active, workspaces)
        if (includeArchive && active.has("archived") && current == generation) {
            val archive = client.sessionList(archived = true)
            if (current == generation) saveSidebar(archive = archive)
        }
    }

    suspend fun findSessionSummary(id: String): JSONObject? {
        val data = state.value.sidebarData
        for (list in listOf("active", "archive")) {
            data.optJSONObject(list)?.rows("sessions")?.firstOrNull { it.optString("id") == id }?.let { return it }
        }
        return try {
            request("session.summary", json("id" to id)).takeIf { it.optString("id") == id }
        } catch (error: ApiFailure) {
            if (error.code !in listOf("UNSUPPORTED", "METHOD_NOT_ALLOWED")) throw error
            // The legacy list includes archived conversations.
            (value("session.list") as? JSONArray)?.objects()?.firstOrNull { it.optString("id") == id }
        }
    }

    private suspend fun saveSidebar(active: JSONObject? = null, workspaces: JSONArray? = null, archive: JSONObject? = null) {
        val current = state.value.sidebarData
        val updated = current.copyJson()
        if (active != null) updated.put("active", active)
        if (workspaces != null) updated.put("workspaces", workspaces)
        if (archive != null) updated.put("archive", archive)
        if (updated.toString() == current.toString()) return
        val previous = current.optJSONObject("active")
        val removedFromActive = if (active?.has("archived") == true && previous?.has("archived") == true) {
            val ids = active.rows("sessions").mapTo(mutableSetOf()) { it.optString("id") }
            previous.rows("sessions").any { it.optString("id") !in ids }
        } else false
        mutable.update { it.copy(sidebarData = updated, archiveRevision = it.archiveRevision + if (removedFromActive) 1 else 0) }
        writeListCache("sidebar-$computerId", updated)
    }

    private suspend fun applySessionListUpdate(client: DuduApi, updates: JSONObject, current: Int) {
        if (!updates.has("sessions")) return
        try {
            val active = updates.optJSONObject("sessions")?.let { client.applySessions(it) } ?: client.sessionList()
            if (current == generation) saveSidebar(active)
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            DuduLog.failure("sidebar.sessions.update.fail", error)
        }
    }

    private fun navigationCacheName(id: String) = "navigation-$id-${java.util.Locale.getDefault().language}"

    private suspend fun readListCache(name: String): JSONObject =
        vault.read(name)?.let { runCatching { JSONObject(it) }.getOrNull() } ?: json()

    private suspend fun writeListCache(name: String, data: JSONObject) {
        try {
            vault.write(name, data.toString())
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            DuduLog.failure("lists.cache.save.fail", error)
        }
    }

    suspend fun acknowledgeInboxRecord(record: JSONObject) {
        if (!record.optBoolean("unread") || !record.has("revision")) return
        val current = generation
        inboxReadRevision++
        val result = request("inbox.read", json("id" to record.getLong("id"), "revision" to record.getLong("revision")))
        if (current != generation) return
        inboxReadRevision++
        receiveInboxCount(unread = result.optInt("unreadCount"))
    }

    /**
     * The background connection that shows the notifications (`DuduConnectionService`, as OpenClaw's app; owner, 2026-11-22) runs while a collector's bell is on and the phone lets the app
     * notify, as the iPhone registers for Apple's push then; it stops when no bell is on. `restart`: another computer may have become the one in use.
     */
    fun syncBackgroundNotifications(restart: Boolean = false) {
        val client = api ?: return
        val context = getApplication<Application>()
        viewModelScope.launch {
            try {
                val enabled = client.request("notifications.state").optBoolean("enabled")
                if (enabled && androidx.core.app.NotificationManagerCompat.from(context).areNotificationsEnabled())
                    app.dudu.android.background.DuduConnectionService.start(context, restart)
                else if (!enabled) app.dudu.android.background.DuduConnectionService.stop(context)
                DuduLog.record("notifications.sync", state = if (enabled) "on" else "off")
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                DuduLog.failure("notifications.sync.fail", error)
            }
        }
    }

    /** A collector's notification was tapped: that computer's inbox, as the iPhone's `openCollectorNotification` (another computer is connected first). */
    private var pendingNotification: String? = null
    fun openNotification(computer: String) {
        DuduLog.record("notifications.open", state = if (computer == computerId) "same" else "other")
        if (computer == computerId && state.value.connected) { selectHomeTab(HomeTab.Inbox); return }
        // Opened from a notification with the app closed, or while it connects: the inbox opens once that computer is connected.
        pendingNotification = computer
        if (computer == computerId || !state.value.initialized || state.value.connecting) return
        state.value.computers.find { it.id == computer }?.let { connect(it.link) }
    }

    fun selectComputer(id: String) {
        DuduLog.record("computer.select", state = if (id == computerId) "same" else "other")
        state.value.computers.find { it.id == id }?.let { connect(it.link) }
    }

    private suspend fun persistConnectedRoutes(client: DuduApi, current: Int) {
        if (current != generation || client !== api) return
        val saved = state.value.computers.find { it.id == computerId } ?: return
        val link = client.endpoint.storedLink()
        if (saved.link == link && !saved.addressesEdited) return
        val updated = saved.copy(link = link, addressesEdited = false)
        val computers = state.value.computers.map { if (it.id == saved.id) updated else it }
        vault.write("computer", updated.json().toString())
        if (current != generation) return
        vault.write("computers", JSONArray(computers.map { it.json() }).toString())
        if (current == generation) mutable.update { it.copy(computers = computers) }
    }

    fun forgetComputer(id: String) {
        DuduLog.record("computer.forget", state = if (id == computerId) "current" else "other")
        viewModelScope.launch {
            val updated = state.value.computers.filterNot { it.id == id }
            vault.write("computers", JSONArray(updated.map { it.json() }).toString())
            mutable.update { it.copy(computers = updated) }
            // Its videos go with it, as on the iPhone (`VideoPreviewStorage.remove(for:)`), and so does its board's filter.
            try { app.dudu.android.media.VideoPreviewStorage.remove(getApplication(), id) }
            catch (e: java.io.IOException) { DuduLog.failure("video.cache.remove.fail", e) }
            vault.removePhotos(id)
            vault.delete(filtersName(id))
            vault.delete(displayName(id))
            vault.delete(searchName(id))
            vault.delete("sidebar-$id")
            vault.delete("inbox-$id")
            if (computerId == id) {
                val previous = api
                previous?.retire(); generation++; api = null; eventJob?.cancel(); watchJob?.cancel()
                configJob?.cancel()
                if (previous != null) viewModelScope.launch(Dispatchers.IO) { runCatching { previous.disconnect() } }
                homes.clear(); savedHomeJson = null; sessions.clear(); cachedSessions.clear(); outboxes.clear()
                attachmentCache.clear()
                vault.delete("computer")
                mutable.update { UiState(initialized = true, computers = updated, language = it.language,
                    panel = Panel.Computers) }
            }
            configCache.remove(id)
        }
    }

    private fun loadInitialNavigation(includeCatalog: Boolean) {
        val current = generation
        if (includeCatalog) refreshCatalog()
        viewModelScope.launch {
            if (current == generation) refreshNavigation()
        }
    }

    fun select(scope: Scope) {
        if (scope == state.value.scope) return
        mutable.update { it.copy(scope = scope, home = cachedHome(scope)) }
    }

    fun toggleBoardFilter(field: BoardFilterField, key: String?) {
        mutable.update { it.copy(boardFilters = it.boardFilters.toggle(field, key)) }
        keepBoardFilters()
    }

    /** 重置: the filter is cleared, and so is what was kept of it. */
    fun resetBoardFilters() {
        mutable.update { it.copy(boardFilters = BoardFilters()) }
        keepBoardFilters()
    }

    /** The board's filter is kept per computer, so that the app opens on the board as it was left (owner, 2026-11-23: 「退出 APP 再进去就没了，应该持久化一下」), as the iPhone's `BoardFilterStore`. */
    private fun keepBoardFilters() {
        val id = computerId.takeIf(String::isNotEmpty) ?: return
        val filters = state.value.boardFilters
        viewModelScope.launch {
            runCatching { if (filters.isEmpty) vault.delete(filtersName(id)) else vault.write(filtersName(id), filters.saved()) }
                .onFailure { DuduLog.failure("board.filters.save.fail", it as? Exception ?: Exception(it)) }
        }
    }

    private suspend fun savedBoardFilters(id: String) = vault.read(filtersName(id))?.let(BoardFilters::parse) ?: BoardFilters()
    private fun filtersName(id: String) = "board-filters-$id"

    fun setBoardDisplay(project: Boolean? = null, priority: Boolean? = null) {
        mutable.update {
            it.copy(boardDisplayProperties = it.boardDisplayProperties.copy(
                project = project ?: it.boardDisplayProperties.project,
                priority = priority ?: it.boardDisplayProperties.priority))
        }
        val id = computerId.takeIf(String::isNotEmpty) ?: return
        val properties = state.value.boardDisplayProperties
        // Enter the vault's per-key lock in selection order so quick taps cannot save an older choice last.
        viewModelScope.launch(start = CoroutineStart.UNDISPATCHED) {
            runCatching { vault.write(displayName(id), properties.saved()) }
                .onFailure { DuduLog.failure("board.display.save.fail", it as? Exception ?: Exception(it)) }
        }
    }

    private suspend fun savedBoardDisplay(id: String) = BoardDisplayProperties.parse(vault.read(displayName(id)))
    private fun displayName(id: String) = "board-display-$id"

    /** The search page, empty (the magnifier on the board). A page that is open and was left for a conversation, a record or a task comes back as it was; this starts a new one. */
    fun openSearch() {
        DuduLog.record("search.open")
        search.reset()
        navigate(Route("search"))
    }

    /** Back from the search page (取消, the back gesture): the next one starts empty. */
    fun leaveSearch() {
        DuduLog.record("search.close")
        search.reset()
        backRoute()
    }

    /** The words were searched for (the keyboard's search key, or a result was opened from them): they are first in the history from now on. */
    fun rememberSearch(words: String) = changeSearchMemory { it.searched(words) }

    fun clearSearchHistory() = changeSearchMemory { it.withoutHistory() }

    /** The conversation `row` was opened now, whichever way (a board row, a pin, a search result, the drawer): 常用 is ordered by it. */
    private fun noteOpened(id: String?, issue: Long?, assistant: Boolean) {
        val row = state.value.home?.rows.orEmpty().firstOrNull {
            if (assistant) it.id == "assistant" else if (issue != null) it.issue?.id == issue else id != null && it.sessionId == id
        } ?: return
        val at = System.currentTimeMillis()
        changeSearchMemory { it.open(row.id, at) }
    }

    private fun changeSearchMemory(change: (SearchMemory) -> SearchMemory) {
        val id = computerId.takeIf(String::isNotEmpty) ?: return
        val next = change(state.value.searchMemory)
        if (next == state.value.searchMemory) return
        mutable.update { it.copy(searchMemory = next) }
        viewModelScope.launch {
            runCatching { vault.write(searchName(id), next.saved()) }
                .onFailure { DuduLog.failure("search.memory.save.fail", it as? Exception ?: Exception(it)) }
        }
    }

    private suspend fun savedSearchMemory(id: String) = vault.read(searchName(id))?.let(SearchMemory::parse) ?: SearchMemory()
    private fun searchName(id: String) = "search-$id"

    fun preference(key: String, value: Any) {
        val updated = state.value.preferences.copyJson().put(key, value)
        mutable.update { it.copy(preferences = updated) }
        viewModelScope.launch { vault.write("preferences", updated.toString()) }
    }

    /** When the board last asked the computer for its list (nanoTime): the safety net below asks only when nothing has for a while. */
    private var boardAsked = 0L

    /**
     * Reads the board. `quiet` is a read nobody asked for with a finger (the computer said the board changed, the safety net, the app coming back): no spinner, no failure shown, and it never
     * cancels a read that is already on its way.
     */
    fun refresh(quiet: Boolean = false, update: JSONObject? = null) {
        val client = api ?: return
        if (!state.value.connected) { DuduLog.record("board.load.skip", state = "disconnected"); return }
        if (quiet && refreshJob?.isActive == true) {
            if (update != null) boardRefreshPending = true
            return
        }
        // While a pin, a read mark or 完成 is being saved the board is not read (it would show the row as it was): it is read once they are all done (the iPhone's `refreshPending`).
        if (state.value.changing.isNotEmpty()) return
        refreshJob?.cancel()
        val revision = ++refreshRevision
        val currentGeneration = generation
        val began = System.nanoTime()
        boardAsked = began
        if (!quiet) mutable.update { it.copy(refreshing = true, boardLoadFailed = false) }
        refreshJob = viewModelScope.launch {
            try {
                val (home, raw) = client.home(update)
                if (currentGeneration != generation || revision != refreshRevision) return@launch
                homes.clear()
                homes[Scope.All] = home
                DuduLog.record("board.load.complete", elapsedMs = (System.nanoTime() - began) / 1_000_000,
                    counts = mapOf("rowCount" to home.rows.size.toLong(), "payloadBytes" to raw.length.toLong()))
                mutable.update { it.copy(home = home, refreshing = false, problem = null, computerUnavailable = false,
                    boardLoadFailed = false) }
                if (savedHomeJson != raw) {
                    // A canceled write may already have replaced the on-disk snapshot.
                    savedHomeJson = null
                    vault.write(cacheName(Scope.All), raw)
                    if (currentGeneration == generation && revision == refreshRevision) savedHomeJson = raw
                }
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                // What was thrown and where: a list the app could not read is told apart from a computer it could not reach.
                DuduLog.failure("board.load.fail", error, elapsedMs = (System.nanoTime() - began) / 1_000_000,
                    state = if (currentGeneration == generation && revision == refreshRevision) "current" else "superseded")
                if (currentGeneration == generation && revision == refreshRevision) {
                    if (quiet) mutable.update { it.copy(refreshing = false) }
                    // A pull that fails while the board has rows says nothing, as on the iPhone: the rows stay (the 电脑未连接 notice still tells a lost connection).
                    else if (state.value.home != null) mutable.update { it.copy(refreshing = false,
                        computerUnavailable = it.computerUnavailable || visible && isConnectionProblem(code(error))) }
                    else mutable.update { it.copy(refreshing = false, boardLoadFailed = true, problem = code(error),
                        computerUnavailable = it.computerUnavailable || visible && isConnectionProblem(code(error))) }
                }
            } finally {
                if (currentGeneration == generation && revision == refreshRevision) {
                    refreshJob = null
                    if (boardRefreshPending) {
                        boardRefreshPending = false
                        refresh(quiet = true)
                    }
                }
            }
        }
    }

    fun show(panel: Panel) {
        DuduLog.record("panel.show", state = panel.javaClass.simpleName)
        if (panel != Panel.Quota) stopQuota()
        mutable.update { it.copy(panel = panel, problem = null) }
        // The new-issue form reads its choices itself, without holding the page (`Panels`): the iPhone's buttons are buttons while they load.
        if (panel == Panel.Quota) loadQuota()
    }

    fun dismissPanel() {
        if (!state.value.busy && !state.value.connectionInFlight) {
            stopQuota()
            mutable.update { it.copy(panel = null, problem = null, draft = it.draft.copy(preparingPhotos = false)) }
        }
    }

    private fun stopQuota() {
        quotaRevision++
        quotaJob?.cancel()
        mutable.update { if (it.quotaLoading) it.copy(quotaLoading = false) else it }
    }

    /** Like the iPhone: ask once, then only read the pending result while the sheet remains open. */
    private fun loadQuota() {
        val client = api ?: return
        stopQuota()
        val revision = quotaRevision
        val currentGeneration = generation
        mutable.update { it.copy(quotaLoading = true) }
        quotaJob = viewModelScope.launch {
            try {
                for (attempt in 0..10) {
                    val result = client.request("quota.get", json("ask" to (attempt == 0)))
                    if (currentGeneration != generation || revision != quotaRevision || state.value.panel != Panel.Quota) return@launch
                    mutable.update { it.copy(quota = result) }
                    if (!result.optBoolean("refreshing")) break
                    if (attempt < 10) delay(3000)
                }
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                DuduLog.failure("quota.load.fail", error)
                if (currentGeneration == generation && revision == quotaRevision)
                    mutable.update { it.copy(problem = code(error),
                        computerUnavailable = it.computerUnavailable || visible && isConnectionProblem(code(error))) }
            } finally {
                if (currentGeneration == generation && revision == quotaRevision) mutable.update { it.copy(quotaLoading = false) }
            }
        }
    }

    fun editDraft(draft: IssueDraft) {
        mutable.update {
            val targetChanged = it.draft.agent != draft.agent || it.draft.project?.path != draft.project?.path
            it.copy(draft = if (targetChanged) draft.copy(selection = null) else draft, problem = null)
        }
        issueDraftKey?.let { issueDrafts[it] = state.value.draft.copy(preparingPhotos = false) }
    }

    fun beginIssueDraft(seed: IssueDraft = IssueDraft()) {
        val context = when {
            seed.record != null -> "record/${seed.record}"
            seed.parent != null -> "parent/${seed.parent}"
            else -> "new"
        }
        val key = state.value.computerId to context
        issueDraftKey = key
        val draft = (issueDrafts[key] ?: seed).copy(preparingPhotos = false)
        mutable.update { it.copy(draft = draft, problem = null) }
        show(Panel.Create)
    }

    fun discardIssueDraft() {
        val current = state.value
        if (current.busy || current.panel != Panel.Create) return
        val cleared = IssueDraft(record = current.draft.record)
        issueDraftKey?.let { issueDrafts[it] = cleared }
        issueDraftKey = null
        mutable.update { it.copy(panel = null, problem = null, draft = cleared) }
    }

    private fun loadOptions() = operation { client ->
        val result = client.options()
        mutable.update { current ->
            current.copy(options = result, draft = current.draft.copy(
                status = current.draft.status ?: result.initialStatus?.id))
        }
    }
    fun reloadOptions() { loadOptions() }
    fun receiveIssueOptions(options: Options) { mutable.update {
        it.copy(options = options, problem = null, draft = it.draft.copy(
            status = it.draft.status ?: options.initialStatus?.id))
    } }
    suspend fun issueOptions(): Options {
        val client = api ?: throw ApiFailure("CONNECTION_FAILED")
        val current = generation
        val result = client.options()
        if (current != generation) throw CancellationException("Computer switched")
        return result
    }

    suspend fun upload(uri: android.net.Uri, name: String, bytes: Long?, sessionId: String): JSONObject {
        val client = api ?: throw ApiFailure("CONNECTION_FAILED")
        val current = generation
        val resolver = getApplication<Application>().contentResolver
        val result = client.upload(sessionId, name, bytes) { resolver.openInputStream(uri) ?: throw ApiFailure("NOT_FOUND") }
        if (current != generation) throw CancellationException("Computer switched")
        return result
    }
    private suspend fun <T> readVideo(params: JSONObject, operation: suspend (DuduApi) -> T): T {
        val client = api ?: throw ApiFailure("DISCONNECTED")
        val current = generation
        val id = params.optString("id")
        val selectedWatch = watchId
        val session = state.value.session
        if (id != session?.id) throw CancellationException("Conversation switched")
        if (session.cached || !state.value.connected) throw ApiFailure("DISCONNECTED")
        val result = operation(client)
        if (current != generation || watchId != selectedWatch || id != state.value.session?.id) {
            throw CancellationException("Conversation switched")
        }
        return result
    }

    suspend fun videoCover(params: JSONObject): JSONObject? {
        val key = "video-cover:$params"
        attachmentCache[key]?.let { return it }
        val result = readVideo(params) { it.videoCover(params) } ?: return null
        rememberAttachment(key, result)
        return result
    }

    suspend fun openVideo(params: JSONObject) = readVideo(params) { it.videoStream(params) }

    /** Pull the original only for an explicit download/share or an older computer's player. */
    suspend fun downloadVideo(params: JSONObject, file: java.io.File): String {
        try {
            return readVideo(params) { it.video(params) { java.io.FileOutputStream(file) } }
        } catch (e: Exception) {
            withContext(Dispatchers.IO + kotlinx.coroutines.NonCancellable) { file.delete() }
            throw e
        }
    }

    suspend fun video(params: JSONObject, uri: android.net.Uri): String {
        val client = api ?: throw ApiFailure("CONNECTION_FAILED")
        val current = generation
        val resolver = getApplication<Application>().contentResolver
        try {
            val type = client.video(params) { resolver.openOutputStream(uri) ?: throw ApiFailure("NOT_FOUND") }
            if (current != generation) throw CancellationException("Computer switched")
            return type
        } catch (e: Exception) {
            withContext(Dispatchers.IO) { runCatching { android.provider.DocumentsContract.deleteDocument(resolver, uri) } }
            throw e
        }
    }

    /** Closing a sheet keeps its values until that draft has been created. */
    fun newIssue() {
        beginIssueDraft()
    }

    /** `failed` is told when the computer did not make it: the form says 事项没能创建 and keeps what was typed, as the iPhone's does. */
    fun createIssue(failed: () -> Unit = {}) {
        val draft = state.value.draft
        val key = issueDraftKey
        if (!draft.valid || state.value.busy) return
        operation(onFailure = { failed() }) { client ->
            client.request("issue.create", draft.params())
            issueDrafts.remove(key)
            mutable.update { it.copy(panel = null, draft = IssueDraft()) }
            draft.record?.let(::inboxChanged)
            refresh()
        }
    }

    /** Pin or unpin a row: the shelf changes at once, the row shows its spinner until the computer answers, and a refusal puts it back and says 更改没能保存 (the iPhone's `setPinned`). */
    fun pin(row: Conversation) = changeHome(row, "board.pin", json("target" to row.id, "pinned" to !row.pinned)) {
        BoardChanges.pinned(it, row.id, !row.pinned)
    }

    /** Mark a row read or unread, at once, as `pin` does (the iPhone's `toggleUnread`). A row without a session has nothing to read. */
    fun read(row: Conversation) {
        val session = row.sessionId ?: return
        changeHome(row, "board.read", json("target" to row.id, "sessionId" to session, "unread" to !row.unread, "seq" to row.readSeq)) {
            BoardChanges.read(it, row.id, !row.unread)
        }
    }

    private fun changeHome(row: Conversation, method: String, params: JSONObject, apply: (Home) -> Home) {
        val client = api ?: return
        val current = state.value
        if (!current.connected || row.id in current.changing) return
        val currentGeneration = generation
        val before = current.home
        val beforeHomes = homes.toMap()
        beginChange(row.id)
        homes.replaceAll { _, home -> apply(home) }
        mutable.update { it.copy(home = it.home?.let(apply), panel = if (it.panel is Panel.Actions) null else it.panel) }
        viewModelScope.launch {
            try {
                client.request(method, params)
                DuduLog.record("board.change.complete", method = method)
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                DuduLog.failure("board.change.fail", error, method = method)
                if (currentGeneration == generation) {
                    // Only this row goes back: another one may have finished a change of its own meanwhile.
                    homes.replaceAll { scope, home -> beforeHomes[scope]?.let { BoardChanges.restore(home, it, row.id) } ?: home }
                    mutable.update { it.copy(home = it.home?.let { home -> before?.let { old -> BoardChanges.restore(home, old, row.id) } ?: home }) }
                    toast(word("更改没能保存"), ToastKind.Error)
                }
            } finally {
                if (currentGeneration == generation) finishChange(row.id)
            }
        }
    }

    /** A row's change begins: a read of the board already on its way would show the row as it was, so it is dropped and read again once every change is done. */
    private fun beginChange(id: String) {
        if (refreshJob?.isActive == true) { refreshJob?.cancel(); refreshRevision++ }
        mutable.update { it.copy(changing = it.changing + id, refreshing = false) }
        DuduLog.record("board.change.begin", counts = mapOf("rowCount" to state.value.changing.size.toLong()))
    }

    private fun finishChange(id: String) {
        mutable.update { it.copy(changing = it.changing - id) }
        if (state.value.changing.isEmpty()) {
            refresh(quiet = true)
            refreshSearch()
        }
    }

    /** A completed menu action refreshes its search results after the mutation has settled. */
    private fun refreshSearch() {
        if (state.value.route?.name == "search") search.retry()
    }

    /** Rename from the board's menu: the dialog has closed already; a refusal says 更改没能保存 (the iPhone's `BoardView.rename`). */
    fun rename(issue: Issue, title: String) {
        val client = api ?: return
        val name = title.trim()
        if (name.isEmpty() || !state.value.connected) return
        val currentGeneration = generation
        mutable.update { it.copy(panel = null) }
        viewModelScope.launch {
            try {
                val changed = Issue.parse(client.request("issue.update", json("id" to issue.id, "patch" to json("title" to name))).getJSONObject("issue"))
                if (currentGeneration == generation) {
                    receiveIssue(changed)
                    refreshSearch()
                }
                refresh(quiet = true)
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                DuduLog.failure("issue.rename.fail", error)
                if (currentGeneration == generation) toast(word("更改没能保存"), ToastKind.Error)
            }
        }
    }

    /** A changed issue in the board's rows at once (its title, its status: a finished one leaves 进行中), before the board is read again (the iPhone's `BoardModel.change`). */
    private fun receiveIssue(changed: Issue) {
        fun Home.with(changed: Issue) = copy(rows = rows.map {
            if (it.issue?.id == changed.id) it.copy(title = changed.title, issue = changed) else it
        })
        homes.replaceAll { _, home -> home.with(changed) }
        mutable.update { it.copy(home = it.home?.with(changed)) }
    }

    /** A property sheet's save. It stays open while it saves; a refusal leaves it open, saying 更改没能保存 at its foot (the iPhone's `IssueActionsSheet`). */
    fun updateIssue(issue: Issue, patch: JSONObject) = operation(onFailure = { mutable.update { it.copy(problem = "conflict") } }) { client ->
        client.request("issue.update", json("id" to issue.id, "patch" to patch))
        mutable.update { it.copy(panel = null) }
        refresh()
        refreshSearch()
    }

    /** 完成 from the swipe or the menu: the row shows its spinner while the computer moves the issue to its done status; a refusal says 更改没能保存 (the iPhone's `BoardModel.complete`). */
    fun complete(row: Conversation) {
        val client = api ?: return
        val issue = row.issue ?: return
        if (!state.value.connected || row.id in state.value.changing) return
        val currentGeneration = generation
        beginChange(row.id)
        mutable.update { it.copy(panel = if (it.panel is Panel.Actions) null else it.panel) }
        viewModelScope.launch {
            try {
                val done = client.options().statuses.firstOrNull { it.type == "done" } ?: throw ApiFailure("BAD_REQUEST")
                val changed = Issue.parse(client.request("issue.update", json("id" to issue.id, "patch" to json("status" to done.id))).getJSONObject("issue"))
                if (currentGeneration == generation) receiveIssue(changed)
                DuduLog.record("board.change.complete", method = "issue.update")
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                DuduLog.failure("board.change.fail", error, method = "issue.update")
                if (currentGeneration == generation) toast(word("更改没能保存"), ToastKind.Error)
            } finally {
                if (currentGeneration == generation) finishChange(row.id)
            }
        }
    }

    fun addSubIssue(issue: Issue) {
        beginIssueDraft(IssueDraft(parent = issue.id, project = issue.project))
    }

    /** With a selection the model and reasoning level go too: another agent takes the running session over, the same agent changes its model. */
    fun assign(issue: Issue, project: Project, agent: String, selection: IssueModelSelection? = null) {
        if (project.path.isNullOrBlank()) return
        operation(onFailure = { mutable.update { it.copy(problem = "conflict") } }) { client ->
            client.request("issue.assign", json("id" to issue.id, "project" to project.json(), "agent" to agent).apply {
                selection?.let { put("selection", it.json()) }
            })
            mutable.update { it.copy(panel = null) }
            refresh()
            refreshSearch()
        }
    }

    /** 删除 from the menu asks the computer first; a failure closes the menu and says 更改没能保存, the iPhone's toast. */
    fun previewDelete(issue: Issue) = operation(onFailure = {
        mutable.update { if (it.panel is Panel.Actions) it.copy(panel = null) else it }
        toast(word("更改没能保存"), ToastKind.Error)
    }) { client ->
        val result = client.request("issue.delete", json("id" to issue.id))
        require(result.getBoolean("preview") && result.getJSONObject("issue").getLong("id") == issue.id)
        mutable.update { it.copy(panel = Panel.Delete(issue, result.getString("token"))) }
    }

    fun confirmDelete() {
        val panel = state.value.panel as? Panel.Delete ?: return
        operation(onFailure = {
            mutable.update { if (it.panel is Panel.Delete) it.copy(panel = null) else it }
            toast(word("更改没能保存"), ToastKind.Error)
        }) { client ->
            val result = client.request("issue.delete", json("id" to panel.issue.id, "token" to panel.token))
            require(result.getBoolean("forgotten") && result.getLong("id") == panel.issue.id)
            mutable.update { it.copy(panel = null) }
            refresh()
            refreshSearch()
        }
    }

    fun open(row: Conversation) {
        if (row.needsAgent) return
        openSession(row.sessionId, row.title, row.issue?.id, row.id == "assistant", position = row.messagePosition)
    }

    fun openSession(id: String?, title: String, issue: Long? = null, assistant: Boolean = false,
        subagent: JSONObject? = null, rememberReturn: Boolean = true, position: BoardMessagePosition? = null) {
        val client = api
        if (client == null && (id == null || position?.entries.isNullOrEmpty())) return
        cancelOlder()
        watchJob?.cancel()
        if (client?.supportsBoardSync == true && state.value.catalog.length() == 0) refreshCatalog()
        if (rememberReturn && subagent == null) noteOpened(id, issue, assistant)
        val previous = state.value
        if (rememberReturn && (previous.conversationTitle != null || previous.route != null)) {
            conversationBack.push(ConversationReturn(previous.session?.id, previous.conversationTitle,
                previous.issueId, previous.isAssistant, subagentAddress, previous.route, routes.toList()))
        }
        routes.clear()
        subagentAddress = subagent
        val currentGeneration = generation
        val nextWatch = UUID.randomUUID().toString()
        watchId = nextWatch
        conversationCursor = null
        conversationPosition = position
        openingSessionId = id
        val began = System.nanoTime()
        DuduLog.record("conversation.open", requestId = nextWatch,
            state = if (assistant) "assistant" else if (subagent != null) "subagent" else if (id == null) "issue" else "session")
        val saved = id?.let(cachedSessions::get)?.copy(watchId = nextWatch)
        val cached = position?.takeIf { it.sessionId == id }?.seed(saved, nextWatch) ?: saved
        mutable.update { it.copy(opening = true, conversationTitle = title,
            session = cached, conversationKey = nextWatch, awaitingPreview = position?.isCoveredBy(cached) == false,
            issueId = issue, message = "", attachments = emptyList(), outbox = emptyList(),
            pending = null, sending = false, panel = null, route = null, problem = null,
            readOnly = subagent != null, isAssistant = assistant, pageLoading = false) }
        watchJob = viewModelScope.launch {
            try {
                val resolved = if (assistant && id == null) client?.request("assistant.open")?.getString("id")
                    ?: throw ApiFailure("NOT_FOUND")
                    else id ?: client?.request("issue.open", json("id" to issue))?.nullableString("sessionId")
                        ?: throw ApiFailure("NOT_FOUND")
                fun current() = currentGeneration == generation && watchId == nextWatch
                if (!current()) return@launch
                openingSessionId = resolved
                val inMemory = sessions[resolved]
                val savedSession = if (inMemory != null) withContext(Dispatchers.Default) {
                    Session.parse(cachedSession(inMemory.raw), nextWatch, cached = true)
                } else vault.read(storageKey("session", computerId, resolved))?.let { raw ->
                    withContext(Dispatchers.Default) { runCatching { Session.parse(JSONObject(raw), nextWatch, cached = true) }.getOrNull() }
                }
                val cache = position?.takeIf { it.sessionId == resolved }?.seed(savedSession, nextWatch) ?: savedSession
                val name = draftName(resolved)
                val saved = draftWrites.withLock { vault.read(name)?.let { raw -> withContext(Dispatchers.Default) { JSONObject(raw) } } }
                val outgoing = outboxes[resolved] ?: readOutbox(computerId, resolved)
                if (!current()) return@launch
                outboxes[resolved] = outgoing
                // A draft an older build saved as the copy of a message on its way is that message, which is in the outbox: the box stays empty.
                val sentCopy = saved?.nullableString("requestId")?.let { id -> outgoing.any { it.requestId == id } } == true
                inputRequestId = saved?.nullableString("requestId")?.takeUnless { sentCopy }
                mutable.update { it.copy(session = cache, opening = cache == null,
                    awaitingPreview = position?.takeIf { it.sessionId == resolved }?.isCoveredBy(cache) == false,
                    message = if (sentCopy) "" else saved?.optString("text").orEmpty(),
                    attachments = if (sentCopy) emptyList() else saved?.rows("attachments").orEmpty(),
                    outbox = outgoing, sending = false) }
                // What is still on its way here goes on (after the app ended, it starts again here).
                outgoing.filter { !it.accepted }.forEach { deliver(computerId, resolved, it) }
                if (client == null || !state.value.connected) return@launch
                readConversationWatch(client, resolved, nextWatch, currentGeneration)
                if (!current()) return@launch
                DuduLog.record("conversation.open.complete", requestId = nextWatch, elapsedMs = (System.nanoTime() - began) / 1_000_000,
                    state = if (cache == null) "fresh" else "cached",
                    counts = mapOf("messageCount" to (state.value.session?.messages?.size ?: 0).toLong(), "pendingCount" to outgoing.size.toLong()))
                mutable.update { it.copy(opening = false) }
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                DuduLog.failure("conversation.open.fail", error, requestId = nextWatch, elapsedMs = (System.nanoTime() - began) / 1_000_000,
                    state = if (currentGeneration == generation && watchId == nextWatch) "current" else "superseded")
                if (currentGeneration == generation && watchId == nextWatch)
                    mutable.update { it.copy(opening = false, problem = code(error),
                        computerUnavailable = it.computerUnavailable || visible && isConnectionProblem(code(error))) }
            }
        }
    }

    fun leaveConversation() {
        val oldWatch = watchId
        DuduLog.record("conversation.close", requestId = oldWatch)
        cancelOlder()
        watchId = null
        conversationCursor = null
        conversationPosition = null
        openingSessionId = null
        watchJob?.cancel()
        val returning = conversationBack.pop()
        if (returning?.title != null) {
            openSession(returning.id, returning.title, returning.issue, returning.assistant,
                returning.subagent, rememberReturn = false)
            routes.clear(); routes.addAll(returning.routes)
            mutable.update { it.copy(route = returning.route) }
            return
        }
        subagentAddress = null
        routes.clear(); returning?.let { routes.addAll(it.routes) }
        mutable.update { it.copy(session = null, conversationTitle = null, opening = false, awaitingPreview = false,
            message = "", attachments = emptyList(), outbox = emptyList(), issueId = null,
            pending = null, sending = false, problem = null, readOnly = false,
            route = returning?.route, pageLoading = false) }
        api?.let { client ->
            viewModelScope.launch {
                if (oldWatch != null) runCatching { client.request("session.unwatch", json("watchId" to oldWatch)) }
                refresh()
            }
        }
    }

    /** Answer `issue` (its `id`, `ref`, `title`) from 嘟嘟's conversation: its @ goes into the box as a 回复 there does. */
    private var toastCount = 0L
    private var toastAt = 0L
    /**
     * A message at the top of the page, as the iPhone's toast: `text` is a key of the app's words (written with `word`) unless `literal` (the plugin's own words); `problem` is a failure code of the
     * connection, said in the app's language. The same words twice within half a second are one event told from two places (a pairing that fails is told by the model and by the page behind the
     * form): one toast, not two on top of each other.
     */
    fun toast(text: String, kind: ToastKind = ToastKind.Information, literal: Boolean = false, args: List<String> = emptyList(),
        millis: Long? = null, showsClose: Boolean = true, problem: String? = null) {
        val now = System.nanoTime()
        val shown = state.value.toast
        if (shown != null && shown.text == text && shown.kind == kind && shown.literal == literal && shown.args == args && shown.problem == problem &&
            now - toastAt < 500_000_000L) return
        toastAt = now
        mutable.update { it.copy(toast = Toast(++toastCount, text, kind, literal, args, millis, showsClose, problem)) }
    }
    /** The words of a failure of the connection in the short toast at the top (owner, 2026-11-27: 「链接失败有一个短暂的弹窗就行了」): 1 s, no ✕, as the iPhone's. */
    fun failureToast(code: String) = toast("", ToastKind.Error, millis = 1_000, showsClose = false, problem = code)
    /** The link that failed is let go: the page that showed it is left, or opens again. */
    fun clearPairingAttempt() = mutable.update { if (it.pairingAttempt == null) it else it.copy(pairingAttempt = null) }
    fun dismissToast(id: Long) = mutable.update { if (it.toast?.id == id) it.copy(toast = null) else it }

    fun reply(issue: JSONObject) = mutable.update { it.copy(replyRequest = issue) }
    fun replied() = mutable.update { it.copy(replyRequest = null) }

    fun editMessage(value: String) {
        if (state.value.sending) return
        inputRequestId = null
        mutable.update { it.copy(message = value, problem = null) }
        persistDraft()
    }

    fun attach(file: JSONObject) {
        if (state.value.sending) return
        mutable.update { it.copy(attachments = it.attachments + file, problem = null) }
        inputRequestId = null
        persistDraft()
    }

    fun removeAttachment(index: Int) {
        mutable.update { it.copy(attachments = it.attachments.filterIndexed { i, _ -> i != index }) }
        inputRequestId = null
        persistDraft()
    }

    private fun persistDraft() {
        val active = state.value
        val id = active.session?.id ?: return
        val name = draftName(id)
        val text = active.message
        val attachments = active.attachments
        viewModelScope.launch {
            writeDraft(name, text, attachments)
        }
    }

    fun send() {
        val active = state.value
        val session = active.session ?: return
        if ((active.message.isBlank() && active.attachments.isEmpty()) || active.sending || active.readOnly) return
        // In 嘟嘟's conversation a message that starts with @ goes to that issue's agent, or is not sent and the box says why; the draft stays (the iPhone's `forwardAssistant`).
        if (active.isAssistant && active.message.trim().startsWith("@")) {
            val address = GroupChat.address(active.message)
            if (address == null || address.body.isEmpty()) {
                mutable.update { it.copy(problem = "RELAY_" + if (address == null) "recipient_unavailable" else "empty_request") }
                return
            }
        }
        val next = inputRequestId ?: UUID.randomUUID().toString().also { inputRequestId = it }
        submit(session, Outgoing(next, active.message, active.attachments))
    }

    /** The issue last chosen from the list of 嘟嘟's box: its own session goes with a message to it, so a message never reaches a session the issue has since left (the iPhone's `assistantRecipient`). */
    var assistantRecipient: JSONObject? = null
    /** A message to an issue whose note was saved but not delivered: sending the same message again retries that note instead of writing another (the iPhone's `assistantRelayRetry`). */
    private var assistantRelayRetry: Pair<String, Long>? = null

    /** Voice uses the same durable input journal, keeping the existing text/attachment draft. */
    fun acceptVoice(result: VoiceResult): Boolean {
        val active = state.value
        val session = active.session ?: return true
        if (result.target != VoiceTarget(active.computerId, session.id) || active.readOnly ||
            !visible || active.route != null || active.panel != null) return true
        if (active.sending) return false
        if (!result.isFinal) {
            editMessage(appendVoiceDraft(active.message, result.text))
        } else if (result.text.isNotBlank()) {
            submit(session, Outgoing(UUID.randomUUID().toString(), result.text, emptyList()), ownsDraft = false)
        }
        return true
    }

    /**
     * A message that left the box stays in the conversation, turning, until the computer has taken it: nothing goes back into the box, whatever happens on the way (owner, 2026-12-15:
     * 「手机逻辑里面所有的“回到输入框”全都删掉，一个都不要留」). The box is free again at once. The messages of one conversation go to the computer one after the other, in the order
     * they were sent; each is sent again with its own id (the computer keeps one message per id) after 1, 2, 4… up to 30 seconds, whether the computer refused it or could not be
     * reached. Its outbox is kept per computer and conversation, and the conversations that still hold one are listed per computer (`pendingKey`), so that what was on its way when
     * the app ended or another computer was chosen goes as soon as the phone is connected to that computer again (`resumePending`).
     */
    private fun submit(session: Session, sent: Outgoing, ownsDraft: Boolean = true) {
        if (api == null) return
        val next = sent.requestId
        val forward = state.value.isAssistant && sent.text.trim().startsWith("@") && GroupChat.address(sent.text)?.body?.isNotEmpty() == true
        // Sent while the agent runs, it waits in the queue's panel from the start, not in the history (the iPhone: `placement: selectedSession.status == "running" ? .queued : .transcript`).
        val outgoing = sent.copy(queued = session.processing && !forward, forward = forward, accepted = false, failed = false)
        DuduLog.record("message.send.begin", requestId = next, state = "first",
            counts = mapOf("attachmentCount" to outgoing.attachments.size.toLong()))
        val computer = computerId
        val updated = outboxes[session.id].orEmpty().filterNot { it.requestId == next } + outgoing
        outboxes[session.id] = updated
        if (ownsDraft) inputRequestId = null
        mutable.update { it.copy(message = if (ownsDraft) "" else it.message,
            attachments = if (ownsDraft) emptyList() else it.attachments, outbox = updated, problem = null) }
        val recipient = if (forward) assistantRecipient else null
        val name = draftName(session.id)
        viewModelScope.launch {
            // The message is durable before any network mutation, and the box it left is saved empty.
            writeOutbox(storageKey("outbox", computer, session.id), updated)
            notePending(computer, session.id, waiting = true)
            if (ownsDraft) writeDraft(name, "", emptyList())
            if (!forward && computerId == computer) cacheSentPhotos(session.id, outgoing)
            deliver(computer, session.id, outgoing, recipient)
        }
    }

    /** Sends one outgoing message until the computer has taken it (`sendUntilTaken`); one delivery per message at a time. */
    private fun deliver(computer: String, sessionId: String, outgoing: Outgoing, recipient: JSONObject? = null) {
        val next = outgoing.requestId
        if (deliveries[next]?.isActive == true) return
        val job = viewModelScope.launch(start = CoroutineStart.LAZY) {
            val began = System.nanoTime()
            try {
                // An @ message goes to another issue's agent and waits for nobody; the conversation's own messages keep their order.
                if (outgoing.forward) sendUntilTaken(computer, sessionId, outgoing, recipient)
                else deliveryOrder.getOrPut("$computer\n$sessionId") { Mutex() }.withLock { sendUntilTaken(computer, sessionId, outgoing, recipient) }
                DuduLog.record("message.send.accepted", requestId = next, elapsedMs = (System.nanoTime() - began) / 1_000_000,
                    state = if (outgoing.forward) "forwarded" else "sent")
                taken(computer, sessionId, outgoing)
            } finally {
                deliveries.remove(next)
                observedInputs.remove(next)
            }
        }
        deliveries[next] = job
        job.start()
    }

    private suspend fun sendUntilTaken(computer: String, sessionId: String, outgoing: Outgoing, recipient: JSONObject?) {
        val next = outgoing.requestId
        var attempt = 0
        while (true) {
            // It belongs to the computer it was written on: after a switch it waits in that computer's outbox and goes when the phone is connected to it again.
            if (computerId != computer) throw CancellationException("Computer switched")
            if (next in observedInputs || sessions[sessionId]?.observed(next) == true) return
            try {
                val live = api?.takeIf { state.value.connected } ?: throw ApiFailure("DISCONNECTED")
                if (outgoing.forward) {
                    if (forwardOnce(live, sessionId, outgoing, recipient)) return
                } else {
                    val receipt = live.request("session.send", json("id" to sessionId, "text" to outgoing.text,
                        "requestId" to next, "attachments" to JSONArray(outgoing.attachments.map { attachment ->
                            attachment.copyJson().apply { if (has("receiptId")) remove("name") }
                        })))
                    // A plugin that answers without the id still took the message (the iPhone retires it the same way).
                    if (receipt.optString("requestId") != next) DuduLog.record("message.send.receipt", "warn", requestId = next, code = "PROTOCOL_ERROR")
                    return
                }
            } catch (error: Exception) {
                // A reconnect retires the old connection and ends its request with a CancellationException of its own; only a cancelled send stops here.
                if (error is CancellationException && !currentCoroutineContext().isActive) throw error
                DuduLog.failure("message.send.retry", error, requestId = next)
            }
            attempt++
            delay(reconnectDelayMillis(attempt))
        }
    }

    /**
     * One try of an @ message in 嘟嘟's conversation (`assistant.forward`, with the chosen issue's `session`): true once the plugin took it. One it refused is tried again like any
     * message; a note it saved without delivering is tried again as that note (`retryEntry`).
     */
    private suspend fun forwardOnce(live: DuduApi, sessionId: String, outgoing: Outgoing, recipient: JSONObject?): Boolean {
        val mention = GroupChat.address(outgoing.text)?.takeIf { it.body.isNotEmpty() } ?: return true
        val params = json("sessionId" to sessionId, "id" to mention.id, "text" to mention.body,
            "attachments" to JSONArray(outgoing.attachments.filter { it.has("dataBase64") }),
            "files" to JSONArray(outgoing.attachments.filter { it.has("receiptId") }))
        recipient?.takeIf { (it.nullableString("ref") ?: "#${it.optLong("id")}").equals(mention.id, ignoreCase = true) }
            ?.nullableString("session")?.let { params.put("session", it) }
        val signature = "$computerId\n$params"
        assistantRelayRetry?.takeIf { it.first == signature }?.let { params.put("retryEntry", it.second) }
        params.put("requestId", outgoing.requestId)
        val relayed = live.request("assistant.forward", params)
        if (relayed.optString("outcome") in listOf("success", "no_op")) {
            assistantRelayRetry = null
            return true
        }
        val saved = relayed.optBoolean("saved")
        if (saved && relayed.has("entryId")) assistantRelayRetry = signature to relayed.getLong("entryId")
        DuduLog.failure("message.forward.refused", ApiFailure("RELAY_" + if (saved) "delivery_failed" else relayed.optString("code").ifEmpty { "error" }),
            requestId = outgoing.requestId)
        return false
    }

    /** The computer took it: a message of the conversation is marked taken until the conversation shows it, an @ message leaves the outbox. */
    private suspend fun taken(computer: String, sessionId: String, outgoing: Outgoing) {
        // Taken just as another computer was chosen: its outbox still says otherwise and it goes once more later, which the computer keeps as one message.
        if (computerId != computer) return
        outboxes[sessionId] = if (outgoing.forward) outboxes[sessionId].orEmpty().filterNot { it.requestId == outgoing.requestId }
            else outboxes[sessionId].orEmpty().map { if (it.requestId == outgoing.requestId) it.copy(accepted = true) else it }
        val outbox = outboxes[sessionId].orEmpty()
        if (state.value.session?.id == sessionId) mutable.update { it.copy(outbox = outbox) }
        writeOutbox(storageKey("outbox", computer, sessionId), outbox)
        notePending(computer, sessionId, waiting = outbox.any { !it.accepted })
    }

    private fun pendingKey(computer: String) = storageKey("pending", computer, "outboxes")

    private fun JSONArray.strings() = (0 until length()).map(::getString)

    /** Lists a conversation under its computer while its outbox holds a message the computer has not taken, and takes it off once none is left. */
    private suspend fun notePending(computer: String, sessionId: String, waiting: Boolean) = pendingWrites.withLock {
        val ids = vault.read(pendingKey(computer))?.let { raw -> runCatching { JSONArray(raw).strings() }.getOrNull() }.orEmpty().toMutableSet()
        if (if (waiting) ids.add(sessionId) else ids.remove(sessionId)) vault.write(pendingKey(computer), JSONArray(ids.toList()).toString())
    }

    private suspend fun readOutbox(computer: String, sessionId: String): List<Outgoing> =
        vault.read(storageKey("outbox", computer, sessionId))?.let {
            withContext(Dispatchers.Default) { runCatching { JSONArray(it).objects().map(Outgoing::parse) }.getOrNull() }
        }.orEmpty().map { it.copy(failed = false) }

    /** What was on its way to this computer when the app ended or another computer was chosen goes now, conversation by conversation, in its order. */
    private fun resumePending(computer: String) {
        viewModelScope.launch {
            val ids = pendingWrites.withLock { vault.read(pendingKey(computer)) }
                ?.let { raw -> runCatching { JSONArray(raw).strings() }.getOrNull() }.orEmpty()
            for (sessionId in ids) {
                val outbox = outboxes[sessionId] ?: readOutbox(computer, sessionId)
                if (computerId != computer) return@launch
                if (outboxes[sessionId] == null) outboxes[sessionId] = outbox
                outbox.filter { !it.accepted }.forEach { deliver(computer, sessionId, it) }
            }
        }
    }

    private suspend fun changeOutgoing(id: String, requestId: String, change: (Outgoing) -> Outgoing) {
        outboxes[id] = outboxes[id].orEmpty().map { if (it.requestId == requestId) change(it) else it }
        if (state.value.session?.id == id) mutable.update { it.copy(outbox = outboxes[id].orEmpty()) }
        val key = storageKey("outbox", computerId, id)
        writeOutbox(key, outboxes[id].orEmpty())
    }

    private suspend fun writeOutbox(key: String, values: List<Outgoing>) = outboxWrites.withLock {
        val raw = withContext(Dispatchers.Default) { JSONArray(values.map { it.json() }).toString() }
        vault.write(key, raw)
    }

    private suspend fun writeDraft(name: String, text: String, attachments: List<JSONObject>, requestId: String? = null) = draftWrites.withLock {
        val raw = withContext(Dispatchers.Default) { json("text" to text, "attachments" to JSONArray(attachments)).apply {
            requestId?.let { put("requestId", it) }
        }.toString() }
        vault.write(name, raw)
    }

    private suspend fun clearSentDraft(name: String, requestId: String) = draftWrites.withLock {
        val saved = vault.read(name)?.let { raw -> withContext(Dispatchers.Default) { JSONObject(raw) } }
        if (saved?.nullableString("requestId") == requestId) vault.write(name, json("text" to "").toString())
        Unit
    }

    private fun updateSession(session: Session) {
        sessions.remove(session.id)
        sessions[session.id] = session
        while (sessions.size > 6) {
            val expired = sessions.keys.first()
            sessions.remove(expired); cachedSessions.remove(expired)
        }
        deliveries.keys.filter { session.observed(it) }.forEach(observedInputs::add)
        val receivedDraft = inputRequestId?.takeIf(session::observed)
        if (receivedDraft != null) {
            inputRequestId = null
            val name = draftName(session.id)
            viewModelScope.launch { clearSentDraft(name, receivedDraft) }
        }
        outboxes[session.id] = outboxes[session.id].orEmpty().filterNot { session.observed(it.requestId) }
        val outgoingKey = storageKey("outbox", computerId, session.id)
        val sessionKey = storageKey("session", computerId, session.id)
        val currentGeneration = generation
        val outgoing = outboxes[session.id].orEmpty()
        mutable.update { current -> current.copy(session = session, outbox = outgoing,
            message = if (receivedDraft != null) "" else current.message,
            attachments = if (receivedDraft != null) emptyList() else current.attachments,
            problem = if (current.problem?.let(::isConnectionProblem) == true)
                null else current.problem, computerUnavailable = false) }
        viewModelScope.launch {
            writeOutbox(outgoingKey, outgoing)
            val cached = withContext(Dispatchers.Default) {
                val safe = cachedSession(session.raw)
                Session.parse(safe, session.watchId, cached = true) to safe.toString()
            }
            sessionWrites.withLock {
                if (currentGeneration == generation && sessions[session.id] === session) {
                    cachedSessions[session.id] = cached.first
                    vault.write(sessionKey, cached.second)
                }
            }
        }
    }

    private suspend fun readConversationWatch(client: DuduApi, id: String, watch: String, currentGeneration: Int) {
        val params = json("id" to id, "watchId" to watch, "transcript" to true)
        subagentAddress?.let { params.put("subagent", it) }
        val session = state.value.session?.takeIf { it.id == id }
        val transcript = session?.transcript
        val preview = conversationPosition?.takeIf { it.sessionId == id }
        val boardSeeds = transcript?.rows("entries")?.filter { it.optBoolean("fromBoard") }?.map { it.getLong("seq") }.orEmpty()
        transcript?.takeIf { it.optBoolean("synchronized") }?.let {
            val held = it.getLong("throughSeq")
            params.put("since", minOf(held, boardSeeds.minOrNull()?.minus(1) ?: held))
        }
        val anchor = preview?.seq?.takeIf { !preview.isCoveredBy(session) || it in boardSeeds } ?: boardSeeds.maxOrNull()
        anchor?.let { params.put("anchor", it) }
        // Any failure to open is retried quietly while the conversation is on screen (owner, 2026-12-14: no prompt; a conversation that does not open is not the connection's
        // problem): what the phone has of it stays.
        val detail = retryConnectionRead(
            isCurrent = { generation == currentGeneration && watchId == watch },
        ) { client.request("session.watch", params) }
        if (generation == currentGeneration && watchId == watch) receiveSession(detail, watch, id)
    }

    private fun resumeWatchQuietly(client: DuduApi, active: Session, currentGeneration: Int) {
        watchJob?.cancel()
        watchJob = viewModelScope.launch {
            try { rewatchConversation(client, active, currentGeneration) }
            catch (error: Exception) {
                if (error is CancellationException) throw error
                DuduLog.failure("conversation.resume.fail", error, requestId = active.watchId)
            }
        }
    }

    private suspend fun rewatchConversation(client: DuduApi, active: Session, currentGeneration: Int) {
        val watch = UUID.randomUUID().toString()
        watchId = watch
        conversationCursor = null
        mutable.update { it.copy(session = active.copy(watchId = watch), pageLoading = false) }
        readConversationWatch(client, active.id, watch, currentGeneration)
        if (generation == currentGeneration && watchId == watch) mutable.update { it.copy(opening = false) }
    }

    private suspend fun receiveSession(raw: JSONObject, expectedWatch: String, expectedId: String) {
        if (raw.optJSONObject("session")?.optString("id") != expectedId) throw ApiFailure("PROTOCOL_ERROR")
        val currentGeneration = generation
        while (watchId == expectedWatch && currentGeneration == generation) {
            val previous = state.value.session
            val parsed = withContext(Dispatchers.Default) { Session.parse(raw, expectedWatch, previous) }
            if (watchId != expectedWatch || currentGeneration != generation) return
            if (state.value.session === previous) {
                conversationCursor = raw.nullableString("conversationCursor")
                if (conversationPosition?.entries.isNullOrEmpty() || conversationPosition?.isCoveredBy(parsed) == true) {
                    conversationPosition = null
                }
                updateSession(parsed)
                mutable.update { it.copy(awaitingPreview = conversationPosition != null) }
                return
            }
        }
    }

    fun older() {
        val session = state.value.session ?: return
        val transcript = session.transcript ?: return
        if (state.value.pageLoading || state.value.awaitingPreview || session.cached || !transcript.optBoolean("hasMore")) return
        val before = transcript.getLong("beforeSeq")
        val through = transcript.getLong("throughSeq")
        val currentGeneration = generation
        mutable.update { it.copy(pageLoading = true) }
        val requestId = UUID.randomUUID().toString()
        historyPageRequestId = requestId
        historyPageJob = viewModelScope.launch {
            try {
                val result = retryConnectionRead(
                    isCurrent = {
                        visible && currentGeneration == generation && watchId == session.watchId &&
                            state.value.session?.watchId == session.watchId
                    },
                ) {
                    val response = request("session.page", json("id" to session.id,
                        "throughSeq" to through, "beforeSeq" to before, "watchId" to session.watchId))
                    response.getJSONObject("transcript").also { page ->
                        if (page.getLong("beforeSeq") >= before) throw ApiFailure("PROTOCOL_ERROR")
                    }
                }
                val page = result
                while (state.value.session?.watchId == session.watchId && currentGeneration == generation) {
                    val current = state.value.session!!
                    if (current.transcript?.optLong("beforeSeq") != before || current.transcript.optLong("throughSeq") < through) break
                    val decoded = withContext(Dispatchers.Default) {
                        val raw = current.raw.copyJson().put("transcript",
                            mergeTranscript(page, current.transcript!!))
                        Session.parse(raw, session.watchId)
                    }
                    if (state.value.session === current) { updateSession(decoded); break }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                DuduLog.failure("conversation.page.fail", e)
            } finally {
                if (historyPageRequestId == requestId) {
                    historyPageRequestId = null
                    historyPageJob = null
                    if (state.value.session?.watchId == session.watchId) mutable.update { it.copy(pageLoading = false) }
                }
            }
        }
    }

    fun cancelOlder() {
        historyPageRequestId = null
        historyPageJob?.cancel()
        historyPageJob = null
        if (state.value.pageLoading) mutable.update { it.copy(pageLoading = false) }
    }

    fun acknowledge(session: Session) {
        if (watchId != session.watchId || session.readPosition == null || !visible || state.value.panel != null ||
            state.value.route != null || state.value.awaitingPreview || session.cached) return
        val client = api ?: return
        viewModelScope.launch {
            runCatching { client.request("session.read", json("id" to session.id,
                "watchId" to session.watchId, "position" to session.readPosition)) }
        }
    }

    fun clearProblem() = mutable.update { it.copy(problem = null) }

    /** `onFailure`, when given, says the failure in its own way (the iPhone's words for that place) instead of the plugin's code in `problem`. */
    private fun operation(onFailure: (() -> Unit)? = null, block: suspend (DuduApi) -> Unit) {
        val client = api ?: return
        if (state.value.busy || !state.value.connected) return
        val currentGeneration = generation
        mutable.update { it.copy(busy = true, problem = null) }
        viewModelScope.launch {
            try { block(client) }
            catch (error: Exception) {
                if (error is CancellationException) throw error
                DuduLog.failure("operation.fail", error)
                if (currentGeneration == generation) {
                    mutable.update { it.copy(problem = if (onFailure == null) code(error) else it.problem,
                        computerUnavailable = it.computerUnavailable || visible && isConnectionProblem(code(error))) }
                    onFailure?.invoke()
                }
            } finally {
                if (currentGeneration == generation) mutable.update { it.copy(busy = false) }
            }
        }
    }

    private fun startEvents() {
        if (eventJob?.isActive == true) return
        val client = api ?: return
        val currentGeneration = generation
        eventJob = viewModelScope.launch {
            DuduLog.record("events.start")
            var quiet = 0L
            var reconnects = 0
            try { while (visible && currentGeneration == generation) {
                try {
                    val asked = System.nanoTime()
                    val batch = client.events(eventCursor, conversationCursor)
                    if (currentGeneration != generation) break
                    eventCursor = batch.getLong("cursor")
                    reconnects = 0
                    var changed = false
                    var boardUpdate = batch.optJSONObject("board")
                    val events = batch.getJSONArray("events").objects()
                    // Every poll that brought something is a line; the ones that only waited are counted, a line for every ten (about four minutes).
                    if (events.isEmpty()) {
                        quiet += 1
                        if (quiet % 10 == 0L) DuduLog.record("events.idle", counts = mapOf("attempt" to quiet))
                    } else {
                        quiet = 0
                        DuduLog.record("events.batch", elapsedMs = (System.nanoTime() - asked) / 1_000_000,
                            counts = mapOf("eventCount" to events.size.toLong()),
                            state = if (state.value.conversationTitle == null) "board" else "conversation",
                            detail = events.map { it.optString("topic") }.distinct().take(3).joinToString(":").take(64))
                    }
                    events.forEach { event ->
                        val topic = event.getString("topic")
                        val params = event.getJSONObject("params")
                        val updates = params.optJSONObject("updates")
                        if (topic == "routes.changed") {
                            if (client.syncRoutes(params)) persistConnectedRoutes(client, currentGeneration)
                        } else if (topic == "config.changed" && client.supportsNativeConfig) {
                            refreshConfigStatuses()
                        } else if (topic == "session.snapshot") {
                            val active = state.value.session
                            if (active != null && params.optString("watchId") == watchId &&
                                params.optJSONObject("session")?.optString("id") == active.id) {
                                receiveSession(params, active.watchId, active.id)
                            }
                            if (!state.value.supportsListUpdates) changed = true
                        } else if (topic == "session.watch.failed" && params.optString("watchId") == watchId) {
                            // The computer said so on the connection, so the connection works: only this conversation is opened again, quietly (2026-12-14).
                            state.value.session?.let { active -> resumeWatchQuietly(client, active, currentGeneration) }
                        } else if (topic == "sessions.changed" && updates != null) {
                            applySessionListUpdate(client, updates, currentGeneration)
                        } else if (BoardChanges.says(topic)) {
                            if (!client.supportsBoardSync) {
                                changed = true
                                boardUpdate = updates?.optJSONObject("board")
                            }
                            if (updates != null) applySessionListUpdate(client, updates, currentGeneration)
                        } else if (topic == "inbox.changed" && updates != null) {
                            applyInboxUpdates(client, updates, currentGeneration)
                            if (client.supportsBoardSync && !updates.has("todo") && currentGeneration == generation) refreshInboxCount()
                        }
                    }
                    val update = batch.optJSONObject("conversation")
                    val active = state.value.session
                    if (update != null && active != null && conversationCursor != null &&
                        update.optString("syncBase") == conversationCursor && watchId == active.watchId) {
                        if (update.optBoolean("reset")) resumeConversation(client, currentGeneration)
                        else if (update.optString("watchId") == watchId) receiveSession(update, active.watchId, active.id)
                    }
                    if (currentGeneration != generation) break
                    if (boardUpdate != null || state.value.conversationTitle == null && (
                        changed || client.needsBoardRead() && System.nanoTime() - boardAsked > 20_000_000_000L
                    )) {
                        refresh(quiet = true, update = boardUpdate)
                    }
                } catch (error: Exception) {
                    if (error is CancellationException) throw error
                    DuduLog.failure("events.fail", error, state = if (visible) "foreground" else "background")
                    // Read-only reconnects never replay a mutation or discard the cached home.
                    val failure = code(error)
                    mutable.update { it.copy(problem = failure, connectionFailure = failure,
                        pairingRequired = it.pairingRequired || requiresNewPairing(failure),
                        connected = it.connected && retriesConnection(failure),
                        computerUnavailable = visible && isConnectionProblem(code(error))) }
                    if (!retriesConnection(failure)) break
                    // Waits longer after each failure, 1 s up to 30 s, as the iPhone's `scheduleReconnect` does; a poll that comes back starts again from 1 s.
                    reconnects++
                    delay(reconnectDelayMillis(reconnects))
                    val again = System.nanoTime()
                    try {
                        client.connect()
                        persistConnectedRoutes(client, currentGeneration)
                        if (currentGeneration != generation) break
                        // The computer may have been reached by another route this time, and so says another thing of how: through Relay or not.
                        mutable.update { it.copy(problem = null, computerUnavailable = false,
                            connectionFailure = null, pairingRequired = false, textOnly = client.textOnly, relayImages = client.relayImages,
                            supportsListUpdates = client.supportsListUpdates) }
                        eventCursor = 0
                        conversationCursor = null
                        refreshConfigStatuses()
                        if (state.value.conversationTitle != null) resumeConversation(client, currentGeneration)
                        DuduLog.record("events.reconnect.complete", elapsedMs = (System.nanoTime() - again) / 1_000_000)
                        if (client.needsBoardRead()) refresh()
                    }
                    catch (e: Exception) {
                        if (e is CancellationException) throw e
                        DuduLog.failure("events.reconnect.fail", e, elapsedMs = (System.nanoTime() - again) / 1_000_000,
                            counts = mapOf("attempt" to reconnects.toLong()))
                        if (!retriesConnection(code(e))) {
                            mutable.update { it.copy(connected = false, problem = code(e),
                                connectionFailure = code(e), pairingRequired = it.pairingRequired || requiresNewPairing(code(e)),
                                computerUnavailable = false) }
                            break
                        }
                    }
                }
            } } finally {
                DuduLog.record("events.stop", state = if (currentGeneration != generation) "superseded" else if (visible) "foreground" else "background")
            }
        }
    }

    private suspend fun restoreHomes() {
        val current = generation
        // A full snapshot supersedes the per-scope caches from older app builds.
        for (scope in listOf(Scope.All, Scope.Active)) {
            if (Scope.All in homes) return
            if (homes.containsKey(scope)) continue
            val raw = vault.read(cacheName(scope)) ?: continue
            val home = withContext(Dispatchers.Default) { runCatching { Home.parse(JSONObject(raw), scope) }.getOrNull() }
            if (current != generation) return
            if (home != null) {
                homes[scope] = home
                if (scope == Scope.All) savedHomeJson = raw
            }
        }
    }

    /**
     * The background service read the board while the app was away and wrote it where the app keeps its cache (`DuduConnectionService`; owner, 2026-11-22: 「安卓也做」, as the iPhone's
     * `adoptNewerSnapshot`): on coming back it is shown at once, before the computer has answered the read that follows. A board that differs from the one this model last read or
     * wrote can only be the service's, which writes only while the app is not in front. It is left alone while a pin, a read mark or 完成 is being saved, for another computer or a
     * later reset, and when a read of the app's own has already put a newer board on the screen.
     */
    private suspend fun adoptWrittenBoard() {
        if (computerId.isEmpty()) return
        val current = generation
        val held = homes[Scope.All]
        val began = System.nanoTime()
        val raw = vault.read(cacheName(Scope.All)) ?: return
        if (raw == savedHomeJson) return
        val home = withContext(Dispatchers.Default) { runCatching { Home.parse(JSONObject(raw), Scope.All) }.getOrNull() } ?: return
        if (current != generation || state.value.changing.isNotEmpty() || homes[Scope.All] !== held) return
        homes.clear()
        homes[Scope.All] = home
        savedHomeJson = raw
        if (refreshJob?.isActive != true) api?.restoreBoard(JSONObject(raw))
        mutable.update { it.copy(home = home) }
        DuduLog.record("board.wake.adopt", elapsedMs = (System.nanoTime() - began) / 1_000_000, counts = mapOf("rowCount" to home.rows.size.toLong()))
    }

    private fun cachedHome(scope: Scope) = homes[Scope.All] ?: homes[scope]

    private fun cacheName(scope: Scope) = BoardChanges.cacheName(computerId, scope)
    private fun draftName(id: String) = "draft-" + java.security.MessageDigest.getInstance("SHA-256")
        .digest("$computerId:$id".toByteArray()).joinToString("") { "%02x".format(it) }
    private fun code(error: Exception) = (error as? ApiFailure)?.code ?: "CONNECTION_FAILED"
}
