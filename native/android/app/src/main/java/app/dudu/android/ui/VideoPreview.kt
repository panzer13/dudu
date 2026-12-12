package app.dudu.android.ui

import android.content.Intent
import android.media.MediaPlayer
import android.net.Uri
import android.view.Gravity
import android.widget.FrameLayout
import android.widget.MediaController
import android.widget.VideoView
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Fill
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import app.dudu.android.DuduViewModel
import app.dudu.android.data.ToastKind
import app.dudu.android.data.ApiFailure
import app.dudu.android.data.retryConnectionRead
import app.dudu.android.data.DuduLog
import app.dudu.android.data.json
import app.dudu.android.data.nullableString
import app.dudu.android.media.PreparedVideo
import app.dudu.android.media.VideoKey
import app.dudu.android.media.VideoPreviewStorage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File

/**
 * A video's tile (the iPhone's `VideoThumbnail`): its first frame over the chat panel's grey, cropped to fill, and the play mark in the middle, a black circle at 45 % with a white
 * triangle 38 % of its size.
 */
@Composable
internal fun VideoThumbnail(video: PreparedVideo?, modifier: Modifier = Modifier, playSize: Int = 44) {
    val picture = remember(video) { video?.thumbnail?.asImageBitmap() }
    VideoThumbnail(picture, modifier, playSize)
}

@Composable
private fun VideoThumbnail(picture: ImageBitmap?, modifier: Modifier, playSize: Int = 44) {
    Box(modifier.background(MaterialTheme.colorScheme.surfaceContainer), contentAlignment = Alignment.Center) {
        picture?.let { Image(it, null, Modifier.matchParentSize(), contentScale = ContentScale.Crop) }
        Box(Modifier.size(playSize.dp).background(Color.Black.copy(alpha = .45f), CircleShape), contentAlignment = Alignment.Center) {
            // SF Symbols' play.fill at 38 % of the circle, nudged right by 2.5 % as the iPhone does.
            Canvas(Modifier.size((playSize * .38f).dp).offset(x = (playSize * .025f).dp)) {
                val path = Path().apply {
                    moveTo(size.width * .12f, size.height * .06f)
                    lineTo(size.width * .96f, size.height * .5f)
                    lineTo(size.width * .12f, size.height * .94f)
                    close()
                }
                drawPath(path, Color.White, style = Fill)
                drawPath(path, Color.White, style = Stroke(size.width * .1f, join = StrokeJoin.Round, cap = StrokeCap.Round))
            }
        }
    }
}

/** Read the cover in the conversation. Opening the full-screen player starts the video. */
@Composable
internal fun ConversationVideoThumbnail(attachment: JSONObject, computer: String, sessionId: String, seq: Long?, connected: Boolean,
    model: DuduViewModel, pending: Boolean = false, markdownSource: String? = null) {
    val context = LocalContext.current
    val id = attachment.nullableString("id")
    val key = id?.let { VideoKey(computer, sessionId, it) }
    var video by remember(key) { mutableStateOf<PreparedVideo?>(null) }
    var poster by remember(key) { mutableStateOf<ImageBitmap?>(null) }
    var loaded by remember(key) { mutableStateOf(false) }
    var previewing by remember(key) { mutableStateOf(false) }
    val attachmentSeq = if (attachment.has("seq") && !attachment.isNull("seq")) attachment.optLong("seq") else seq
    val params = remember(key, markdownSource, attachmentSeq) {
        key?.takeIf { attachmentSeq != null || it.attachment.startsWith("queue:") }?.let {
            json("id" to sessionId).apply {
                if (markdownSource == null) put("attachmentId", it.attachment) else put("source", markdownSource)
                attachmentSeq?.let { value -> put("seq", value) }
            }
        }
    }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val phase by lifecycle.currentStateFlow.collectAsState()
    // Text mode (Relay): the cover is not asked of the computer, and a video the phone holds no copy of is a grey tile with the video glyph, which explains the restriction when tapped.
    val textOnly = LocalTextOnly.current
    val isCurrent = {
        val state = model.state.value
        computer == state.computerId && sessionId == state.session?.id
    }
    LaunchedEffect(key, params, connected, model.connectionRevision, phase.isAtLeast(Lifecycle.State.STARTED), textOnly) {
        if (key == null || loaded || !phase.isAtLeast(Lifecycle.State.STARTED)) return@LaunchedEffect
        val cached = VideoPreviewStorage.load(context, key)
        if (cached != null) {
            video = cached
            poster = cached.thumbnail?.asImageBitmap()
        } else {
            if (params == null || textOnly) return@LaunchedEffect
            val cover = retryConnectionRead(isCurrent = isCurrent) {
                try { model.videoCover(params) }
                catch (error: ApiFailure) {
                    if (error.code == "NOT_FOUND" || error.code == "BAD_REQUEST") null else throw error
                }
            }
            poster = cover?.nullableString("data")?.let { decodeAttachmentImage(it, 800) }
        }
        loaded = true
    }
    Box(Modifier.fillMaxWidth(), contentAlignment = if (markdownSource == null) Alignment.CenterEnd else Alignment.CenterStart) {
        Box {
            Box(Modifier.conversationMediaThumbnailSize().clip(ConversationMediaThumbnailShape)
                .background(MaterialTheme.colorScheme.surfaceContainer)
                .clickable(enabled = textOnly || loaded && (video != null || connected && params != null),
                    onClickLabel = attachment.optString("name")) {
                    if (textOnly && video == null) model.toast("Relay 模式下无法传输视频", ToastKind.Error, millis = 5_000, showsClose = false)
                    else previewing = true
                }
                .testTag("chat-video"), contentAlignment = Alignment.Center) {
                if (textOnly && video == null) Glyph(DuduGlyphs.video, attachment.optString("name"), 24, chatTertiary())
                else if (loaded) VideoThumbnail(poster, Modifier.matchParentSize())
                else DeliveryLoadingMark(modifier = Modifier.size(20.dp))
            }
            if (pending) Box(Modifier.align(Alignment.BottomStart).offset(x = (-25).dp, y = (-6).dp)) {
                DeliveryLoadingMark(15, Color(0xFFA6CFE7))
            }
        }
    }
    if (previewing && key != null) {
        val local = video
        if (local != null) VideoFullScreenPreview(local.file) { previewing = false }
        else if (params != null) {
            val name = attachment.optString("name")
            StreamVideoPreview(name, poster, isCurrent = isCurrent, open = { model.openVideo(params) },
                download = {
                    val cached = VideoPreviewStorage.load(context, key)
                    (cached ?: VideoPreviewStorage.store(context, key, name) { file -> model.downloadVideo(params, file) }).file
                }, dismiss = { previewing = false })
        }
    }
}

/**
 * The full-screen player (the iPhone's `VideoFullScreenPreview`): a white page in light colours, ✕ on the left, 下载 and 更多 (the system's share sheet) together on the right, the system's
 * player with its own controls under them; it plays at once and stops when the app goes to the background. Android's buttons have no glass: a white circle and capsule with a hairline.
 */
@Composable
internal fun VideoFullScreenPreview(file: File, dismiss: () -> Unit) {
    MediaPreviewPage(file, mediaType(file.name, "video/mp4"), dismiss) { VideoPlayer(file) }
}

@Composable
private fun StreamVideoPreview(
    name: String, poster: ImageBitmap?, isCurrent: () -> Boolean, open: suspend () -> Uri,
    download: suspend () -> File, dismiss: () -> Unit
) {
    var local by remember { mutableStateOf<File?>(null) }
    var source by remember { mutableStateOf<Uri?>(null) }
    var buffering by remember { mutableStateOf(true) }
    var unavailable by remember { mutableStateOf(false) }
    val playbackFailures = remember { Channel<Boolean>(Channel.CONFLATED) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val phase by lifecycle.currentStateFlow.collectAsState()
    val active = phase.isAtLeast(Lifecycle.State.RESUMED)
    val originalLock = remember { Mutex() }
    suspend fun original(): File = originalLock.withLock {
        local ?: download().also { local = it }
    }
    LaunchedEffect(active) {
        if (!active || unavailable) return@LaunchedEffect
        retryConnectionRead(isCurrent = isCurrent, onRetry = {
            source = null
            buffering = true
        }) {
            try {
                if (source == null) {
                    val uri = local?.let { Uri.fromFile(it) } ?: try { open() }
                    catch (error: ApiFailure) {
                        if (error.code != "UNSUPPORTED") throw error
                        Uri.fromFile(original())
                    }
                    currentCoroutineContext().ensureActive()
                    if (!isCurrent()) throw CancellationException("Conversation switched")
                    source = uri
                }
                if (playbackFailures.receive() && source?.scheme != "file") {
                    throw ApiFailure("VIDEO_STREAM_INTERRUPTED")
                }
            } catch (error: CancellationException) {
                currentCoroutineContext().ensureActive()
                if (!isCurrent()) throw error
                throw ApiFailure("DISCONNECTED")
            } catch (error: ApiFailure) {
                when (error.code) {
                    "BAD_REQUEST", "NOT_FOUND", "UNSUPPORTED", "LIMIT_EXCEEDED",
                    "UNAUTHORIZED", "AUTH_FAILED", "AUTH_REQUIRED", "PROTOCOL_ERROR" -> DuduLog.failure("video.play.fail", error)
                    else -> throw error
                }
            }
            unavailable = true
            source = null
        }
    }
    MediaPreviewPage(name, mediaType(name, "video/mp4"), dismiss, original = { original() }) {
        source?.let { uri ->
            key(uri) {
                NativeVideoPlayer(uri, onBuffering = { buffering = it }, onError = { recoverable ->
                    if (source == uri) playbackFailures.trySend(recoverable)
                })
            }
        }
        if (buffering || unavailable) {
            poster?.let { Image(it, null, Modifier.matchParentSize(), contentScale = ContentScale.Fit) }
            if (!unavailable) DeliveryLoadingMark(36, if (poster != null) Color.White else Color(0xFF18191B))
        }
    }
}

/** The system's player (`VideoView` and its `MediaController`), the video fitted in the middle; paused when the app leaves the front, stopped when it closes. */
@Composable
internal fun VideoPlayer(file: File, modifier: Modifier = Modifier) {
    NativeVideoPlayer(Uri.fromFile(file), modifier)
}

@Composable
private fun NativeVideoPlayer(uri: Uri, modifier: Modifier = Modifier, onBuffering: ((Boolean) -> Unit)? = null,
    onError: ((Boolean) -> Unit)? = null) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var player by remember { mutableStateOf<VideoView?>(null) }
    DisposableEffect(lifecycle, player) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_PAUSE) player?.pause() }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    AndroidView(factory = { context ->
        FrameLayout(context).apply {
            setBackgroundColor(android.graphics.Color.WHITE)
            val view = VideoView(context)
            addView(view, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT, Gravity.CENTER))
            val controls = MediaController(context)
            var hasFrame = false
            controls.setAnchorView(this)
            view.setMediaController(controls)
            view.setOnPreparedListener {
                if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) view.start()
                if (onBuffering == null) controls.show()
            }
            view.setOnInfoListener { _, what, _ ->
                when (what) {
                    MediaPlayer.MEDIA_INFO_VIDEO_RENDERING_START -> {
                        hasFrame = true
                        onBuffering?.invoke(false)
                        if (onBuffering != null) controls.show()
                    }
                    MediaPlayer.MEDIA_INFO_BUFFERING_END -> if (hasFrame) onBuffering?.invoke(false)
                    MediaPlayer.MEDIA_INFO_BUFFERING_START -> onBuffering?.invoke(true)
                }
                false
            }
            view.setOnErrorListener { _, what, extra ->
                DuduLog.record("video.play.fail", "warn", code = "MEDIA_$what".takeIf { what in -2000..2000 },
                    state = "media.$extra")
                onError?.invoke(what == MediaPlayer.MEDIA_ERROR_SERVER_DIED ||
                    extra == MediaPlayer.MEDIA_ERROR_IO || extra == MediaPlayer.MEDIA_ERROR_TIMED_OUT)
                onError != null
            }
            view.setVideoURI(uri)
            player = view
        }
    }, modifier.fillMaxSize(), onRelease = { frame ->
        val view = frame.getChildAt(0) as VideoView
        view.stopPlayback()
        if (player === view) player = null
    })
}

private enum class MediaSave { Idle, Saving, Saved, Failed }

/**
 * The page the player and a delivered file's preview share: white, light, ✕ on the left in a 44 dp circle (its 20 dp glyph), 下载 and 更多 (21 dp, 48 x 44 each) in one capsule on the right, 14 dp
 * from the sides and 10 dp under the status bar, 20 dp over what is shown. 下载 saves a copy where the person chooses and then shows ✓ (or ! when it failed); 更多 hands the file to the share sheet.
 */
@Composable
internal fun MediaPreviewPage(file: File, type: String, dismiss: () -> Unit, content: @Composable BoxScope.() -> Unit) =
    MediaPreviewPage(file.name, type, dismiss, original = { file }, content = content)

@Composable
private fun MediaPreviewPage(
    name: String, type: String, dismiss: () -> Unit, original: suspend () -> File, content: @Composable BoxScope.() -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var saving by remember(name) { mutableStateOf(MediaSave.Idle) }
    var sharing by remember(name) { mutableStateOf(false) }
    val save = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument(type)) { uri ->
        if (uri == null) saving = MediaSave.Idle
        else scope.launch {
            saving = try {
                val file = original()
                withContext(Dispatchers.IO) {
                    context.contentResolver.openOutputStream(uri)?.use { output -> file.inputStream().use { it.copyTo(output) } }
                        ?: throw ApiFailure("NOT_FOUND")
                }
                DuduLog.record("media.preview.save", state = "success")
                MediaSave.Saved
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                DuduLog.failure("media.preview.save.failed", error)
                MediaSave.Failed
            }
        }
    }
    Dialog(onDismissRequest = dismiss, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        val view = LocalView.current
        DisposableEffect(view) {
            (view.parent as? DialogWindowProvider)?.window?.let { window ->
                WindowCompat.getInsetsController(window, view).apply {
                    isAppearanceLightStatusBars = true
                    isAppearanceLightNavigationBars = true
                }
            }
            DuduLog.record("media.preview.open")
            onDispose { DuduLog.record("media.preview.close") }
        }
        val ink = Color(0xFF18191B)
        val edge = BorderStroke(.75.dp, Color(0xFFEDEDF0))
        Column(Modifier.fillMaxSize().background(Color.White).systemBarsPadding(), verticalArrangement = Arrangement.spacedBy(20.dp)) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 14.dp).padding(top = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                Surface(onClick = dismiss, modifier = Modifier.size(44.dp).testTag("media-close"), shape = CircleShape, color = Color.White,
                    shadowElevation = 3.dp, border = edge) {
                    Box(contentAlignment = Alignment.Center) { BarGlyph(DuduGlyphs.close, w("关闭"), ink) }
                }
                Spacer(Modifier.weight(1f))
                Surface(shape = RoundedCornerShape(22.dp), color = Color.White, shadowElevation = 3.dp, border = edge) {
                    Row {
                        Box(Modifier.size(48.dp, 44.dp).clickable(enabled = saving != MediaSave.Saving && !sharing) {
                            saving = MediaSave.Saving
                            save.launch(name)
                        }.testTag("media-save"), contentAlignment = Alignment.Center) {
                            when (saving) {
                                MediaSave.Saving -> DeliveryLoadingMark(18, ink)
                                MediaSave.Saved -> Glyph(MenuGlyphs.photoSaved, w("下载"), 21, ink)
                                MediaSave.Failed -> {
                                    val label = w("下载")
                                    // The bare exclamation of the iPhone's save feedback.
                                    Canvas(Modifier.size(21.dp).semantics { contentDescription = label }) {
                                        drawLine(ink, Offset(size.width / 2, size.height * .18f), Offset(size.width / 2, size.height * .57f),
                                            1.8.dp.toPx(), StrokeCap.Round)
                                        drawCircle(ink, 1.2.dp.toPx(), Offset(size.width / 2, size.height * .78f))
                                    }
                                }
                                MediaSave.Idle -> Glyph(MenuGlyphs.photoDownload, w("下载"), 21, ink)
                            }
                        }
                        Box(Modifier.size(48.dp, 44.dp).clickable(enabled = !sharing && saving != MediaSave.Saving) {
                            sharing = true
                            scope.launch {
                                try { share(context, original(), type) }
                                catch (error: Exception) {
                                    if (error is CancellationException) throw error
                                    DuduLog.failure("media.preview.share.fail", error)
                                    saving = MediaSave.Failed
                                } finally { sharing = false }
                            }
                        }.testTag("media-share"), contentAlignment = Alignment.Center) {
                            if (sharing) DeliveryLoadingMark(18, ink)
                            else Glyph(DuduGlyphs.options, w("更多"), 21, ink)
                        }
                    }
                }
            }
            Box(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center, content = content)
        }
    }
}

/** The system's share sheet for a file of the app's cache, readable by the app chosen for this share only. */
private fun share(context: android.content.Context, file: File, type: String) {
    try {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
        val send = Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        context.startActivity(Intent.createChooser(send, null).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
        DuduLog.record("media.preview.share")
    } catch (error: Exception) {
        DuduLog.failure("media.preview.share.fail", error)
    }
}

/** A file's media type from its name, as the system knows it. */
internal fun mediaType(name: String, fallback: String = "application/octet-stream") =
    android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: fallback
