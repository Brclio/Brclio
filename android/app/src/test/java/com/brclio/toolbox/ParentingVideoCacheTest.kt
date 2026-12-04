package com.brclio.toolbox

import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.file.Files
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class ParentingVideoCacheTest {
    private val id = "0lS9btv3GVk"
    private val bytes = "the full original video payload".toByteArray()
    private val hash = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
    private val catalog get() = ParentingVideoCache.readCatalog("""{"$id":{"bytes":${bytes.size},"sha256":"$hash"}}""")

    private fun connection(url: URL, stream: InputStream, onDisconnect: () -> Unit = {}): HttpURLConnection =
        object : HttpURLConnection(url) {
            override fun connect() {}
            override fun disconnect() = onDisconnect()
            override fun usingProxy() = false
            override fun getResponseCode() = 200
            override fun getInputStream() = stream
            override fun getContentLengthLong() = -1L
        }

    private fun awaitDone(cache: ParentingVideoCache): VideoBufferStatus {
        repeat(200) {
            val state = cache.status(id, false)!!
            if (state.state != "loading") return state
            Thread.sleep(10)
        }
        error("download did not finish")
    }

    private inline fun inDirectory(block: (File) -> Unit) {
        val dir = Files.createTempDirectory("parenting-videos").toFile()
        try { block(dir) } finally { dir.deleteRecursively() }
    }

    @Test fun verifiedSingleRequestServesFullFilesSuffixAndBoundedRanges() = inDirectory { dir ->
        val requests = AtomicInteger()
        ParentingVideoCache(dir, catalog) { url ->
            assertEquals("https://media.bornforthis.cn/originals/$id/video.mp4", url.toString())
            requests.incrementAndGet()
            connection(url, bytes.inputStream())
        }.use { cache ->
            assertNull(cache.status("unknown", true))
            assertEquals("idle", cache.status(id, false)?.state)
            assertEquals(503, cache.open(id, "bytes=0-", false).code)
            cache.status(id, true)
            cache.status(id, true)
            assertEquals("ready", awaitDone(cache).state)
            assertEquals(1, requests.get())
            val full = cache.open(id, null, false)
            assertEquals(200, full.code)
            assertArrayEquals(bytes, full.body!!.use { it.readBytes() })
            for ((range, span) in listOf("bytes=2-5" to (2..5), "bytes=-3" to ((bytes.size - 3) until bytes.size),
                "bytes=9-" to (9 until bytes.size), "bytes=10-100000" to (10 until bytes.size))) {
                val response = cache.open(id, range, false)
                assertEquals(206, response.code)
                assertEquals("bytes ${span.first}-${span.last}/${bytes.size}", response.headers["Content-Range"])
                assertArrayEquals(bytes.sliceArray(span), response.body!!.use { it.readBytes() })
            }
            for (invalid in listOf("bytes=999-", "bytes=-0", "bytes=-", "bytes=5-2", "bytes=0-2,5-8")) {
                assertEquals(416, cache.open(id, invalid, false).code)
            }
            val head = cache.open(id, "bytes=2-6", true)
            assertEquals("5", head.headers["Content-Length"])
            head.body!!.use {
                assertEquals(bytes.size, it.available())
                assertEquals(2L, it.skip(2))
                assertEquals(-1, it.read())
            }
            val reader = cache.open(id, "bytes=2-6", false).body!!
            assertEquals(bytes.size, reader.available())
            assertEquals(2L, reader.skip(2))
            assertEquals(5, reader.available())
            assertEquals(bytes[2].toInt(), reader.read())
            assertEquals(2L, reader.skip(2))
            assertEquals(bytes[5].toInt(), reader.read())
            cache.cancel(id)
            assertEquals("idle", cache.status(id, false)?.state)
            assertEquals(0, dir.walkTopDown().count { it.isFile })
        }
    }

    @Test fun chromiumWebViewCanComputeBoundsAndSkipToTheRealMp4Tail() = inDirectory { dir ->
        ParentingVideoCache(dir, catalog) { url -> connection(url, bytes.inputStream()) }.use { cache ->
            cache.status(id, true)
            assertEquals("ready", awaitDone(cache).state)
            // Chromium 124 InputStreamReader::Seek computes bounds against BytesAvailable(),
            // then SkipToRequestedRange() skips firstByte. Its URLLoader reads until EOF.
            for (range in listOf("bytes=-3", "bytes=${bytes.size - 3}-", "bytes=${bytes.size - 3}-${bytes.size - 2}")) {
                val response = cache.open(id, range, false)
                response.body!!.use { reader ->
                    val fullLength = reader.available()
                    val start = bytes.size - 3
                    assertTrue(start < fullLength)
                    assertEquals(fullLength, bytes.size)
                    assertEquals(start.toLong(), reader.skip(start.toLong()))
                    val length = response.headers.getValue("Content-Length").toInt()
                    assertArrayEquals(bytes.copyOfRange(start, start + length), reader.readBytes())
                    assertEquals(-1, reader.read())
                }
            }
        }
    }

    @Test fun truncatedAndWrongDigestTransfersCannotBePlayedAndMayBeRetried() = inDirectory { dir ->
        val attempts = AtomicInteger()
        ParentingVideoCache(dir, catalog) { url ->
            val packet = when (attempts.incrementAndGet()) {
                1 -> bytes.copyOf(bytes.size - 2)
                2 -> ByteArray(bytes.size)
                else -> bytes
            }
            connection(url, packet.inputStream())
        }.use { cache ->
            repeat(2) {
                cache.status(id, true)
                assertEquals("error", awaitDone(cache).state)
                assertEquals(503, cache.open(id, null, false).code)
                assertEquals(0, dir.walkTopDown().count { it.isFile })
                cache.cancel(id)
            }
            cache.status(id, true)
            assertEquals("ready", awaitDone(cache).state)
        }
        assertEquals(0, dir.walkTopDown().count { it.isFile })
    }

    @Test fun cancelDisconnectsBlockedTransferAndLateReadOnlyPollCannotRestartIt() = inDirectory { dir ->
        val reading = CountDownLatch(1)
        val release = CountDownLatch(1)
        val stopped = CountDownLatch(1)
        val input = object : ByteArrayInputStream(bytes) {
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                reading.countDown()
                release.await(2, TimeUnit.SECONDS)
                return super.read(b, off, len)
            }
            override fun close() { stopped.countDown() }
        }
        ParentingVideoCache(dir, catalog) { url -> connection(url, input) { release.countDown() } }.use { cache ->
            cache.status(id, true)
            assertTrue(reading.await(2, TimeUnit.SECONDS))
            cache.cancel(id)
            assertTrue(stopped.await(2, TimeUnit.SECONDS))
            assertEquals("idle", cache.status(id, false)?.state)
        }
    }

    @Test fun abandonedBufferReclaimsPartialBytesWithoutAReleaseMessage() = inDirectory { dir ->
        val clock = AtomicLong(0L)
        val entered = CountDownLatch(1)
        val resume = CountDownLatch(1)
        val done = CountDownLatch(1)
        val input = object : ByteArrayInputStream(bytes) {
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                entered.countDown()
                resume.await(2, TimeUnit.SECONDS)
                return super.read(b, off, len)
            }
            override fun close() { done.countDown() }
        }
        ParentingVideoCache(dir, catalog, clock::get) { url -> connection(url, input) }.use { cache ->
            cache.status(id, true)
            assertTrue(entered.await(2, TimeUnit.SECONDS))
            clock.set(TimeUnit.MINUTES.toNanos(3))
            resume.countDown()
            assertTrue(done.await(2, TimeUnit.SECONDS))
            assertEquals("error", awaitDone(cache).state)
            assertEquals(0, dir.walkTopDown().count { it.isFile })
        }
    }

    @Test fun onlyThisWorkAndTheOfficialReleaseDeliveryChainAreAccepted() {
        val original = URL("https://media.bornforthis.cn/originals/$id/video.mp4")
        val release = URL("https://github.com/BrclioData/brclio-sss-singles-431/releases/download/originals-v1/$id.mp4")
        val file = URL("https://release-assets.githubusercontent.com/github-production-release-asset/1/abc?sig=test")
        assertTrue(ParentingVideoCache.validRedirect(id, original, release))
        assertTrue(ParentingVideoCache.validRedirect(id, release, file))
        assertFalse(ParentingVideoCache.validRedirect("different11", original, release))
        assertFalse(ParentingVideoCache.validRedirect(id, original, file))
        assertFalse(ParentingVideoCache.validRedirect(id, release, URL("https://example.com/video.mp4")))
    }
}
