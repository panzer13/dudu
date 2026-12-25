@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package app.dudu.android.ui

import androidx.compose.foundation.clickable
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.dudu.android.*
import app.dudu.android.data.*
import org.json.JSONArray
import org.json.JSONObject

/**
 * 转发: where a collected record, or the chosen records, can go (owner, 2026-11-18, the inbox redesign; the drawings are `.local/designs/inbox-forward-android-2026-11-18/`): the conversations of the
 * open issues that have a session, the one touched last first, in one white card (a 48 dp tile in the colour of the title, "REF title", the Agent's logo); the box finds one by its number or its words.
 * One conversation only (owner: "我们的转发不需要多选"). A tap asks once more, in the iPhone's card over the list (`ForwardPickerSheet.confirmation`: 转发给, the conversation, what goes on grey, 取消 and
 * a black 转发); 转发 sends the records as a message to the conversation, says 已转发到 {ref} and closes the sheet, 取消 or a tap beside the card puts it away, and a failure stays in the card as
 * 更改没能保存. The list says 没有事项 when no issue has a conversation, 没有找到事项 when the words find none, and 事项没能加载 when it could not be read.
 */
@Composable
fun ForwardPicker(model: DuduViewModel, records: List<JSONObject>, dismiss: () -> Unit, forwarded: () -> Unit) {
    val scope = rememberCoroutineScope()
    val computer = remember { model.state.value.computerId }
    var issues by remember { mutableStateOf<List<JSONObject>?>(null) }
    var supportsNote by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var query by remember { mutableStateOf("") }
    var chosen by remember { mutableStateOf<JSONObject?>(null) }
    var note by remember { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    var sendFailed by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        try {
            val answer = model.request("issue.pick", json("withSession" to true))
            issues = answer.rows("items").distinctBy { it.getLong("id") }
            supportsNote = answer.optBoolean("forwardNote")
        }
        catch (error: Exception) {
            if (error is CancellationException) throw error
            DuduLog.failure("issue.pick.fail", error)
            failed = true
        }
    }
    val all = issues
    val words = query.trim()
    val shown = all.orEmpty().filter { it.matchesIssue(words) }
    DuduSheet(dismiss, canDismiss = chosen == null) {
        val focus = LocalFocusManager.current
        fun cancel() {
            if (sending) return
            focus.clearFocus()
            chosen = null
        }
        fun send(issue: JSONObject) {
            if (sending) return
            if (computer != model.state.value.computerId) { dismiss(); return }
            val message = note.trim()
            val method = if (message.isEmpty()) "inbox.share" else "inbox.forward"
            val params = json("ids" to JSONArray(records.map { it.getLong("id") }), "issue" to issue.getLong("id"))
            if (message.isEmpty()) params.put("to", "session") else params.put("note", message)
            focus.clearFocus()
            sending = true
            sendFailed = false
            val ref = issue.nullableString("ref") ?: "#${issue.optLong("id")}"
            scope.launch {
                try {
                    model.request(method, params)
                } catch (_: CancellationException) {
                    currentCoroutineContext().ensureActive()
                    if (computer != model.state.value.computerId) dismiss() else sendFailed = true
                    return@launch
                } catch (error: Exception) {
                    DuduLog.failure("inbox.share.fail", error)
                    sendFailed = true
                    return@launch
                } finally {
                    sending = false
                }
                model.toast(word("已转发到 {0}"), ToastKind.Success, args = listOf(ref))
                chosen = null
                forwarded()
                dismiss()
            }
        }
        Box(Modifier.fillMaxWidth().height(760.dp)) {
            Page(w("转发"), dismiss) {
                Box(Modifier.padding(start = 16.dp, end = 16.dp, top = 2.dp)) {
                    SearchField(query, w("搜索"), tag = "forward-search", prominent = true) { query = it }
                }
                if (all == null && !failed) ListLoading(Modifier.fillMaxSize())
                else LazyColumn(Modifier.fillMaxSize().testTag("forward-list"), contentPadding = PaddingValues(bottom = 24.dp)) {
                    if (shown.isEmpty()) item {
                        Box(Modifier.fillMaxWidth().heightIn(min = 160.dp), contentAlignment = Alignment.Center) {
                            when {
                                all != null -> Text(if (all.isEmpty()) w("没有事项") else w("没有找到事项"), fontSize = 15.sp,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                                failed -> ListFailure(w("事项没能加载"))
                                else -> ListLoading()
                            }
                        }
                    }
                    if (shown.isNotEmpty()) item { Section(w("最近会话")) }
                    itemsIndexed(shown, key = { _, issue -> issue.getLong("id") }) { index, issue ->
                        GroupRow(index == 0, index == shown.lastIndex, inset = 16, dividerStart = 74, dividerEnd = 14) {
                            ForwardRow(issue, words) {
                                focus.clearFocus()
                                note = ""
                                sendFailed = false
                                chosen = issue
                            }
                        }
                    }
                }
            }
            chosen?.let { issue ->
                BackHandler { cancel() }
                BoxWithConstraints(Modifier.matchParentSize().background(Color.Black.copy(alpha = .32f)),
                    contentAlignment = Alignment.Center) {
                    Box(Modifier.matchParentSize().clickable(interactionSource = null, indication = null, onClick = ::cancel))
                    val compact = maxHeight < 300.dp
                    ForwardConfirmation(
                        issue, records, note.takeIf { supportsNote }, { note = it }, sending, sendFailed, compact,
                        modifier = Modifier.heightIn(max = (maxHeight - if (compact) 12.dp else 32.dp).coerceAtLeast(0.dp))
                            .widthIn(max = (maxWidth - 32.dp).coerceAtLeast(0.dp)),
                        cancel = ::cancel, forward = { send(issue) },
                    )
                }
            }
        }
    }
}

/**
 * The card that asks once more, the iPhone's: 321 dp wide, white with 28 dp corners and a soft shadow, 24 dp inside; 转发给 (13 sp, muted), the conversation (a 40 dp tile and "REF title" in 16 sp
 * medium) 6 dp under it, what goes 18 dp lower on grey, then the optional note. The body scrolls when the keyboard leaves little room; the two 46 dp buttons stay outside it.
 */
@Composable
private fun ForwardConfirmation(
    issue: JSONObject, records: List<JSONObject>, note: String?, onNoteChange: (String) -> Unit,
    sending: Boolean, failed: Boolean, compact: Boolean, modifier: Modifier, cancel: () -> Unit, forward: () -> Unit,
) {
    val shape = RoundedCornerShape(28.dp)
    val ink = MaterialTheme.colorScheme.onSurface
    Column(modifier.width(321.dp).shadow(14.dp, shape, ambientColor = Color.Black.copy(alpha = .13f), spotColor = Color.Black.copy(alpha = .13f))
        .background(MaterialTheme.colorScheme.surface, shape).clickable(interactionSource = null, indication = null) {}
        .padding(horizontal = 24.dp, vertical = if (compact) 12.dp else 24.dp).testTag("forward-card")) {
        Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState())) {
            Text(w("转发给"), fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Row(Modifier.padding(top = 6.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                TitleTile(issue.optString("title"), 40)
                ForwardTitle(issue, Modifier.weight(1f), weight = FontWeight.Medium)
            }
            ForwardPreview(records, Modifier.padding(top = 18.dp))
            if (note != null) ForwardNoteField(note, enabled = !sending, changed = onNoteChange)
            if (failed) Text(w("更改没能保存"), Modifier.padding(top = 12.dp).testTag("forward-failed"), fontSize = 13.sp, color = Color(0xFFEC1313))
        }
        Row(Modifier.padding(top = if (failed || compact) 14.dp else 30.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Box(Modifier.weight(1f).height(46.dp).duduGlass(CircleShape, glass()).clip(CircleShape)
                .clickable(enabled = !sending, role = Role.Button, onClick = cancel).testTag("forward-cancel"), contentAlignment = Alignment.Center) {
                Text(w("取消"), fontSize = 16.sp, fontWeight = FontWeight.Medium, color = ink.copy(alpha = if (sending) .38f else 1f))
            }
            Box(Modifier.weight(1f).height(46.dp).background(ink, CircleShape).clip(CircleShape)
                .clickable(enabled = !sending, role = Role.Button, onClick = forward).testTag("forward-confirm"), contentAlignment = Alignment.Center) {
                if (sending) DeliveryLoadingMark(modifier = Modifier.size(20.dp), color = MaterialTheme.colorScheme.surface)
                else Text(w("转发"), fontSize = 16.sp, fontWeight = FontWeight.Medium, color = MaterialTheme.colorScheme.surface)
            }
        }
    }
}

@Composable
private fun ForwardNoteField(note: String, enabled: Boolean, changed: (String) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val label = w("留言")
    val shape = RoundedCornerShape(13.dp)
    val type = MaterialTheme.typography.bodyLarge.copy(fontSize = 16.sp, lineHeight = 22.sp, color = colors.onSurface)
    var focused by remember { mutableStateOf(false) }
    BasicTextField(note, changed, enabled = enabled, minLines = 1, maxLines = 4, textStyle = type,
        cursorBrush = SolidColor(DuduStyle.blue),
        modifier = Modifier.fillMaxWidth().padding(top = 12.dp).onFocusChanged { focused = it.isFocused }
            .semantics { contentDescription = label }.testTag("forward-note"),
        decorationBox = { inner ->
            Box(Modifier.fillMaxWidth().heightIn(min = 48.dp).background(colors.surface, shape)
                .border(1.dp, if (focused) DuduStyle.blue else colors.onSurface.copy(alpha = .16f), shape)
                .padding(horizontal = 14.dp, vertical = 13.dp)) {
                if (note.isEmpty()) Text(label, color = colors.onSurfaceVariant, style = type)
                inner()
            }
        },
    )
}

/** A conversation as the home list draws it: its tile, "REF title" in one line, the Agent's logo at the right. */
@Composable
private fun ForwardRow(issue: JSONObject, words: String, choose: () -> Unit) {
    Row(Modifier.fillMaxWidth().height(66.dp).testTag("forward-${issue.getLong("id")}").clickable(onClick = choose)
        .padding(horizontal = 14.dp), verticalAlignment = Alignment.CenterVertically) {
        TitleTile(issue.optString("title"), 48)
        Spacer(Modifier.width(12.dp))
        ForwardTitle(issue, Modifier.weight(1f), words)
        Spacer(Modifier.width(12.dp))
        AgentLogo(issue.nullableString("agent"), 16)
    }
}

@Composable
private fun ForwardTitle(issue: JSONObject, modifier: Modifier, words: String = "", weight: FontWeight? = null) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        issue.nullableString("ref")?.let { Text(highlighted(it, words), fontSize = 16.sp, fontWeight = weight, maxLines = 1) }
        BoardConversationTitle(issue.optString("title"), issue.optJSONObject("parent")?.nullableString("title"),
            16.sp, 22.sp, Modifier.weight(1f), words, weight)
    }
}

/** "r221 · who · where": the number of a record, who it is from and which collector brought it (what the forward card's preview says under the title). */
private fun recordByLine(record: JSONObject) = listOfNotNull(record.nullableString("ref"), record.nullableString("from"),
    record.nullableString("connectorName")).joinToString(" · ")

/** What goes, as the list shows it, on grey (16 dp corners, 14 dp inside): the title of the record (15 sp medium, two lines), and its number, who and where (12 sp, muted); for several, the first one's title and how many are chosen. */
@Composable
private fun ForwardPreview(records: List<JSONObject>, modifier: Modifier = Modifier) {
    val first = records.firstOrNull()
    val grey = if (androidx.compose.foundation.isSystemInDarkTheme()) MaterialTheme.colorScheme.surfaceContainerHighest else DuduStyle.selected
    Column(modifier.fillMaxWidth().background(grey, RoundedCornerShape(16.dp)).padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(first?.optString("title").orEmpty(), fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium,
            maxLines = 2, overflow = TextOverflow.Ellipsis)
        Text(if (records.size == 1 && first != null) recordByLine(first) else w("已选 {0} 条").replace("{0}", records.size.toString()),
            fontSize = 12.sp, lineHeight = 16.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}
