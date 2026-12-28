package app.dudu.android.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.foundation.background
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.dudu.android.IssueDraft
import app.dudu.android.data.*

/** The creation sheet keeps model and effort choices together, as on iOS. */
@Composable
fun IssueCreationModelPicker(draft: IssueDraft, options: IssueModelOptions?, changed: (IssueModelSelection) -> Unit, dismiss: () -> Unit,
    finish: () -> Unit = dismiss) {
    var effortModelId by remember { mutableStateOf<String?>(null) }
    val models = options?.models.orEmpty()
    val current = models.find { it.id == effortModelId }
    fun back() { if (effortModelId != null) effortModelId = null else dismiss() }
    BackHandler(onBack = ::back)
    Column(Modifier.fillMaxWidth()) {
        Box(Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = 8.dp)) {
            IconButton(onClick = ::back, modifier = Modifier.align(Alignment.CenterStart)) { BarGlyph(DuduGlyphs.back, w("返回")) }
            Text(current?.name ?: w("模型"), Modifier.align(Alignment.Center).padding(horizontal = 48.dp),
                fontSize = 17.sp, fontWeight = FontWeight.SemiBold, maxLines = 1,
                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
        }
        IssueModelChoices(models, draft.selection, current, changed, openEfforts = { effortModelId = it }, finish = finish)
    }
}

/**
 * What the page of the models holds under its bar: the search and the models in their groups or, with `current`, that model's levels. A task may name no model: with `chooseDefault` a first card
 * holds 默认模型, chosen while `selection` is null.
 */
@Composable
internal fun ColumnScope.IssueModelChoices(models: List<IssueModelChoice>, selection: IssueModelSelection?, current: IssueModelChoice?,
    changed: (IssueModelSelection) -> Unit, openEfforts: (String) -> Unit, finish: () -> Unit, chooseDefault: (() -> Unit)? = null) {
    var query by remember { mutableStateOf("") }
    val shown = models.filter { "${it.name} ${it.group.orEmpty()} ${it.id}".contains(query, ignoreCase = true) }
    // The models in the groups the catalog gives them, in its order; one group needs no heading.
    val sections = shown.groupBy { it.group.orEmpty() }.toList()
    val chinese = LocalConfiguration.current.locales[0].language == "zh"
    val defaultName = w("默认模型")
    val showsDefault = chooseDefault != null && defaultName.contains(query, ignoreCase = true)
    if (current == null) Box(Modifier.padding(horizontal = 20.dp, vertical = 8.dp)) { SearchField(query, w("搜索")) { query = it } }
    key(current?.id) {
        Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(horizontal = 18.dp, vertical = 12.dp)) {
            if (current == null) {
                if (showsDefault) InsetCard(radius = 22) {
                    IssueChoiceRow(defaultName, selected = selection == null, tag = "model-default") { chooseDefault?.invoke() }
                }
                sections.forEachIndexed { sectionIndex, (group, rows) ->
                    if (sectionIndex > 0 || showsDefault) Spacer(Modifier.height(14.dp))
                    if (sections.size > 1) Text(group, Modifier.padding(start = 18.dp, bottom = 8.dp), fontSize = 13.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                    InsetCard(radius = 22) {
                        rows.forEachIndexed { index, item ->
                            IssueChoiceRow(item.name, selected = item.matches(selection),
                                badge = item.badge?.let { badge -> { IssueModelBadgeLabel(badge, chinese) } },
                                trailing = if (item.efforts.isNotEmpty()) ({ Glyph(DuduGlyphs.right, size = 16) }) else null) {
                                if (!item.matches(selection)) changed(item.selection)
                                if (item.efforts.isEmpty()) finish() else openEfforts(item.id)
                            }
                            if (index < rows.lastIndex) HorizontalDivider(Modifier.padding(horizontal = 16.dp), thickness = .5.dp)
                        }
                    }
                }
                if (shown.isEmpty() && !showsDefault) InsetCard(radius = 22) {
                    Text(w("没有匹配的内容"), Modifier.padding(20.dp), fontSize = 15.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            } else {
                InsetCard(radius = 22) {
                    current.efforts.forEachIndexed { index, (id, name) ->
                        IssueChoiceRow(name, selected = id == selection?.reasoningEffort) {
                            changed(IssueModelSelection(current.provider, current.model, id))
                            finish()
                        }
                        if (index < current.efforts.lastIndex) HorizontalDivider(Modifier.padding(horizontal = 16.dp), thickness = .5.dp)
                    }
                }
            }
        }
    }
}

/** The catalog's label as a small pill, coloured by its tone (the blue one is the usual). */
@Composable
fun IssueModelBadgeLabel(badge: IssueModelBadge, chinese: Boolean) {
    val tint = when (badge.tone) {
        "info" -> DuduStyle.blue
        "success" -> Color(0xFF16A34A)
        "warning" -> Color(0xFFB46A00)
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    Text(badge.label(chinese), Modifier.clip(RoundedCornerShape(50)).background(tint.copy(alpha = .14f)).padding(horizontal = 7.dp, vertical = 3.dp),
        fontSize = 12.sp, color = tint, maxLines = 1)
}
