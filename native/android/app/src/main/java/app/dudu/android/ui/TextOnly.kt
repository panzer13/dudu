package app.dudu.android.ui

import androidx.compose.runtime.compositionLocalOf

/**
 * Whether the connection carries text only, as one through Relay does (`UiState.textOnly`, docs/relay.md): then no picture, video or file is read from the computer or sent to it. It is provided
 * once, at the top of the app, so that every view that loads one asks the same thing. What a picture or a video shows then is its own grey tile with the muted glyph of its kind in the middle
 * (the glyph a picture that could not be read has in the queue's thumbnail), asking the computer for nothing and with nothing to tap in it.
 */
internal val LocalTextOnly = compositionLocalOf { false }
internal val LocalAllowsImages = compositionLocalOf { true }
