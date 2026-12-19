@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package app.dudu.android.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.dudu.android.R
import app.dudu.android.data.BoardDisplayProperties

@Composable
internal fun BoardDisplaySheet(properties: BoardDisplayProperties, close: () -> Unit,
    project: (Boolean) -> Unit, priority: (Boolean) -> Unit, reset: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val background = if (isSystemInDarkTheme()) colors.surfaceContainer else Color(0xFFF7F7F8)
    DuduSheet(close, containerColor = background, cornerRadius = 31.dp) {
        CenterAlignedTopAppBar(
            title = { Text(w("属性"), fontSize = 16.sp, fontWeight = FontWeight.SemiBold) },
            expandedHeight = 52.dp,
            windowInsets = WindowInsets(0),
            colors = TopAppBarDefaults.topAppBarColors(containerColor = background),
            navigationIcon = {
                FilledTonalButton(reset, Modifier.padding(start = 16.dp).height(36.dp).widthIn(min = 62.dp),
                    enabled = properties != BoardDisplayProperties(),
                    colors = ButtonDefaults.filledTonalButtonColors(containerColor = colors.surface),
                    contentPadding = PaddingValues(horizontal = 12.dp)) {
                    Text(w("重置"), fontSize = 15.sp)
                }
            },
            actions = {
                IconButton(close, Modifier.testTag("close-sheet")) {
                    BarGlyph(DuduGlyphs.check, stringResource(R.string.close))
                }
            },
        )
        Column(Modifier.padding(bottom = 24.dp)) {
            FilterCardRow(0, 1) {
                PropertySwitch(w("项目"), properties.project, project) {
                    Glyph(DuduGlyphs.issueProject, size = 18, tint = colors.onSurfaceVariant)
                }
            }
            FilterCardRow(1, 1) {
                PropertySwitch(w("优先级"), properties.priority, priority) {
                    IssuePriorityMark("high")
                }
            }
        }
    }
}

@Composable
private fun PropertySwitch(title: String, checked: Boolean, change: (Boolean) -> Unit, icon: @Composable () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().height(48.dp)
        .toggleable(checked, role = Role.Switch, onValueChange = change).padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(18.dp), contentAlignment = Alignment.Center) { icon() }
        Spacer(Modifier.width(12.dp))
        Text(title, Modifier.weight(1f), fontSize = 16.sp)
        Switch(checked, onCheckedChange = null, modifier = Modifier.requiredSize(52.dp, 32.dp).scale(0.8f),
            colors = SwitchDefaults.colors(
                checkedThumbColor = Color.White, checkedTrackColor = colors.onSurface,
                uncheckedThumbColor = Color.White,
                uncheckedTrackColor = if (isSystemInDarkTheme()) colors.outlineVariant else Color(0xFFDEDEE3),
                uncheckedBorderColor = Color.Transparent))
    }
}
