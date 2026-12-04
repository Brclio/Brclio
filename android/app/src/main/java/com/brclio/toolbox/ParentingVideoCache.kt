package com.brclio.toolbox

import org.json.JSONObject
import java.io.Closeable
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.Executors

internal data class ParentingVideo(val bytes: Long, val sha256: String)
internal data class VideoBufferStatus(val state: String, val received: Long, val total: Long)
internal data class VideoResponse(val code: Int, val headers: Map<String, String>, val body: InputStream? = null)

/** One selected movie per player. Only publish the file after verifying the complete catalog hash. */
internal class ParentingVideoCache(
    private val directory: File,
    private val catalog: Map<String, ParentingVideo>,
    private val nanoTime: () -> Long = System::nanoTime,
    private val connect: (URL) -> HttpURLConnection = { it.openConnection() as HttpURLConnection },
) : Closeable {
    private class Download(val id: String, val video: ParentingVideo, val file: File, @Volatile var lastPoll: Long) {
        var state = "loading"
        @Volatile var received = 0L
        @Volatile var canceled = false
        @Volatile var connection: HttpURLConnection? = null
        val readers = mutableSetOf<InputStream>()
    }

    private val worker = Executors.newSingleThreadExecutor { Thread(it, "parenting-video-download").apply { isDaemon = true } }
    private val disconnects = Executors.newSingleThreadExecutor { Thread(it, "parenting-video-cancel").apply { isDaemon = true } }
    private val session = File(directory, UUID.randomUUID().toString())
    private var active: Download? = null
    private var closed = false

    @Synchronized fun status(id: String, start: Boolean): VideoBufferStatus? {
        val video = catalog[id] ?: return null
        if (closed) return VideoBufferStatus("idle", 0, video.bytes)
        var job = active?.takeIf { it.id == id }
        if (job == null && start) {
            cancelActive()
            // Keep each Activity's readers independent; sweep directories abandoned by a prior process.
            synchronized(sessions) {
                if (sessions.add(session)) {
                    directory.listFiles()?.filter { it !in sessions }?.forEach { it.deleteRecursively() }
                }
                if (!session.isDirectory && !session.mkdirs()) return VideoBufferStatus("error", 0, video.bytes)
            }
            val next = Download(id, video, File(session, UUID.randomUUID().toString() + ".mp4"), nanoTime())
            active = next
            worker.execute { download(next) }
            job = next
        }
        job?.lastPoll = nanoTime()
        return if (job == null) VideoBufferStatus("idle", 0, video.bytes)
        else VideoBufferStatus(job.state, job.received, video.bytes)
    }

    private fun download(job: Download) {
        var ready = false
        try {
            check(!job.canceled && session.usableSpace >= job.video.bytes + 1_048_576)
            var url = URL("https://media.bornforthis.cn/originals/${job.id}/video.mp4")
            repeat(5) {
                val connection = connect(url)
                try {
                    job.connection = connection
                    check(!job.canceled)
                    connection.instanceFollowRedirects = false
                    connection.useCaches = false
                    connection.connectTimeout = 15000
                    connection.readTimeout = 20000
                    connection.setRequestProperty("Accept-Encoding", "identity")
                    val code = connection.responseCode
                    if (code in setOf(301, 302, 303, 307, 308)) {
                        val destination = URL(url, connection.getHeaderField("Location") ?: error("missing redirect"))
                        check(validRedirect(job.id, url, destination))
                        url = destination
                    } else {
                        check(code == 200)
                        val length = connection.contentLengthLong
                        check(length < 0 || length == job.video.bytes)
                        connection.inputStream.use { input ->
                            job.file.outputStream().use { output -> verifyAndCopy(job, input, output) }
                        }
                        ready = true
                        return
                    }
                } finally {
                    connection.disconnect()
                    job.connection = null
                }
            }
        } catch (_: Exception) {
            // The UI offers a fresh attempt. Never cache partial or unauthenticated data.
        } finally {
            synchronized(this) {
                if (ready && active === job && !job.canceled) job.state = "ready"
                else {
                    job.file.delete()
                    if (active === job) job.state = "error"
                }
            }
        }
    }

    private fun verifyAndCopy(job: Download, input: InputStream, output: OutputStream) {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(64 * 1024)
        while (true) {
            // The player polls only while waiting. A destroyed frame may lose both release messages.
            check(!job.canceled && nanoTime() - job.lastPoll < 2L * 60 * 1_000_000_000)
            val n = input.read(buffer)
            if (n == -1) break
            check(job.received + n <= job.video.bytes)
            output.write(buffer, 0, n)
            digest.update(buffer, 0, n)
            job.received += n
        }
        check(job.received == job.video.bytes && digest.digest().joinToString("") { "%02x".format(it) } == job.video.sha256)
    }

    @Synchronized fun cancel(id: String) {
        if (active?.id == id) cancelActive()
    }

    private fun cancelActive() {
        val job = active ?: return
        active = null
        job.canceled = true
        job.connection?.let { connection -> disconnects.execute { runCatching { connection.disconnect() } } }
        job.readers.toList().forEach { runCatching { it.close() } }
        job.file.delete()
    }

    @Synchronized fun open(id: String, range: String?, head: Boolean): VideoResponse {
        val video = catalog[id] ?: return VideoResponse(404, emptyMap())
        val job = active?.takeIf { it.id == id && it.state == "ready" } ?: return VideoResponse(503, emptyMap())
        val interval = range?.let { parseRange(it, video.bytes) } ?: if (range == null) 0L until video.bytes else null
        val headers = mutableMapOf("Accept-Ranges" to "bytes", "Cache-Control" to "no-store")
        if (interval == null) return VideoResponse(416, headers + ("Content-Range" to "bytes */${video.bytes}"))
        val size = interval.last - interval.first + 1
        headers["Content-Length"] = size.toString()
        if (range != null) headers["Content-Range"] = "bytes ${interval.first}-${interval.last}/${video.bytes}"
        val status = if (range == null) 200 else 206
        if (head) {
            // WebView validates and seeks a ranged HEAD before delivering its headers, too.
            // Supply its length/seek metadata without opening the file or emitting a body.
            val metadata = object : InputStream() {
                private var availableBytes = video.bytes
                override fun available() = availableBytes.toInt()
                override fun skip(n: Long): Long = n.coerceIn(0, availableBytes).also { availableBytes -= it }
                override fun read(): Int {
                    availableBytes = 0
                    return -1
                }
            }
            return VideoResponse(status, headers, metadata)
        }
        val file = runCatching { FileInputStream(job.file) }.getOrNull()
            ?: return VideoResponse(503, emptyMap())
        val reader = object : InputStream() {
            // WebView's InputStreamReader computes HTTP Range bounds using available() and
            // then skips from byte zero. Supplying an already-sliced stream skips twice.
            private var position = 0L
            private var started = false
            private val end = interval.last + 1
            override fun available() = (if (started || position > 0) end - position else video.bytes).toInt()
            override fun skip(n: Long): Long {
                val skipped = n.coerceIn(0, end - position)
                file.channel.position(position + skipped)
                position += skipped
                return skipped
            }

            private fun prepareRead() {
                if (started) return
                // Readers that apply the range only at the embedder still get the same bytes.
                if (position < interval.first) {
                    file.channel.position(interval.first)
                    position = interval.first
                }
                started = true
            }

            override fun read(): Int {
                prepareRead()
                if (position >= end) return -1
                return file.read().also { if (it >= 0) position++ }
            }
            override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
                if (length == 0) return 0
                prepareRead()
                if (position >= end) return -1
                return file.read(buffer, offset, minOf(length.toLong(), end - position).toInt()).also {
                    if (it > 0) position += it
                }
            }
            override fun close() {
                synchronized(this@ParentingVideoCache) { job.readers.remove(this) }
                file.close()
            }
        }
        job.readers.add(reader)
        return VideoResponse(status, headers, reader)
    }

    @Synchronized override fun close() {
        if (closed) return
        closed = true
        cancelActive()
        worker.shutdownNow()
        disconnects.shutdown()
        synchronized(sessions) {
            session.deleteRecursively()
            sessions.remove(session)
        }
    }

    companion object {
        private val sessions = mutableSetOf<File>()
        private val idPattern = Regex("[A-Za-z0-9_-]{11}")
        private val hashPattern = Regex("[0-9a-f]{64}")
        private val rangePattern = Regex("bytes=([0-9]*)-([0-9]*)", RegexOption.IGNORE_CASE)

        fun readCatalog(text: String): Map<String, ParentingVideo> {
            val data = JSONObject(text)
            return data.keys().asSequence().associateWith { id ->
                require(idPattern.matches(id))
                val item = data.getJSONObject(id)
                ParentingVideo(item.getLong("bytes"), item.getString("sha256")).also {
                    require(it.bytes in 1..(384L * 1024 * 1024) && hashPattern.matches(it.sha256))
                }
            }
        }

        internal fun validRedirect(id: String, source: URL, target: URL): Boolean {
            if (target.protocol != "https" || target.userInfo != null || target.port != -1 || target.ref != null) return false
            return when (target.host) {
                "github.com" -> source.host == "media.bornforthis.cn" && target.query == null &&
                    target.path == "/BrclioData/brclio-sss-singles-431/releases/download/originals-v1/$id.mp4"
                "release-assets.githubusercontent.com" -> source.host == "github.com" &&
                    target.path.startsWith("/github-production-release-asset/")
                else -> false
            }
        }

        private fun parseRange(value: String, size: Long): LongRange? {
            val match = rangePattern.matchEntire(value.trim()) ?: return null
            val (first, last) = match.destructured
            if (first.isEmpty()) {
                val suffix = last.toLongOrNull()?.takeIf { it > 0 } ?: return null
                return (size - minOf(size, suffix)) until size
            }
            val start = first.toLongOrNull()?.takeIf { it < size } ?: return null
            val end = if (last.isEmpty()) size - 1 else last.toLongOrNull()?.coerceAtMost(size - 1) ?: return null
            return if (end >= start) start..end else null
        }
    }
}
