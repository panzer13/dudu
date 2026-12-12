@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package app.dudu.android.ui

import android.content.ClipData
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.dudu.android.*
import app.dudu.android.data.*

/** The settings' own row of a card: the glyph in a 28 dp column, the 15 medium title, what the row ends with (the iPhone's settings rows, 58 dp at least). */
@Composable
internal fun SettingsCardRow(glyph: Int, title: String, glyphSize: Int = 22, enabled: Boolean = true, tag: String = "",
    titleColor: Color = MaterialTheme.colorScheme.onSurface, leading: (@Composable () -> Unit)? = null,
    trailing: @Composable RowScope.() -> Unit = {}, action: (() -> Unit)? = null) {
    Row(Modifier.fillMaxWidth().heightIn(min = 58.dp).testTag(tag)
        .then(if (action != null) Modifier.clickable(enabled = enabled, onClick = action) else Modifier)
        .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Box(Modifier.width(28.dp), contentAlignment = Alignment.Center) { if (leading != null) leading() else Glyph(glyph, size = glyphSize) }
        Text(title, Modifier.weight(1f), fontSize = 15.sp, fontWeight = FontWeight.Medium, color = titleColor, maxLines = 1,
            overflow = TextOverflow.Ellipsis)
        trailing()
    }
}

/**
 * The saved computers, the iPhone's `ComputerListView`: a card of rows (the computer, its name, its address or 已连接 · {address}, a check for the one in use, its connection details), a
 * left swipe deletes one, and under the card 重新连接 for the computer in use. A tap on another computer switches to it; on the one in use it only closes the list.
 */
@Composable
fun ComputerList(state: UiState, model: DuduViewModel, selected: () -> Unit = model::dismissPanel) {
    var revealed by remember { mutableStateOf<String?>(null) }
    InsetCard {
        state.computers.forEachIndexed { index, computer ->
            val endpoint = remember(computer.link) { runCatching { Endpoint.parse(computer.link) }.getOrNull() }
            SwipeMenuRow(listOf(RowSwipeAction(w("删除"), DuduGlyphs.trash, SwipeColors.delete) {
                revealed = null
                DuduLog.record("computer.remove")
                model.forgetComputer(computer.id)
            }), enabled = !state.connectionInFlight, revealed = revealed == computer.id,
                onReveal = { revealed = if (it) computer.id else null }) { closeSwipe ->
            Surface(color = MaterialTheme.colorScheme.surface) {
            Row(Modifier.fillMaxWidth().heightIn(min = 66.dp).testTag("computer-row-${computer.id}")
                .clickable(enabled = !state.connectionInFlight) {
                    if (!closeSwipe()) {
                        if (state.computerId != computer.id) { DuduLog.record("computer.switch"); model.selectComputer(computer.id) }
                        selected()
                    }
                }
                .padding(start = 20.dp, end = 8.dp, top = 12.dp, bottom = 12.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Box(Modifier.width(28.dp), contentAlignment = Alignment.Center) { Glyph(DuduGlyphs.computer, size = 22) }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    Text(computer.name, fontSize = 15.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    // The address in use without its scheme (the iPhone's `shortAddress`); a Relay route is only ever called Relay.
                    val address = endpoint?.displayAddress.orEmpty()
                    Text(if (state.computerId == computer.id && state.connected) w("已连接 · {0}").replace("{0}", address) else address,
                        color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                }
                if (state.computerId == computer.id) Glyph(DuduGlyphs.check, size = 20)
                Box(Modifier.size(44.dp).clickable(enabled = !state.connectionInFlight) {
                    revealed = null; model.navigate(Route("computer", computer.name, computer.id))
                }.testTag("computer-menu-${computer.id}"), contentAlignment = Alignment.Center) {
                    Glyph(DuduGlyphs.info, w("{0} 的连接详情").replace("{0}", computer.name), 20)
                }
            }
            }
            }
            if (index < state.computers.lastIndex) HorizontalDivider(Modifier.padding(start = 64.dp), thickness = 1.dp,
                color = MaterialTheme.colorScheme.outlineVariant)
        }
    }
    if (state.computerId.isNotEmpty()) {
        Spacer(Modifier.height(14.dp))
        InsetCard {
            ReconnectRow(state.connectionInFlight, tag = "computers-reconnect") { model.reconnect("computers") }
        }
    }
}

/** 重新连接 on a card of its own: the circular arrow, the words (正在连接… while it connects, with a spinner and no chevron), disabled until the attempt ends. */
@Composable
private fun ReconnectRow(connecting: Boolean, tag: String, enabled: Boolean = true, action: () -> Unit) {
    SettingsCardRow(DuduGlyphs.reconnect, if (connecting) w("正在连接…") else w("重新连接"), enabled = enabled && !connecting, tag = tag,
        leading = if (connecting) { {
            DeliveryLoadingMark(modifier = Modifier.size(16.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
        } } else null, action = action)
}

@Composable
internal fun AddComputerButton(model: DuduViewModel, enabled: Boolean = true) {
    IconButton(onClick = { model.navigate(Route("connect")) }, enabled = enabled,
        modifier = Modifier.size(44.dp).duduGlass(CircleShape, glass()).testTag("computers-add")) {
        Glyph(DuduGlyphs.plus, w("添加电脑"), 22)
    }
}

/** 电脑连接, a page pushed over the settings (the bottom bar hidden): the list, and + to add a computer. */
@Composable
fun ComputersScreen(state: UiState, model: DuduViewModel) {
    Page(w("电脑连接"), model::backRoute, nested = true, background = settingsCanvas(), top = {
        AddComputerButton(model, enabled = !state.connectionInFlight)
    }) {
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(start = 18.dp, end = 18.dp, top = 12.dp, bottom = 28.dp)) {
            ComputerList(state, model, model::backRoute)
        }
    }
}

/**
 * A computer's connection, the iPhone's `ComputerConnectionView`: 连接状态 (a dot, 已连接 · {address}, 正在连接… or 未连接), its read-only addresses synced from the computer (内网地址 / 公网地址,
 * 使用中 by the one in use, the address itself in monospace). Relay shows its copyable computer ID.
 */
@Composable
fun ComputerScreen(route: Route, state: UiState, model: DuduViewModel) {
    val saved = state.computers.find { it.id == route.target }
    val endpoint = remember(saved?.link) { saved?.let { runCatching { Endpoint.parse(it.link) }.getOrNull() } }
    val addresses = endpoint?.addresses.orEmpty()
    val active = state.computerId == saved?.id
    val connecting = active && state.connectionInFlight
    val connected = active && state.connected
    Page(saved?.name ?: route.title, model::backRoute, nested = true, background = settingsCanvas()) {
        if (saved != null) Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(start = 18.dp, end = 18.dp, top = 16.dp, bottom = 28.dp), verticalArrangement = Arrangement.spacedBy(22.dp)) {
            InsetCard {
                Row(Modifier.fillMaxWidth().padding(16.dp).testTag("computer-connection-state"), verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(w("连接状态"), Modifier.weight(1f), fontSize = 15.sp)
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        if (!connecting) Box(Modifier.size(6.dp).background(if (connected) Color(0xFF34C759) else MaterialTheme.colorScheme.onSurfaceVariant, CircleShape))
                        Text(when {
                            connected -> w("已连接 · {0}").replace("{0}", endpoint?.displayAddress.orEmpty())
                            connecting -> w("正在连接…")
                            else -> w("未连接")
                        }, fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
            if (addresses.isNotEmpty()) Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(w("连接地址"), Modifier.padding(start = 16.dp), fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                InsetCard {
                    Column(Modifier.padding(horizontal = 16.dp)) {
                        addresses.forEachIndexed { index, address ->
                            if (index > 0) HorizontalDivider(thickness = .5.dp, color = MaterialTheme.colorScheme.outlineVariant)
                            Column(Modifier.fillMaxWidth().padding(vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Text(when (address.kind) { ConnectionAddress.RELAY -> Relay.NAME; "lan" -> w("内网地址"); else -> w("公网地址") }, Modifier.weight(1f), fontSize = 15.sp)
                                    if (connected && address.origin == endpoint?.origin)
                                        Text(w("使用中"), Modifier.testTag("computer-address-in-use"), fontSize = 12.sp)
                                }
                                if (address.kind == ConnectionAddress.RELAY) {
                                    Relay.hostId(address.origin)?.let { RelayIdRow(it) }
                                } else SelectionContainer {
                                    Text(address.origin, fontSize = 11.sp, fontFamily = FontFamily.Monospace,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                            }
                        }
                    }
                }
            }
            InsetCard {
                ReconnectRow(connecting, tag = "computer-reconnect") {
                    if (active) model.reconnect("computer")
                    else { DuduLog.record("computer.switch"); model.selectComputer(saved.id) }
                }
            }
        }
    }
}

@Composable
private fun RelayIdRow(id: String) {
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    var copied by remember(id) { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) { delay(2_000); copied = false }
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(id, fontSize = 12.sp, fontFamily = FontFamily.Monospace, color = MaterialTheme.colorScheme.onSurfaceVariant)
        IconButton(onClick = {
            scope.launch {
                clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("", id)))
                copied = true
            }
        }, modifier = Modifier.size(36.dp, 28.dp)) {
            Glyph(if (copied) DuduGlyphs.check else DuduGlyphs.copy, w("复制"), 16, MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}
