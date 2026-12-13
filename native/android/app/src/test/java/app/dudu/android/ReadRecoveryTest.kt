package app.dudu.android

import app.dudu.android.data.ApiFailure
import app.dudu.android.data.retryConnectionRead
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class ReadRecoveryTest {
    @Test fun connectionFailuresRetryAndRecover() = runTest {
        var attempts = 0
        val waits = mutableListOf<Long>()
        val value = retryConnectionRead(isCurrent = { true }, wait = { waits += it }) {
            attempts++
            if (attempts < 3) throw ApiFailure("DISCONNECTED")
            "loaded"
        }
        assertEquals("loaded", value)
        assertEquals(3, attempts)
        assertEquals(listOf(1000L, 2000L), waits)
    }

    @Test fun otherReadFailuresRetryUntilTheyRecover() = runTest {
        var attempts = 0
        val waits = mutableListOf<Long>()
        val failures = listOf("NOT_FOUND", "PROTOCOL_ERROR", "UNAUTHORIZED")
        val value = retryConnectionRead(isCurrent = { true }, wait = { waits += it }) {
            attempts++
            if (attempts <= failures.size) throw ApiFailure(failures[attempts - 1])
            "loaded"
        }
        assertEquals("loaded", value)
        assertEquals(4, attempts)
        assertEquals(listOf(1000L, 2000L, 4000L), waits)
    }

    @Test fun knownMissingResourcesStopRetrying() = runTest {
        var attempts = 0
        val waits = mutableListOf<Long>()
        try {
            retryConnectionRead(isCurrent = { true }, wait = { waits += it },
                shouldRetry = { (it as? ApiFailure)?.code != "NOT_FOUND" }) {
                attempts++
                throw ApiFailure("NOT_FOUND")
            }
            fail("Expected the unavailable resource error")
        } catch (error: ApiFailure) {
            assertEquals("NOT_FOUND", error.code)
        }
        assertEquals(1, attempts)
        assertTrue(waits.isEmpty())
    }

    @Test fun switchingTargetsStopsBeforeAnotherRequest() = runTest {
        var current = true
        var attempts = 0
        try {
            retryConnectionRead(isCurrent = { current }, wait = { current = false }) {
                attempts++
                throw ApiFailure("TIMEOUT")
            }
            fail("Expected cancellation")
        } catch (_: CancellationException) {
            assertEquals(1, attempts)
        }
    }

    @Test fun cancellationDuringBackoffStopsRetrying() = runTest {
        var attempts = 0
        try {
            retryConnectionRead(isCurrent = { true }, wait = { throw CancellationException() }) {
                attempts++
                throw ApiFailure("CONNECTION_FAILED")
            }
            fail("Expected cancellation")
        } catch (_: CancellationException) {
            assertEquals(1, attempts)
        }
    }
}
