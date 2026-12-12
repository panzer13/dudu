package app.dudu.android.data

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive

/** Retries passive reads until they succeed or their original screen is left. */
suspend fun <T> retryConnectionRead(
    isCurrent: () -> Boolean,
    wait: suspend (Long) -> Unit = { delay(it) },
    onRetry: () -> Unit = {},
    shouldRetry: (Exception) -> Boolean = { true },
    read: suspend () -> T,
): T {
    var attempt = 0
    while (true) {
        currentCoroutineContext().ensureActive()
        if (!isCurrent()) throw CancellationException("Read target changed")
        try {
            val value = read()
            currentCoroutineContext().ensureActive()
            if (!isCurrent()) throw CancellationException("Read target changed")
            return value
        } catch (error: Exception) {
            currentCoroutineContext().ensureActive()
            if (!isCurrent()) throw CancellationException("Read target changed")
            if (error is CancellationException || !shouldRetry(error)) throw error
            onRetry()
            DuduLog.failure("read.retry", error)
            attempt++
            wait(reconnectDelayMillis(attempt))
        }
    }
}
