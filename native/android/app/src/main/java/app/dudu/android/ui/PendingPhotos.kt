package app.dudu.android.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.ImageBitmap

/** A picture chosen in the album that is still being made into the message's JPEG: its tile is there at once, grey, and shows the picture with a spinner as soon as a small copy is read (the iPhone's `ComposerPhoto`). */
class PendingPhoto {
    var thumbnail by mutableStateOf<ImageBitmap?>(null)
}

/** The pictures on their way into the box. Sending waits until it is empty; taking a tile off drops that picture. */
class PendingPhotos {
    val items = mutableStateListOf<PendingPhoto>()
    val isEmpty get() = items.isEmpty()
    fun add() = PendingPhoto().also { items.add(it) }
    fun remove(photo: PendingPhoto) { items.remove(photo) }
    fun clear() = items.clear()
}
