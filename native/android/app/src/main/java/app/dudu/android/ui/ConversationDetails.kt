package app.dudu.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.Canvas
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.Alignment
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import app.dudu.android.*
import app.dudu.android.R
import app.dudu.android.data.*
import org.json.JSONObject
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import android.content.ClipData
import org.json.JSONArray
import kotlin.math.roundToInt

/**
 * The files a turn delivered (the iPhone's `TurnDeliveredFiles`): the chat panel's grey card, 16 dp corners and a hairline, the first three files and 「全部 N 个文件」 for the rest, hairlines from 48 dp.
 * A tap shows a file in the app (`FilePreviewPage`); a long press copies its path.
 */
@Composable
fun DeliveredFilesCard(files: List<JSONObject>, sessionId: String, model: DuduViewModel, connected: Boolean = true) {
    val shown = presentedFiles(files)
    val preview = remember { TurnFilePreview() }
    if (shown.isNotEmpty()) Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        val shape = androidx.compose.foundation.shape.RoundedCornerShape(16.dp)
        Column(Modifier.fillMaxWidth().background(chatPanel(), shape).border(.5.dp, chatBorder(), shape)
            .clip(shape)) {
            shown.take(3).forEachIndexed { index, file ->
                if (index > 0) HorizontalDivider(Modifier.padding(start = 48.dp), thickness = .5.dp, color = chatBorder())
                DeliveredFileRow(file, deliveredTitle(file, shown), preview, sessionId, connected, model)
            }
            if (shown.size > 3) {
                HorizontalDivider(Modifier.padding(start = 48.dp), thickness = .5.dp, color = chatBorder())
                Row(Modifier.fillMaxWidth().clickable {
                    model.navigate(Route("delivered-files", params = json("files" to JSONArray(shown))))
                }.heightIn(min = 48.dp).padding(horizontal = 14.dp).testTag("files-presented-all"),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(wp("全部 %lld 个文件", shown.size), Modifier.weight(1f), fontSize = 15.sp, color = chatSecondary())
                    Glyph(DuduGlyphs.right, size = 14, tint = chatTertiary())
                }
            }
        }
        TurnFilePreviewPresentation(preview)
    }
}

@Composable
fun DeliveredFilesScreen(route: Route, state: UiState, model: DuduViewModel) {
    val files = presentedFiles(route.params.rows("files"))
    var query by remember { mutableStateOf("") }
    val shown = files.filter { (it.optString("name") + it.optString("path")).contains(query.trim(), true) }
    val resize = LocalSheetHeight.current
    LaunchedEffect(shown.size) { resize((138 + shown.size * 56).coerceIn(176, 600)) }
    val preview = remember { TurnFilePreview() }
    Page(wp("全部 %lld 个文件", files.size), model::backRoute) {
        Box(Modifier.padding(horizontal = 18.dp, vertical = 8.dp)) { SearchField(query, w("搜索文件")) { query = it } }
        Box(Modifier.padding(horizontal = 18.dp)) { TurnFilePreviewPresentation(preview) }
        LazyColumn {
            cardItems(shown, key = { it.optString("path", it.optString("id")) }) { file ->
                DeliveredFileRow(file, deliveredTitle(file, files), preview, state.session?.id ?: return@cardItems,
                    state.connected && state.session?.cached == false, model)
            }
        }
    }
}

@Composable
fun FilesScreen(route: Route, state: UiState, model: DuduViewModel) {
    val actions = rememberActions()
    var copied by remember { mutableStateOf(false) }
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    val id = route.params.nullableString("id") ?: state.session?.id
    val path = route.target.orEmpty()
    val reading = route.params.optBoolean("file")
    var result by remember(state.computerId, id, path, reading) { mutableStateOf<JSONObject?>(null) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(actions.revision, id, path, reading, state.computerId, model.connectionRevision, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            if (id != null) actions.read { result = model.read(if (reading) "files.read" else "files.list", json("id" to id, "path" to path)) }
        }
    }
    Page(if (reading) result?.optString("name") ?: route.title else "", model::backRoute,
        background = MaterialTheme.colorScheme.surface, top = {
        if (reading) IconButton(onClick = { scope.launch {
            clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("", result?.optString("text").orEmpty()))); copied = true
        } }, enabled = result != null) { Glyph(if (copied) DuduGlyphs.check else DuduGlyphs.copy, w("复制文件内容"), 20) }
    }) {
        if (id == null) Text(w("打开会话后查看项目文件"), Modifier.padding(20.dp))
        else if (reading) {
            ReadStatus(loaded = result != null)
            result?.let { file -> SelectionContainer {
                Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).horizontalScroll(rememberScrollState())
                    .padding(18.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                    Text(file.optString("text"), fontSize = 13.sp, lineHeight = 21.sp, fontFamily = FontFamily.Monospace, softWrap = false)
                    if (file.optBoolean("truncated")) Text(w("文件较大，仅显示开头部分"), fontSize = 12.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            } }
        } else {
            Row(Modifier.fillMaxWidth().height(46.dp).padding(start = 14.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                Surface(shape = androidx.compose.foundation.shape.RoundedCornerShape(6.dp), color = MaterialTheme.colorScheme.surfaceContainer) {
                    Row(Modifier.padding(horizontal = 10.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Glyph(DuduGlyphs.folder, size = 20); Text(w("文件"), fontSize = 13.sp, fontWeight = FontWeight.Medium)
                    }
                }
                Spacer(Modifier.weight(1f))
                IconButton(onClick = actions::refresh, enabled = !actions.busy) { Glyph(DuduGlyphs.completeContext, w("刷新文件"), 18) }
            }
            Row(Modifier.fillMaxWidth().heightIn(min = 36.dp).padding(start = if (path.isEmpty()) 16.dp else 4.dp, end = 16.dp),
                verticalAlignment = Alignment.CenterVertically) {
                if (path.isNotEmpty()) IconButton(onClick = model::backRoute, modifier = Modifier.size(36.dp)) {
                    BarGlyph(DuduGlyphs.back, w("返回上一级"))
                }
                Text(if (path.isEmpty()) result?.optString("name") ?: w("项目") else path,
                    fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            HorizontalDivider(thickness = .5.dp)
            ReadStatus(loaded = result != null)
            if (result != null) LazyColumn(contentPadding = PaddingValues(top = 4.dp, bottom = 20.dp)) {
                items(result?.rows("entries").orEmpty(), key = { it.getString("path") }) { entry ->
                    Surface(onClick = { model.navigate(Route("files", entry.getString("name"), entry.getString("path"),
                        json("id" to id, "file" to !entry.optBoolean("isDirectory")))) }, color = MaterialTheme.colorScheme.surface) {
                        Row(Modifier.fillMaxWidth().heightIn(min = 42.dp).padding(horizontal = 14.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(9.dp)) {
                            Glyph(if (entry.optBoolean("isDirectory")) DuduGlyphs.folder else DuduGlyphs.file,
                                size = 17, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                            Text(entry.getString("name"), Modifier.weight(1f), fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            if (entry.optBoolean("isDirectory")) Glyph(DuduGlyphs.right, size = 12, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                }
                if (result?.rows("entries")?.isEmpty() == true) item { Text(w("暂无文件"), Modifier.padding(20.dp), fontSize = 13.sp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant) }
                if (result?.optBoolean("truncated") == true) item { Text(w("文件过多，仅显示前 500 项"), Modifier.padding(16.dp)) }
            }
        }
    }
}

@Composable
fun DetailScreen(route: Route, state: UiState, model: DuduViewModel) {
    val session = state.session ?: return
    val actions = rememberActions()
    val texts = remember(state.computerId, session.id, route) { mutableStateMapOf<String, String>() }
    val offsets = remember(state.computerId, session.id, route) { mutableStateMapOf<String, Int>() }
    var loadingField by remember(state.computerId, session.id, route) { mutableStateOf<String?>(null) }
    var reveal by remember(state.computerId, session.id, route) { mutableStateOf<Pair<String, Int>?>(null) }
    val listState = rememberLazyListState()
    var query by remember { mutableStateOf("") }
    var result by remember(state.computerId, session.id, route) { mutableStateOf<JSONObject?>(null) }
    suspend fun load(section: String? = null) = actions.read {
        val params = route.params.copyJson().put("id", route.params.nullableString("id") ?: session.id)
        if (section != null) offsets[section]?.let { params.put("${section}Offset", it) }
        val next = model.read("session.${route.name}", params, shouldRetry = { error ->
            route.name !in listOf("changes", "diff") || (error as? ApiFailure)?.code != "NOT_FOUND"
        })
        if (section == null) result = next
        if (route.name in listOf("changes", "diff")) DuduLog.record("conversation.${route.name}.loaded",
            counts = mapOf("rowCount" to if (route.name == "changes") next.rows("files").size.toLong()
                else next.rows("hunks").sumOf { it.optJSONArray("lines")?.length()?.toLong() ?: 0L }),
            state = if (route.name == "diff")
                next.optString("kind").takeIf { it in listOf("text", "binary", "oversized") } ?: "unknown" else null)
        if (route.name == "tool") for (field in listOf("input", "output")) {
            if (section != null && section != field) continue
            val page = next.optJSONObject(field) ?: continue
            val previous = if (section == field) texts[field].orEmpty() else ""
            val chunk = page.optString("text")
            if (section == field && chunk.isNotEmpty()) reveal = field to previous.length
            texts[field] = previous + chunk
            if (page.isNull("nextOffset")) offsets.remove(field) else offsets[field] = page.getInt("nextOffset")
        }
    }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val scope = rememberCoroutineScope()
    LaunchedEffect(actions.revision, route, session.id, model.connectionRevision, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            if (route.name != "tool" || result == null) load()
        }
    }
    val resize = LocalSheetHeight.current
    val matching = result?.rows("files").orEmpty().withIndex().filter {
        "${it.value.optString("display")} ${it.value.optString("path")}".contains(query.trim(), true)
    }
    LaunchedEffect(route.name, matching.size) {
        if (route.name == "changes") resize((132 + matching.size * 56).coerceIn(176, 600))
    }
    Page(if (route.name == "changes" && result != null) wp("已编辑 %lld 个文件", result!!.optInt("total", result!!.rows("files").size)) else route.title.ifBlank {
        result?.nullableString(if (route.name == "diff") "display" else "name")
            ?: when (route.name) { "changes", "diff" -> w("已编辑文件"); else -> w("查看详情") }
    },
        model::backRoute, nested = route.name == "diff", background = MaterialTheme.colorScheme.surface) {
        if (route.name == "changes") Box(Modifier.padding(horizontal = 20.dp, vertical = 8.dp)) {
            SearchField(query, w("搜索文件")) { query = it }
        }
        val changeReadFailed = route.name in listOf("changes", "diff") && result == null && actions.error != null
        if (changeReadFailed) {
            ListFailure(problemText(actions.error.orEmpty()), Modifier.weight(1f).fillMaxWidth()) {
                actions.error = null
                actions.refresh()
            }
        } else ReadStatus(loaded = result != null)
        if (result != null && route.name == "diff") DiffContent(result)
        else if (result != null) LazyColumn(Modifier.fillMaxSize(), state = listState, contentPadding = PaddingValues(bottom = 24.dp)) {
            when (route.name) {
                "tool" -> {
                    var textIndex = 1 // The first item is the input heading.
                    for (field in listOf("input", "output")) {
                        val fieldTextIndex = textIndex
                        val hasMore = offsets[field] != null
                        item(key = "$field.heading") { Text(if (field == "input") w("输入") else w("输出"),
                            Modifier.padding(start = 20.dp, end = 20.dp, top = 20.dp, bottom = 10.dp), fontSize = 17.sp, fontWeight = FontWeight.SemiBold) }
                        item(key = "$field.text") { SelectionContainer {
                            Text(texts[field].orEmpty().ifEmpty { "—" }, Modifier.padding(horizontal = 20.dp),
                                fontFamily = FontFamily.Monospace, fontSize = 13.sp, lineHeight = 20.sp,
                                onTextLayout = { layout ->
                                    val (target, offset) = reveal ?: return@Text
                                    if (target == field && offset < layout.layoutInput.text.length) {
                                        reveal = null
                                        val line = layout.getLineForOffset(offset)
                                        scope.launch {
                                            listState.animateScrollToItem(fieldTextIndex, layout.getLineTop(line).roundToInt())
                                        }
                                    }
                                })
                        } }
                        if (hasMore) item(key = "$field.more") {
                            Box(Modifier.fillMaxWidth().heightIn(min = 44.dp).clickable(
                                enabled = !actions.busy, role = Role.Button, onClick = {
                                    scope.launch {
                                        if (loadingField != null || actions.busy) return@launch
                                        loadingField = field
                                        try { load(field) } finally { loadingField = null }
                                    }
                                }), contentAlignment = Alignment.Center) {
                                if (loadingField == field || actions.busy) DeliveryLoadingMark(size = 16, color = chatTertiary())
                                else Text(w("加载更多"), fontSize = 12.sp, fontWeight = FontWeight.Medium, color = chatTertiary())
                            }
                        }
                        textIndex += if (hasMore) 3 else 2
                    }
                    items(result?.rows("images").orEmpty()) { image -> Attachment(session.id, image, image.optLong("seq"), model) }
                }
                "changes" -> items(matching, key = { it.index }) { (index, file) ->
                    Surface(onClick = { model.navigate(Route("diff", file.optString("display"),
                        params = json("id" to (route.params.nullableString("id") ?: session.id),
                            "seq" to route.params.getLong("seq"), "index" to index))) }, color = MaterialTheme.colorScheme.surface) {
                        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 20.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                                Text(file.optString("display", file.optString("path")), fontSize = 14.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    FileChangeCounts(file.optInt("added"), file.optInt("deleted"))
                                }
                            }
                            Glyph(DuduGlyphs.right, size = 15, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                    HorizontalDivider(Modifier.padding(horizontal = 20.dp), thickness = .5.dp)
                }
                else -> result?.let { item { CodeBlock(it.toString(2), "JSON") } }
            }
        }
    }
}

@Composable
private fun ColumnScope.ReadStatus(loaded: Boolean) {
    if (!loaded) ListLoading(Modifier.weight(1f).fillMaxWidth())
}

@Composable
fun ActivityScreen(route: Route, state: UiState, model: DuduViewModel) {
    val actions = rememberActions()
    val stopping = rememberActions()
    val session = state.session ?: return
    val jobs = route.target == "jobs"
    val jobId = route.params.nullableString("jobId")
    val method = if (jobs) "session.jobs" else "session.team"
    val parameters = if (jobs) json("id" to session.id) else session.teamParameters()
    var result by remember(state.computerId, session.id, jobs, jobId) {
        mutableStateOf((if (jobId == null) model.lastActivity(method, parameters) else null) ?: json())
    }
    val locale = appLocale()
    var expandedTaskId by remember(state.computerId, session.id) { mutableStateOf<String?>(null) }
    val subagents = result.rows("members").subagentMembers(session.id)
    val sharedTasks = result.rows("tasks")
    var contentHeight by remember { mutableIntStateOf(300) }
    val jobRows = result.rows("jobs").sortedWith(compareByDescending<JSONObject> { it.isLiveJob() }
        .thenBy { if (it.isLiveJob()) it.optLong("startedAt")
        else -it.optLong("finishedAt", it.optLong("startedAt")) })
    // Only what is going on is listed; the rest is folded until it is tapped (owner, 2026-12-23: 「不活跃的应该折叠起来」).
    val liveJobs = jobRows.filter { it.isLiveJob() }
    val endedJobs = jobRows.filterNot { it.isLiveJob() }
    val sheetFolds = LocalSheetFolds.current ?: remember { mutableStateOf(emptySet<String>()) }
    var folds by sheetFolds
    fun fold(name: String) { folds = if (name in folds) folds - name else folds + name }
    val endedOpen = "ended" in folds
    val resize = LocalSheetHeight.current
    LaunchedEffect(result, contentHeight, jobId, endedOpen) {
        val height = if (jobs) 118 + liveJobs.size * 58 + (if (endedJobs.isEmpty()) 0 else if (liveJobs.isEmpty()) 52 else 66) +
            (if (endedOpen) 10 + endedJobs.size * 58 else 0) else 106 + contentHeight
        resize(if (jobId != null) 600 else height.coerceIn(if (jobs) 248 else 200, 600))
    }
    suspend fun read() {
        result = if (jobId != null) model.read("session.job.output", json("id" to session.id, "jobId" to jobId))
        else model.readActivity(method, parameters)
    }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(actions.revision, session.watchId, state.connected, model.connectionRevision, route.target, jobId, lifecycle) {
        if (!state.connected) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            actions.error = null
            while (actions.error == null) {
                if (!actions.busy) {
                    actions.busy = true
                    try {
                        read()
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: Exception) {
                        val code = (error as? ApiFailure)?.code ?: "CONNECTION_FAILED"
                        DuduLog.failure("session.activity.read.fail", error)
                        if (!isConnectionProblem(code)) actions.error = code
                    } finally {
                        actions.busy = false
                    }
                }
                if (jobId != null && result.optJSONObject("job")?.isLiveJob() == false) break
                delay(3000)
            }
        }
    }
    // A job that runs counts its time every second while the page is in front, as the iPhone's `TimelineView(.periodic(by: 1))`; the list itself is read every 3 s.
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    val live = subagents.any { it.subagentRunning() } || jobRows.any { it.isLiveJob() } ||
        result.optJSONObject("job")?.isLiveJob() == true
    LaunchedEffect(live, lifecycle) {
        if (!live) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) { now = System.currentTimeMillis(); delay(1000) }
        }
    }
    fun open(member: JSONObject, title: String) {
        model.openSession(member.getString("id"), title,
            subagent = member.optJSONObject("session")?.optJSONObject("subagent"))
    }
    val subagentTitle = w("子智能体")
    Page(if (jobs) w("后台任务") else subagentTitle, model::backRoute,
        count = subagents.count { it.subagentRunning() }.takeIf { !jobs && it > 0 },
        nested = jobId != null) {
        if (!jobs) {
            if (actions.error == null || result.has("members")) SubagentsContent(
                members = subagents, tasks = sharedTasks,
                loaded = result.optJSONArray("members") != null, now = now,
                folds = folds, fold = ::fold, expandedTaskId = expandedTaskId,
                expand = { expandedTaskId = if (expandedTaskId == it) null else it },
                open = { member ->
                    open(member, member.nullableString("name")?.trim()?.takeIf(String::isNotEmpty) ?: subagentTitle)
                },
                measured = { contentHeight = it },
            )
        } else LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(start = 20.dp, end = 20.dp, bottom = 24.dp)) {
            val loaded = result.has(if (jobId != null) "job" else "jobs")
            if (!loaded) item {
                ListLoading(Modifier.fillParentMaxSize())
            }
            if (jobId != null && loaded) {
                val job = result.optJSONObject("job")
                item {
                    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(22.dp)) {
                        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            Text(job?.optString("title").orEmpty(), fontSize = 21.sp, fontWeight = FontWeight.SemiBold)
                            if (job != null) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                ActivityMark(job.optString("status"), 15)
                                Text("${jobStatus(job.optString("status"))} · ${jobElapsed(job, now)}", fontSize = 13.sp,
                                    color = chatSecondary(), style = LocalTextStyle.current.copy(fontFeatureSettings = "tnum"))
                            }
                        }
                        job?.optLong("startedAt")?.takeIf { it > 0 }?.let { started ->
                            InsetCard {
                                Line(w("开始时间"), trailing = { Text(java.text.DateFormat.getDateTimeInstance(
                                    java.text.DateFormat.MEDIUM, java.text.DateFormat.SHORT, locale).format(java.util.Date(started)),
                                    fontSize = 15.sp, color = MaterialTheme.colorScheme.onSurfaceVariant) }, minHeight = 52)
                            }
                        }
                        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            Text(w("输出"), Modifier.padding(start = 16.dp), fontSize = 13.sp,
                                fontWeight = FontWeight.Medium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            InsetCard {
                                SelectionContainer { Text(result.optString("text").ifEmpty { "—" },
                                    Modifier.fillMaxWidth().heightIn(min = 120.dp).horizontalScroll(rememberScrollState()).padding(16.dp),
                                    fontFamily = FontFamily.Monospace, fontSize = 13.sp, softWrap = false) }
                            }
                        }
                        if (job?.optString("status") in listOf("running", "stopping")) InsetCard {
                            Surface(onClick = { stopping.run {
                                try {
                                    model.request("session.job.stop", json("id" to session.id, "jobId" to jobId))
                                } catch (error: Exception) {
                                    if (error is CancellationException) throw error
                                    DuduLog.failure("session.job.stop.fail", error)
                                    model.toast(word("停止失败，请重试。"), ToastKind.Error)
                                } finally {
                                    actions.refresh()
                                }
                            } }, enabled = !stopping.busy && !actions.busy && job?.optString("status") != "stopping", color = MaterialTheme.colorScheme.surface) {
                                Row(Modifier.fillMaxWidth().heightIn(min = 52.dp), verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally)) {
                                    if (stopping.busy) RunningMark(14, color = chatSecondary())
                                    else Glyph(DuduGlyphs.jobStop, size = 14, tint = MaterialTheme.colorScheme.error)
                                    Text(w("停止"), fontSize = 16.sp, fontWeight = FontWeight.Medium, color = MaterialTheme.colorScheme.error)
                                }
                            }
                        }
                    }
                }
            } else if (jobs && loaded) {
                if (jobRows.isEmpty() && result.has("jobs")) item {
                    Column(Modifier.fillMaxWidth().heightIn(min = 160.dp), horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(20.dp, Alignment.CenterVertically)) {
                        Glyph(DuduGlyphs.stateWorking, size = 26, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                        Text(w("暂无后台任务"), fontSize = 15.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
                fun jobItems(rows: List<JSONObject>) = items(rows, key = { it.getString("id") }) { job ->
                    GroupRow(job === rows.first(), job === rows.last(), inset = 0) {
                        ActivityRow(job.optString("title"), { model.navigate(Route("activity", target = "jobs",
                            params = json("jobId" to job.getString("id")))) }, leading = { ActivityMark(job.optString("status")) }) {
                            // Only a job that did not simply finish says its state in words; the others show how long they ran (the iPhone's `trailingText`).
                            val status = job.optString("status")
                            val finishedWell = status in listOf("running", "stopping", "completed")
                            Text((if (finishedWell) "" else "${jobStatus(status)} · ") + jobElapsed(job, now),
                                fontSize = 13.sp, color = if (finishedWell || status == "killed") chatSecondary() else chatError(),
                                maxLines = 1, style = LocalTextStyle.current.copy(fontFeatureSettings = "tnum"))
                        }
                    }
                }
                jobItems(liveJobs)
                if (endedJobs.isNotEmpty()) item {
                    SheetFoldRow(w("已结束"), DuduGlyphs.check, endedJobs.size, endedOpen,
                        Modifier.padding(top = if (liveJobs.isEmpty()) 0.dp else 14.dp, bottom = if (endedOpen) 10.dp else 0.dp)) { fold("ended") }
                }
                if (endedOpen) jobItems(endedJobs)
            }
        }
    }
}

@Composable
private fun SubagentsContent(
    members: List<JSONObject>, tasks: List<JSONObject>, loaded: Boolean, now: Long,
    folds: Set<String>, fold: (String) -> Unit, expandedTaskId: String?, expand: (String) -> Unit, open: (JSONObject) -> Unit, measured: (Int) -> Unit,
) {
    val density = LocalDensity.current
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp)) {
        Column(Modifier.fillMaxWidth().onSizeChanged {
            measured(with(density) { it.height.toDp().value.toInt() })
        }) {
            val current = members.filter { it.subagentCurrent() }
            // The computer lists the first started first; of the ended ones the latest are looked for.
            val ended = members.filterNot { it.subagentCurrent() }.asReversed()
            if (!loaded) ActivityLoadingCard()
            else if (members.isEmpty()) ActivityEmptyCard(w("暂无子智能体"))
            if (current.isNotEmpty()) MembersCard(current, now, open)
            Folded(w("已结束"), DuduGlyphs.check, ended.size, first = current.isEmpty(), open = "ended" in folds, toggle = { fold("ended") }) {
                MembersCard(ended, now, open)
            }
            Row(Modifier.padding(start = 16.dp, top = 25.dp, bottom = 18.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Glyph(DuduGlyphs.listTodo, size = 18, tint = chatTertiary())
                Text(w("共享任务"), fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            }
            val running = tasks.filter { it.optString("status") == "in_progress" }
            val completed = tasks.filter { it.optString("status") == "completed" }
            val pending = tasks - running.toSet() - completed.toSet()
            if (!loaded) ActivityLoadingCard()
            else if (tasks.isEmpty()) ActivityEmptyCard(w("暂无共享任务"))
            if (running.isNotEmpty()) SharedTasksCard(running, expandedTaskId, expand)
            Folded(w("待处理"), DuduGlyphs.stateIdle, pending.size, first = running.isEmpty(), open = "pending" in folds, toggle = { fold("pending") }) {
                SharedTasksCard(pending, expandedTaskId, expand)
            }
            Folded(w("已完成"), DuduGlyphs.check, completed.size, first = running.isEmpty() && pending.isEmpty(), open = "completed" in folds,
                toggle = { fold("completed") }) { SharedTasksCard(completed, expandedTaskId, expand) }
        }
        Spacer(Modifier.height(24.dp))
    }
}

/** Rows that are not going on: one row under what is, opening their card below it. */
@Composable
private fun Folded(title: String, icon: Int, count: Int, first: Boolean, open: Boolean, toggle: () -> Unit, rows: @Composable () -> Unit) {
    if (count == 0) return
    SheetFoldRow(title, icon, count, open, Modifier.padding(top = if (first) 0.dp else 14.dp), toggle)
    if (open) {
        Spacer(Modifier.height(10.dp))
        rows()
    }
}

@Composable
private fun MembersCard(rows: List<JSONObject>, now: Long, open: (JSONObject) -> Unit) = InsetCard {
    rows.forEachIndexed { index, member ->
        if (index > 0) HorizontalDivider(Modifier.padding(start = 48.dp, end = 16.dp),
            thickness = .5.dp, color = chatBorder())
        val title = member.nullableString("name")?.trim()?.takeIf(String::isNotEmpty) ?: w("子智能体")
        Surface(onClick = { open(member) }, enabled = member.optBoolean("canOpen"),
            color = MaterialTheme.colorScheme.surface) {
            Row(Modifier.fillMaxWidth().heightIn(min = 58.dp).padding(horizontal = 16.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                SubagentMark(member.subagentRunning(), member.subagentCompleted())
                Text(title, Modifier.weight(1f), fontSize = 16.sp, fontWeight = FontWeight.Medium,
                    maxLines = 2, overflow = TextOverflow.Ellipsis)
                member.subagentElapsed(now)?.let { elapsed ->
                    Text(subagentDuration(elapsed), fontSize = 12.sp, color = chatTertiary(), maxLines = 1,
                        style = LocalTextStyle.current.copy(fontFeatureSettings = "tnum"))
                }
                if (member.optBoolean("canOpen")) Glyph(DuduGlyphs.right, size = 14, tint = chatTertiary())
            }
        }
    }
}

@Composable
private fun SharedTasksCard(rows: List<JSONObject>, expandedTaskId: String?, expand: (String) -> Unit) = InsetCard {
    rows.forEachIndexed { index, task ->
        if (index > 0) HorizontalDivider(Modifier.padding(start = 48.dp, end = 16.dp),
            thickness = .5.dp, color = chatBorder())
        val expanded = task.optString("id") == expandedTaskId
        Surface(onClick = { expand(task.getString("id")) }, color = MaterialTheme.colorScheme.surface) {
            Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 16.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                SubagentMark(task.optString("status") == "in_progress", task.optString("status") == "completed",
                    blocked = task.sharedTaskBlocked())
                Text(task.optString("subject"), Modifier.weight(1f), fontSize = 16.sp, fontWeight = FontWeight.Medium,
                    maxLines = 2, overflow = TextOverflow.Ellipsis)
                Glyph(if (expanded) DuduGlyphs.up else DuduGlyphs.down, size = 16, tint = chatTertiary())
            }
        }
        if (expanded) Column(Modifier.padding(start = 48.dp, end = 16.dp, top = 4.dp, bottom = 22.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(w("负责人"), fontSize = 12.sp, color = chatTertiary())
                Text(task.nullableString("ownerName") ?: task.nullableString("ownerId") ?: w("未分配"),
                    fontSize = 13.sp, color = chatSecondary())
            }
            task.nullableString("description")?.takeIf(String::isNotEmpty)?.let {
                Text(it, fontSize = 14.sp, color = chatSecondary())
            }
        }
    }
}

@Composable
private fun ActivityEmptyCard(title: String) {
    InsetCard {
        Box(Modifier.fillMaxWidth().heightIn(min = 58.dp), contentAlignment = Alignment.Center) {
            Text(title, fontSize = 15.sp, color = chatTertiary())
        }
    }
}

@Composable
private fun ActivityLoadingCard() {
    InsetCard {
        Box(Modifier.fillMaxWidth().height(116.dp), contentAlignment = Alignment.Center) {
            RunningMark(20, color = chatTertiary())
        }
    }
}

@Composable
private fun SubagentMark(running: Boolean, completed: Boolean, blocked: Boolean = false) {
    Box(Modifier.size(20.dp), contentAlignment = Alignment.Center) {
        if (running) RunningMark(14, color = chatSecondary())
        else Canvas(Modifier.size(6.dp)) {
            drawCircle(if (completed) Color(0xFF22C55E) else if (blocked) Color(0xFFF59E0B) else Color(0xFF9CA3AF))
        }
    }
}

@Composable
private fun subagentDuration(milliseconds: Long): String {
    val seconds = (milliseconds / 1000).coerceAtLeast(0)
    return (if (seconds >= 3600) w("{0}小时").replace("{0}", (seconds / 3600).toString()) else "") +
        (if (seconds >= 60) w("{0}分").replace("{0}", (seconds % 3600 / 60).toString()) else "") +
        w("{0}秒").replace("{0}", (seconds % 60).toString())
}

@Composable
private fun ActivityRow(title: String, action: () -> Unit, enabled: Boolean = true, subtitle: String? = null,
    leading: (@Composable () -> Unit)? = null, trailing: @Composable () -> Unit = {}) {
    Surface(onClick = action, enabled = enabled, color = MaterialTheme.colorScheme.surface) {
        Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = 16.dp, vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            leading?.let { Box(Modifier.size(20.dp), contentAlignment = Alignment.Center) { it() } }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(title, fontSize = 16.sp, fontWeight = FontWeight.Medium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                subtitle?.let {
                    Text(it, fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1,
                        overflow = TextOverflow.Ellipsis)
                }
            }
            trailing()
        }
    }
}

/** How long a job ran, or has run until `now`, in the iPhone's words (`SessionBackgroundJob.elapsed`): 1小时2分, 5分13秒, 42秒. */
@Composable
private fun jobElapsed(job: JSONObject, now: Long): String {
    val end = job.optLong("finishedAt").takeIf { it > 0 } ?: now
    val seconds = ((end - job.optLong("startedAt", end)) / 1000).coerceAtLeast(0)
    return when {
        seconds >= 3600 -> w("{0}小时{1}分").replace("{0}", (seconds / 3600).toString()).replace("{1}", (seconds % 3600 / 60).toString())
        seconds >= 60 -> w("{0}分{1}秒").replace("{0}", (seconds / 60).toString()).replace("{1}", (seconds % 60).toString())
        else -> w("{0}秒").replace("{0}", seconds.toString())
    }
}

/** A job's state in the iPhone's words (`SessionBackgroundJob.statusText`). */
@Composable
private fun jobStatus(value: String) = when (value) {
    "running", "stopping" -> w("运行中")
    "completed" -> w("已完成")
    "killed" -> w("已停止")
    else -> w("失败")
}

@Composable
private fun ActivityMark(state: String, size: Int = 18) {
    when (state) {
        "working", "running", "stopping" -> RunningMark(size)
        "completed" -> Glyph(DuduGlyphs.check, size = size, tint = MaterialTheme.colorScheme.onSurfaceVariant)
        "failed" -> Glyph(DuduGlyphs.stateFailed, size = size, tint = MaterialTheme.colorScheme.error)
        "blocked" -> Glyph(DuduGlyphs.stateBlocked, size = size)
        else -> Glyph(DuduGlyphs.stateIdle, size = size, tint = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}
