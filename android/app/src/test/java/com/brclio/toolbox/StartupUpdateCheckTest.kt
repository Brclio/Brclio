package com.brclio.toolbox

import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import org.junit.Assert.*
import org.junit.Test

class StartupUpdateCheckTest {
    private val base = "https://github.com/Brclio/Brclio/releases/download/v1.2.3/"
    private val apkName = "Brclio-1.2.3-android.apk"
    private val apk = UpdateAsset(apkName, base + apkName, 1024)
    private val release = UpdateRelease("1.2.3", "新版", apk, UpdateAsset("SHA256SUMS.txt", base + "SHA256SUMS.txt", 128))

    @Test fun concurrentAndRecreatedPagesShareOneRequestUntilTheNextLaunch() {
        val calls = AtomicInteger()
        val gate = CountDownLatch(1)
        fun newLaunch() = StartupUpdateCheck({
            calls.incrementAndGet()
            check(gate.await(3, TimeUnit.SECONDS))
            release
        }, {})

        val launch = newLaunch()
        assertNull(launch.savedResult())
        assertNull(launch.inFlight())
        val firstPage = launch.result
        assertSame(firstPage, launch.result)
        assertSame(firstPage, launch.inFlight())
        assertNull(StartupUpdateCheck.restore(launch.savedResult()!!).result.get())
        gate.countDown()
        assertEquals(release, firstPage.get(3, TimeUnit.SECONDS))
        assertSame(firstPage, launch.result)
        assertNull(launch.inFlight())
        assertEquals(release, StartupUpdateCheck.restore(launch.savedResult()!!).result.get())
        assertEquals(1, calls.get())
        assertEquals(release, newLaunch().result.get(3, TimeUnit.SECONDS))
        assertEquals(2, calls.get())
    }

    @Test fun aFailedStartupCheckStaysQuietAndDoesNotRetryDuringThisLaunch() {
        val calls = AtomicInteger()
        val check = StartupUpdateCheck({ calls.incrementAndGet(); throw IOException("offline") }, {})
        assertNull(check.result.get(3, TimeUnit.SECONDS))
        assertNull(StartupUpdateCheck.restore(check.savedResult()!!).result.get())
        assertNull(check.result.get(3, TimeUnit.SECONDS))
        assertEquals(1, calls.get())
    }

    @Test fun switchesOnlyOnceToTheTrustedBackupWithTheOriginalDeadline() {
        val deadline = 123456L
        val routes = mutableListOf<String>()
        val backup = UpdateProxyConfig.FALLBACK_ADDRESS
        val result = StartupUpdateCheck.fetchRelease(deadline) { time, route ->
            assertEquals(deadline, time)
            routes.add(route)
            if (route == UpdateProxyConfig.ADDRESS) throw UpdateBootstrapFailure(backup, "configuration unavailable")
            release
        }
        assertEquals(release, result)
        assertEquals(listOf(UpdateProxyConfig.ADDRESS, backup), routes)
        routes.clear()
        assertThrows(UpdateBootstrapFailure::class.java) {
            StartupUpdateCheck.fetchRelease(deadline) { _, route ->
                routes.add(route)
                throw UpdateBootstrapFailure(backup, "configuration unavailable")
            }
        }
        assertEquals(listOf(UpdateProxyConfig.ADDRESS, backup), routes)
    }

    @Test fun metadataAndUnexpectedBootstrapFailuresNeverRepeatTheRequest() {
        for (failure in listOf(IOException("metadata failed"), UpdateNetworkFailure("ordinary 502"),
            IllegalStateException(UpdateProxyConfig.INVALID), UpdateBootstrapFailure("https://invalid.example", "invalid backup"))) {
            val routes = mutableListOf<String>()
            val thrown = assertThrows(Exception::class.java) {
                StartupUpdateCheck.fetchRelease(123456L) { _, route -> routes.add(route); throw failure }
            }
            assertSame(failure, thrown)
            assertEquals(listOf(UpdateProxyConfig.ADDRESS), routes)
        }
    }
}
