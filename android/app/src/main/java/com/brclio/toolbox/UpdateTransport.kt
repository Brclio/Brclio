package com.brclio.toolbox

import android.content.Context
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection

internal class UpdateTransport(private val context: Context) : AutoCloseable {
    private val currentVersion = BuildConfig.VERSION_NAME.removeSuffix("-debug")
    private val deadlineWorker = Executors.newSingleThreadScheduledExecutor()
    @Volatile private var connectionDeadline: ScheduledFuture<*>? = null
    @Volatile private var connection: HttpsURLConnection? = null
    @Volatile private var bootstrap: UpdateProxyBootstrap? = null
    @Volatile private var nodeSelector: UpdateNodeSelector? = null
    @Volatile private var nativeProxy: NativeUpdateProxy? = null
    @Volatile private var closed = false

    fun currentProxyRoute() = ProcessUpdateProxySession.state.route(AndroidSystemProxy.isPresent(context))

    fun fetchRelease(deadline: Long, bootstrapAddress: String = UpdateProxyConfig.ADDRESS): UpdateRelease {
        val route = prepareNetwork(deadline, bootstrapAddress)
        val metadata = readSmall("https://api.github.com/repos/Brclio/Brclio/releases/latest", 1024 * 1024, route, deadline)
        return UpdatePolicy.parseRelease(JSONObject(metadata))
    }

    fun checkActive(deadline: Long? = null) {
        if (closed || Thread.currentThread().isInterrupted) throw UpdateStopped()
        if (deadline != null && System.currentTimeMillis() >= deadline) throw UpdateNetworkFailure("更新连接超时。")
    }

    private fun closeConnection() {
        connectionDeadline?.cancel(false)
        connectionDeadline = null
        connection?.disconnect()
        connection = null
    }

    fun closeNetwork() {
        // Tear down transports before disconnecting a possibly blocked TLS read.
        nativeProxy?.close()
        nativeProxy = null
        nodeSelector?.close()
        nodeSelector = null
        bootstrap?.close()
        bootstrap = null
        closeConnection()
    }

    fun <T> remote(action: () -> T): T = try { action() }
    catch (failure: java.io.IOException) {
        nativeProxy?.terminalFailure?.let { throw it }
        if (closed || Thread.currentThread().isInterrupted) throw UpdateStopped()
        if (UpdateRetryPolicy.isSecurityFailure(failure)) throw failure
        throw UpdateNetworkFailure("更新网络连接中断。", failure)
    }

    /** Every attempt freshly resolves routing, configuration and every candidate. */
    fun prepareNetwork(deadline: Long?, bootstrapAddress: String): UpdateProxyRoute {
        checkActive(deadline)
        val route = currentProxyRoute()
        if (route != UpdateProxyRoute.BUILTIN) return route
        // Each route preparation remains bounded independently of installer transfer time.
        val preparationDeadline = deadline ?: (System.currentTimeMillis() + 60_000L)
        val loader = UpdateProxyBootstrap(preparationDeadline, { closed }, address = bootstrapAddress)
        bootstrap = loader
        val nodes = try { loader.fetch() } finally { loader.close(); bootstrap = null }
        val selector = UpdateNodeSelector()
        nodeSelector = selector
        val selected = try { selector.select(nodes, preparationDeadline) } finally { selector.close(); nodeSelector = null }
        nativeProxy = NativeUpdateProxy(listOf(selected), deadline)
        checkActive(deadline)
        return route
    }

    fun open(address: String, route: UpdateProxyRoute, deadline: Long? = null, requestHeaders: Map<String, String> = emptyMap(), rangeDownload: Boolean = false): HttpsURLConnection {
        check(UpdateProxyPolicy.allowedSource(address)) { "更新下载地址不受信任。" }
        var url = address
        repeat(6) {
            checkActive(deadline)
            check(UpdatePolicy.allowedDownloadHost(url)) { "更新下载地址不受信任。" }
            val opened = when (route) {
                UpdateProxyRoute.SYSTEM -> URL(url).openConnection()
                UpdateProxyRoute.DIRECT -> URL(url).openConnection(Proxy.NO_PROXY)
                UpdateProxyRoute.BUILTIN -> URL(url).openConnection(nativeProxy?.proxy ?: error("内置更新代理已停止。"))
            }
            val remaining = deadline?.let { maxOf(1, it - System.currentTimeMillis()) }
            val request = (opened as HttpsURLConnection).apply {
                connectTimeout = (remaining?.let { minOf(15_000L, it) } ?: 15_000L).toInt()
                readTimeout = (remaining?.let { minOf(30_000L, it) } ?: 30_000L).toInt()
                instanceFollowRedirects = false
                useCaches = false
                setRequestProperty("Connection", "close")
                setRequestProperty("Accept-Encoding", "identity")
                setRequestProperty("User-Agent", "Brclio-Android/$currentVersion")
                setRequestProperty("Accept", "application/vnd.github+json")
                setRequestProperty("X-GitHub-Api-Version", "2022-11-28")
                requestHeaders.forEach { (name, value) -> setRequestProperty(name, value) }
            }
            connection = request
            connectionDeadline = remaining?.let { deadlineWorker.schedule({ request.disconnect() }, it, TimeUnit.MILLISECONDS) }
            checkActive(deadline)
            val code = remote { request.responseCode }
            val mitigated = request.getHeaderField("cf-mitigated")
            if (UpdateProxyPolicy.isCloudflareChallenge(mitigated)) {
                closeConnection()
                error(UpdateProxyPolicy.responseError(code, UpdateProxyRoute.DIRECT, mitigated))
            }
            if (code in setOf(301, 302, 303, 307, 308)) {
                val destination = request.getHeaderField("Location")
                closeConnection()
                check(destination != null) { "更新服务器重定向缺少地址。" }
                url = try { URL(URL(url), destination).toString() } catch (_: Exception) { error("更新下载地址不受信任。") }
            } else {
                if (code != HttpURLConnection.HTTP_OK && !(rangeDownload && code in setOf(206, 416))) {
                    closeConnection()
                    val message = UpdateProxyPolicy.responseError(code, UpdateProxyRoute.DIRECT)
                    if (code == 408 || code in 500..599) throw UpdateNetworkFailure(message)
                    error(message)
                }
                return request
            }
        }
        error("更新服务器重定向次数过多。")
    }

    fun readSmall(address: String, limit: Int, route: UpdateProxyRoute, deadline: Long? = null): String {
        val request = open(address, route, deadline)
        val output = ByteArrayOutputStream()
        try {
            val declaredLength = request.contentLengthLong
            check(declaredLength <= limit) { "更新信息超过大小限制。" }
            val input = remote { request.inputStream }
            try {
                val buffer = ByteArray(8192)
                while (true) {
                    checkActive(deadline)
                    val count = remote { input.read(buffer) }
                    if (count < 0) break
                    checkActive(deadline)
                    check(output.size() + count <= limit) { "更新信息超过大小限制。" }
                    output.write(buffer, 0, count)
                }
            } finally { runCatching { input.close() } }
            if (declaredLength >= 0 && output.size().toLong() < declaredLength) throw UpdateNetworkFailure("更新信息连接提前结束。")
            return output.toString("UTF-8")
        } finally { closeConnection() }
    }

    override fun close() {
        closed = true
        closeNetwork()
        deadlineWorker.shutdownNow()
    }
}
