package app.dudu.android.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import app.dudu.android.DuduViewModel
import app.dudu.android.R
import app.dudu.android.Route
import app.dudu.android.data.ApiFailure
import app.dudu.android.data.DuduLog
import app.dudu.android.data.Session
import app.dudu.android.data.json
import app.dudu.android.data.nullableString
import app.dudu.android.data.objects
import app.dudu.android.data.taskBelongsToSession
import app.dudu.android.data.subagentRunning
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

private enum class ActivityEntry(val method: String, val list: String, val icon: Int, val route: Route) {
    Team("session.team", "members", DuduGlyphs.team, Route("activity", target = "team")),
    Jobs("session.jobs", "jobs", R.drawable.ic_layers, Route("activity", target = "jobs")),
    Tasks("tasks.list", "tasks", DuduGlyphs.schedule, Route("session-tasks"));

    @Composable
    fun title(): String = when (this) {
        Team -> w("子智能体")
        Jobs -> w("后台任务")
        Tasks -> w("定时任务")
    }
}

/** What is running now (a scheduled task: switched on), never everything there has been. */
private data class ActivitySummary(val count: Int, val running: Boolean = false)

internal fun Session.teamParameters() = json("id" to id).apply {
    raw.optJSONObject("session")?.optJSONObject("subagent")?.let { put("subagent", it) }
}

// The API includes the current session for older clients.
internal fun List<JSONObject>.subagentMembers(sessionId: String) = filter {
    val id = it.nullableString("id")
    id != null && id != sessionId
}

internal fun JSONObject.isLiveJob() = optString("status") in listOf("running", "stopping")

private fun ActivityEntry.parameters(session: Session) = when (this) {
    ActivityEntry.Team -> session.teamParameters()
    ActivityEntry.Jobs -> json("id" to session.id)
    ActivityEntry.Tasks -> json()
}

private fun ActivityEntry.summary(answer: JSONObject, session: Session): ActivitySummary {
    if (this == ActivityEntry.Tasks && answer.optString("outcome") != "success") throw ApiFailure("PROTOCOL_ERROR")
    val rows = answer.getJSONArray(list).objects()
    return when (this) {
        ActivityEntry.Team -> rows.subagentMembers(session.id).count { it.subagentRunning() }.let { ActivitySummary(it, it > 0) }
        ActivityEntry.Jobs -> rows.count { it.isLiveJob() }.let { ActivitySummary(it, it > 0) }
        ActivityEntry.Tasks -> ActivitySummary(rows.count { it.optString("status") == "active" && taskBelongsToSession(it, session.id) })
    }
}

@Composable
internal fun SessionActivityMenu(session: Session?, connected: Boolean, model: DuduViewModel, computerId: String) {
    var expanded by remember(session?.id) { mutableStateOf(false) }
    val summaries = remember(computerId, session?.id) {
        mutableStateMapOf<ActivityEntry, ActivitySummary>().apply {
            if (session != null) ActivityEntry.entries.forEach { entry ->
                model.lastActivity(entry.method, entry.parameters(session))
                    ?.let { runCatching { entry.summary(it, session) }.getOrNull() }?.let { put(entry, it) }
            }
        }
    }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(expanded, session?.watchId, connected, model.connectionRevision, lifecycle) {
        if (!expanded || !connected || session == null) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            ActivityEntry.entries.forEach { entry ->
                launch {
                    try {
                        while (true) {
                            summaries[entry] = entry.summary(model.readActivity(entry.method, entry.parameters(session)), session)
                            if (entry == ActivityEntry.Tasks) return@launch
                            delay(3000)
                        }
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: Exception) {
                        DuduLog.failure("session.activity.menu.read.fail", error)
                    }
                }
            }
        }
    }

    Box {
        IconButton(onClick = { expanded = true }, enabled = session != null) {
            Glyph(DuduGlyphs.options, stringResource(R.string.more))
        }
        DropdownMenu(expanded, { expanded = false }, modifier = Modifier.widthIn(min = 172.dp)) {
            ActivityEntry.entries.forEach { entry ->
                val summary = summaries[entry]
                val running = summary?.running == true
                val activity = if (running) w("运行中") else null
                DropdownMenuItem(
                    text = { Text(entry.title(), fontSize = 15.sp) },
                    leadingIcon = {
                        if (running) WorkingMark(18.dp, color = chatTertiary())
                        else Glyph(entry.icon, size = 18)
                    },
                    trailingIcon = {
                        Box(Modifier.widthIn(min = 20.dp), contentAlignment = Alignment.CenterEnd) {
                            // No number until the computer has said it once: a 0 would say that nothing runs.
                            if (summary != null) Text(summary.count.toString(), color = chatTertiary(), fontSize = 13.sp,
                                style = TextStyle(fontFeatureSettings = "tnum"))
                        }
                    },
                    contentPadding = PaddingValues(start = 16.dp, end = 16.dp),
                    modifier = Modifier.semantics { activity?.let { stateDescription = it } },
                    onClick = {
                        expanded = false
                        model.navigate(entry.route)
                    },
                )
            }
        }
    }
}
