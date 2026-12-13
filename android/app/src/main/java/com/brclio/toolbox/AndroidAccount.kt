package com.brclio.toolbox

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.URL
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection

/** Network and bearer tokens stay outside the bundled WebView. */
internal class AndroidAccount(private val activity: Activity, private val launch: AccountLaunch, private val onAccountChange: () -> Unit) {
    private val preferences = activity.getSharedPreferences("brclio-account", Activity.MODE_PRIVATE)
    private val worker = ThreadPoolExecutor(2, 2, 30, TimeUnit.SECONDS, ArrayBlockingQueue(16))
    private val handler = Handler(Looper.getMainLooper())
    private val authVersion = launch.authVersion
    private val connections = mutableSetOf<HttpsURLConnection>()
    private val lock = launch
    private val cache = AndroidAccountCache(preferences)
    private val revocations = AndroidLogoutQueue(preferences)
    private val draining = java.util.concurrent.atomic.AtomicBoolean(false)
    @Volatile private var closed = false
    @Volatile private var csrf = ""
    @Volatile private var pendingLogin: BrowserLogin? = null
    private var pendingLink: PendingLink? = null

    private data class PendingLink(val id: String, val verifier: String, val provider: String,
                                   val expectedUserId: String, val version: Int, val deadline: Long)

    private class BrowserLogin {
        @Volatile var canceled = false
        @Volatile var timedOut = false
        @Volatile var connection: HttpsURLConnection? = null
    }

    init {
        retryLogouts()
        if (token() != null) initializeMembership(authVersion.get(), startup = true)
    }

    private fun token() = synchronized(lock) { launch.token ?: preferences.getString("token", null) }
    private fun checkVersion(version: Int) {
        checkActive()
        check(version == authVersion.get()) { "账号状态已变化，请重试。" }
    }

    fun canDownloadOriginal(): Boolean {
        val version = authVersion.get()
        if (token() == null) return false
        val member = membership(version)
        return version == authVersion.get() && member.optBoolean("active") &&
            member.optJSONObject("permissions")?.opt("xhsOriginalVideo") == true
    }

    fun request(input: JSONObject, callback: (JSONObject?, String?) -> Unit) {
        val request = AccountPolicy.validate(input)
        if (request.cancelsBrowserLogin) cancelOAuth()
        val (version, bearer) = synchronized(lock) {
            (if (request.changesAuth) authVersion.incrementAndGet() else authVersion.get()) to token()
        }
        if (request.path == "/api/account/logout") {
            // Invalidate before another action can use this login or a queued network call can finish.
            callback(logout(version), null)
            return
        }
        val refreshMember = input.opt("membershipSync") == true || input.opt("refreshAfterPurchase") == true
        val startupMember = input.opt("startupMembershipSync") == true
        // An online update and a waiter may occupy both network workers. Serve verified
        // in-memory grants immediately, including while an offline startup request times out.
        val immediate = synchronized(lock) {
            checkVersion(version)
            if (launch.session == null) null
            else when {
                request.path == "/api/account/session" && input.opt("preferLocalSession") == true -> localSession(bearer)
                request.path == "/api/account/membership" && !refreshMember && !startupMember -> localMembership(version)
                else -> null
            }
        }
        if (immediate != null) { callback(immediate, null); return }
        execute(callback) {
            when (request.path) {
                "/api/account/session" -> { retryLogouts(); session(version, input.opt("preferLocalSession") == true) }
                "/api/account/membership" -> if (startupMember && !refreshMember) startupMembership(version)
                    else membership(version, refreshMember)
                "/api/account/password", AccountPolicy.PASSWORD_DEVICES -> changePassword(request, version, bearer)
                AccountPolicy.UNLINK_PROVIDER -> synchronized(launch.sync) {
                    checkVersion(version)
                    check(bearer != null && bearer == token()) { "账号状态已变化，请重试。" }
                    val owner = JSONObject(requireNotNull(request.body)).getString("expectedUserId")
                    val result = raw(request.path, request.method, request.body, bearer = bearer)
                    synchronized(lock) {
                        checkVersion(version)
                        check(token() == bearer && result.opt("ok") == true && !result.has("token") &&
                            result.optJSONObject("user")?.opt("id") == owner) { "账号状态已变化，请刷新关联状态。" }
                        JSONObject().put("ok", true).put("user", result.getJSONObject("user"))
                    }
                }
                else -> {
                    checkVersion(version)
                    val response = try { raw(request.path, request.method, request.body, bearer = bearer) }
                    catch (error: AccountHttpError) {
                        if (error.status == 401 && (request.path.startsWith("/api/account/membership/") ||
                                request.path in setOf("/api/account/profile", "/api/account/data", "/api/account/feedback"))) {
                            synchronized(lock) {
                                checkVersion(version)
                                if (bearer != null && token() == bearer) clearLocal()
                            }
                        }
                        throw error
                    }
                    val result = accept(response, version)
                    if (request.changesAuth) initializeMembership(version)
                    result
                }
            }
        }
    }

    private fun changePassword(request: AccountRequest, version: Int, bearer: String?): JSONObject = synchronized(launch.sync) {
        checkVersion(version)
        check(bearer != null && bearer == token()) { "账号状态已变化，请重试。" }
        val requested = request.body?.let(::JSONObject)?.optString("sessionPolicy").orEmpty()
        // A worker serving the legacy route would ignore the new policy.
        val target = if (requested.isEmpty()) request.path else AccountPolicy.PASSWORD_DEVICES
        val result = raw(target, request.method, request.body, bearer = bearer)
        synchronized(lock) {
            checkVersion(version)
            check(token() == bearer) { "账号状态已变化，请重试。" }
            if (AccountPolicy.confirmPasswordSignOut(requested, result)) {
                authVersion.incrementAndGet()
                clearLocal()
            }
            result
        }
    }

    // All callers hold lock. Only the exact bearer that signed this device's snapshot can restore it.
    private fun localSession(current: String?): JSONObject? {
        if (current == null) return null
        if (launch.token != current || launch.session == null) {
            val stored = cache.read(current) ?: return null
            launch.token = current
            launch.session = stored.getJSONObject("session")
            launch.membership = stored.optJSONObject("membership")
        }
        return launch.session?.takeIf {
            AccountSnapshot.currentLogin(current, it.getJSONObject("user").getString("id"))
        }
    }

    private fun session(version: Int, preferLocal: Boolean): JSONObject {
        if (preferLocal) synchronized(lock) {
            checkVersion(version)
            localSession(token())?.let { return it }
        }
        return synchronized(launch.sync) { loadSession(version, preferLocal) }
    }

    private fun loadSession(version: Int, preferLocal: Boolean): JSONObject {
        val previous = synchronized(lock) {
            checkVersion(version)
            val current = token()
            if (preferLocal) localSession(current)?.let { return it }
            current
        }
        val remote = try { raw("/api/account/session", "GET", null, bearer = previous) }
        catch (error: Exception) {
            return synchronized(lock) {
                checkVersion(version)
                if (previous != null && token() == previous && error is AccountHttpError && error.status == 401) {
                    clearLocal()
                    anonymous()
                } else if (allowsOffline(error)) localSession(previous) ?: throw error
                else throw error
            }
        }
        return synchronized(lock) {
            checkVersion(version)
            check(token() == previous) { "账号状态已变化，请重试。" }
            if (remote.optJSONObject("user") == null) {
                if (previous != null) clearLocal()
                remote
            } else {
                val summary = AccountSnapshot.summary(remote)
                val owner = summary.getJSONObject("user").getString("id")
                val known = if (localSession(previous)?.optJSONObject("user")?.optString("id") == owner)
                    launch.membership else null
                accept(remote, version, migration = true)
                val current = requireNotNull(token())
                launch.token = current
                launch.session = summary
                launch.membership = known
                cache.write(current, summary, known)
                summary
            }
        }
    }

    private fun anonymous() = JSONObject().put("user", JSONObject.NULL)

    private fun localMembership(version: Int): JSONObject? = synchronized(lock) {
        checkVersion(version)
        val current = token() ?: return anonymous()
        val owner = localSession(current)?.getJSONObject("user")?.getString("id") ?: return null
        launch.membership?.let { AccountSnapshot.decision(owner, it) }
    }

    private fun initializeMembership(version: Int, startup: Boolean = false) {
        // The confirmed login is usable while the grant is being issued or refreshed.
        try {
            worker.execute {
                runCatching { if (startup) startupMembership(version) else membership(version) }
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) { /* Next local read can recover. */ }
    }

    private fun startupMembership(version: Int): JSONObject = synchronized(launch.sync) {
        checkVersion(version)
        if (token() == null) return anonymous()
        if (!launch.checkedMembershipThisLaunch) {
            try { membership(version, refresh = true) }
            catch (error: Exception) { if (!allowsOffline(error)) throw error }
        }
        membership(version)
    }

    private fun membership(version: Int, refresh: Boolean = false): JSONObject {
        if (!refresh) localMembership(version)?.let { return it }
        return synchronized(launch.sync) {
            if (!refresh) localMembership(version)?.let { return it }
            synchronized(lock) {
                checkVersion(version)
                if (token() == null) return anonymous()
                val now = android.os.SystemClock.elapsedRealtime()
                if (!refresh && now < launch.membershipRetryAt)
                    throw java.io.IOException("暂时无法确认会员状态，请稍后重试或手动刷新会员。")
                launch.membershipRetryAt = now + TimeUnit.SECONDS.toMillis(30)
            }
            try { fetchMembership(version) }
            finally {
                if (!closed && version == authVersion.get()) launch.checkedMembershipThisLaunch = true
            }
        }
    }

    private fun fetchMembership(version: Int): JSONObject {
        val summary = loadSession(version, true)
        val owner = summary.optJSONObject("user")?.getString("id") ?: return anonymous()
        val current = synchronized(lock) {
            checkVersion(version)
            requireNotNull(token()).also { check(it == launch.token) }
        }
        val grant = try {
            raw("/api/account/membership", "GET", null, bearer = current)
        } catch (error: AccountHttpError) {
            synchronized(lock) {
                checkVersion(version)
                check(token() == current) { "账号状态已变化，请重试。" }
                when (error.status) {
                    401 -> { clearLocal(); return anonymous() }
                    403 -> JSONObject().put("userId", owner).put("active", false).put("permissions", JSONObject())
                    else -> throw error
                }
            }
        }
        return synchronized(lock) {
            checkVersion(version)
            check(token() == current) { "账号状态已变化，请重试。" }
            val member = try { AccountSnapshot.decision(owner, grant) }
            catch (error: Exception) {
                launch.membership = null
                cache.write(current, summary, null, rotateKey = true)
                throw error
            }
            cache.write(current, summary, member, rotateKey = !AccountSnapshot.sameGrant(launch.membership, member))
            launch.membershipRetryAt = 0
            launch.membership = member
            member
        }
    }

    private class AccountHttpError(val status: Int, message: String): Exception(message)
    private fun allowsOffline(error: Exception) = error is java.io.IOException ||
        error is AccountHttpError && (error.status >= 500 || error.status == 429)

    private fun currentOwner(current: String?) = launch.session?.optJSONObject("user")?.optString("id") ?:
        current?.let(cache::read)?.optJSONObject("session")?.optJSONObject("user")?.optString("id")

    private fun clearLocal(owner: String? = currentOwner(token())) {
        owner?.let(cache::forgetOwner)
        val removed = preferences.edit().remove("token").remove("signedSnapshot").commit()
        launch.reset()
        csrf = ""
        onAccountChange()
        check(removed) { "本次登录已退出，本地存储清理失败。" }
    }

    private fun logout(version: Int): JSONObject {
        val unqueued = synchronized(lock) {
            checkVersion(version)
            val current = token()
            val owner = currentOwner(current)
            val queued = current == null || runCatching { revocations.enqueueAndForget(current) }.isSuccess
            clearLocal(owner)
            current.takeUnless { queued }
        }
        // A locked keystore can prevent encrypted retry storage. Local rights are already gone.
        if (unqueued != null) runCatching {
            worker.execute { runCatching { raw("/api/account/logout", "POST", "{}", bearer = unqueued) } }
        }
        retryLogouts()
        return JSONObject().put("ok", true)
    }

    private fun retryLogouts() {
        if (!revocations.hasPending() || !draining.compareAndSet(false, true)) return
        try {
            worker.execute {
                try {
                    for (entry in revocations.pending()) {
                        val old = revocations.tokenFor(entry) ?: continue
                        try { raw("/api/account/logout", "POST", "{}", bearer = old) }
                        catch (error: Exception) { if (error !is AccountHttpError || error.status != 401) break }
                        if (runCatching { revocations.remove(entry) }.isFailure) break
                    }
                } finally { draining.set(false) }
            }
        } catch (error: java.util.concurrent.RejectedExecutionException) { draining.set(false) }
    }

    fun oauth(provider: String, expectedUserId: String? = null, inviteCode: String? = null, callback: (JSONObject?, String?) -> Unit) {
        require(AccountPolicy.supportsProvider(provider)) { "不支持此登录方式。" }
        require(expectedUserId == null || expectedUserId.length in 1..128) { "请选择要绑定的账号。" }
        val operation = synchronized(lock) {
            check(pendingLogin == null) { "请先完成或取消当前浏览器登录。" }
            pendingLink = null
            BrowserLogin().also { pendingLogin = it }
        }
        val version = synchronized(lock) { if (expectedUserId == null) authVersion.incrementAndGet() else authVersion.get() }
        val timeout = Runnable { operation.timedOut = true; operation.canceled = true; operation.connection?.disconnect() }
        handler.postDelayed(timeout, TimeUnit.MINUTES.toMillis(5))
        execute(callback, { handler.removeCallbacks(timeout); synchronized(lock) { if (pendingLogin === operation) pendingLogin = null } }) {
          try {
            val verifier = AccountPolicy.verifier()
            val deadline = System.nanoTime() + TimeUnit.MINUTES.toNanos(5)
            val body = JSONObject().put("challenge", AccountPolicy.challenge(verifier))
            if (provider != "google" || expectedUserId != null) body.put("provider", provider)
            if (expectedUserId != null) body.put("expectedUserId", expectedUserId)
            else if (inviteCode != null) body.put("inviteCode", inviteCode)
            val route = if (expectedUserId == null) "/api/account/device/start" else "/api/account/device/link/start"
            val started = raw(route, "POST", body.toString(), operation)
            val id = started.optString("id")
            val url = started.optString("url")
            check(AccountPolicy.validOAuthUrl(url, id, provider)) { "浏览器登录链接无效。" }
            checkActive(operation)
            val opened = CountDownLatch(1)
            var launchError: Exception? = null
            activity.runOnUiThread {
                try {
                    checkActive(operation)
                    activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                } catch (error: Exception) { launchError = error }
                finally { opened.countDown() }
            }
            check(opened.await(10, TimeUnit.SECONDS)) { "无法打开系统浏览器，请重试。" }
            launchError?.let { throw it }
            while (System.nanoTime() < deadline) {
                // Short intervals allow cancellation without waiting for a network timeout.
                repeat(20) { checkActive(operation); Thread.sleep(100) }
                val result = raw("/api/account/device/poll?id=$id&verifier=$verifier", "GET", null, operation)
                if (result.optBoolean("pending")) continue
                if (expectedUserId != null) {
                    val email = result.opt("email") as? String
                    check(result.optBoolean("linkReady") && result.optString("provider") == provider && !email.isNullOrEmpty() && !result.has("token")) { "绑定账号验证未完成，请重新绑定。" }
                    synchronized(lock) {
                        checkActive(operation)
                        check(version == authVersion.get()) { "账号状态已变化，请重新绑定。" }
                        pendingLink = PendingLink(id, verifier, provider, expectedUserId, version, deadline)
                    }
                    return@execute JSONObject().put("linkReady", true).put("provider", provider).put("email", email)
                }
                check(result.opt("token") is String && result.opt("user") is JSONObject) { "浏览器登录尚未完成，请重试。" }
                val accepted = accept(result, version, operation)
                initializeMembership(version)
                return@execute accepted
            }
            error("浏览器登录已超时，请重新登录。")
          } catch (error: Exception) {
              if (operation.timedOut) error("浏览器登录已超时，请重新登录。")
              if (operation.canceled) error("浏览器登录已取消，请重新登录。")
              throw error
          }
        }
    }

    fun confirmLinkOAuth(provider: String, expectedUserId: String, callback: (JSONObject?, String?) -> Unit) {
        val operation = BrowserLogin()
        val link = synchronized(lock) {
            val current = pendingLink
            check(current != null && pendingLogin == null && current.provider == provider && current.expectedUserId == expectedUserId &&
                current.version == authVersion.get() && System.nanoTime() < current.deadline) { "绑定请求已失效，请重新绑定。" }
            pendingLink = null
            pendingLogin = operation
            current
        }
        execute(callback, { synchronized(lock) { if (pendingLogin === operation) pendingLogin = null } }) {
            val body = JSONObject().put("id", link.id).put("verifier", link.verifier)
            val result = raw("/api/account/device/link", "POST", body.toString(), operation)
            val user = result.optJSONObject("user")
            checkActive(operation)
            check(link.version == authVersion.get() && result.optBoolean("ok") && user?.optString("id") == expectedUserId &&
                !result.has("token")) { "账号状态已变化，请刷新绑定状态。" }
            synchronized(lock) { checkVersion(link.version) }
            JSONObject().put("ok", true).put("user", user)
        }
    }

    fun cancelOAuth(): JSONObject {
        val connection = synchronized(lock) {
            pendingLink = null
            pendingLogin?.let { it.canceled = true; it.connection }
        }
        connection?.disconnect()
        return JSONObject().put("canceled", true)
    }

    private fun checkActive(operation: BrowserLogin? = null) {
        check(!closed && !Thread.currentThread().isInterrupted) { "账号操作已停止。" }
        check(operation?.canceled != true) { "浏览器登录已取消，请重新登录。" }
    }

    private fun accept(result: JSONObject, version: Int, operation: BrowserLogin? = null, migration: Boolean = false): JSONObject = synchronized(lock) {
        checkActive(operation)
        check(version == authVersion.get()) { "账号状态已变化，请重新登录。" }
        if (result.has("token")) {
            val token = result.optString("token")
            check(AccountPolicy.validToken(token)) { "账号会话数据无效。" }
            val summary = AccountSnapshot.summary(result)
            result.remove("token")
            if (!migration) {
                currentOwner(token())?.let(cache::forgetOwner)
                launch.reset()
            }
            // A confirmed online login remains usable in memory if the local disk is unavailable.
            launch.token = token
            preferences.edit().putString("token", token).commit()
            if (!migration) {
                onAccountChange()
                launch.session = summary
                cache.write(token, summary, null)
            }
        }
        if (result.opt("csrf") is String) csrf = result.getString("csrf")
        result
    }

    private fun raw(path: String, method: String, body: String?, operation: BrowserLogin? = null, bearer: String? = token()): JSONObject {
        checkActive(operation)
        val connection = URL(AccountPolicy.ORIGIN + path).openConnection() as HttpsURLConnection
        synchronized(lock) { connections.add(connection) }
        operation?.connection = connection
        try {
            connection.requestMethod = method
            connection.instanceFollowRedirects = false
            connection.connectTimeout = if (path in setOf("/api/account/session", "/api/account/logout", "/api/account/membership")) 8000 else 15_000
            connection.readTimeout = when (path) {
                "/api/account/feedback" -> 90_000
                "/api/account/session", "/api/account/logout", "/api/account/membership" -> 8000
                else -> 30_000
            }
            connection.useCaches = false
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("User-Agent", "Brclio/${BuildConfig.VERSION_NAME}")
            connection.setRequestProperty("X-Brclio-Client", "native")
            connection.setRequestProperty("X-Brclio-Persistent-Session", "1")
            bearer?.takeIf(AccountPolicy::validToken)?.let {
                connection.setRequestProperty("Authorization", "Bearer $it")
            }
            if (csrf.isNotEmpty() && bearer == token()) connection.setRequestProperty("X-CSRF-Token", csrf)
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                val bytes = body.toByteArray(Charsets.UTF_8)
                connection.setFixedLengthStreamingMode(bytes.size)
                connection.outputStream.use { it.write(bytes) }
            }
            val status = connection.responseCode
            check(status !in 300..399) { "账号服务跳转无效，请稍后重试。" }
            if (connection.getHeaderField("cf-mitigated").equals("challenge", true)) throw java.io.IOException("账号请求需要完成网站安全验证，请稍后重试。")
            if (connection.contentType?.substringBefore(';')?.trim() != "application/json") throw AccountHttpError(status, "账号服务暂时不可用，请稍后重试。")
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            check(stream != null) { "账号服务响应无效。" }
            val output = ByteArrayOutputStream()
            stream.use { input ->
                val buffer = ByteArray(8192)
                while (true) {
                    checkActive(operation)
                    val count = input.read(buffer)
                    if (count == -1) break
                    check(output.size() + count <= AccountPolicy.MAX_BYTES) { "账号服务响应过大。" }
                    output.write(buffer, 0, count)
                }
            }
            val result = runCatching { JSONObject(output.toString("UTF-8")) }.getOrElse { error("账号服务响应无效。") }
            if (status !in 200..299) {
                if (path == "/api/account/membership/orders" && result.optString("code") in setOf("QUOTE_CHANGED", "PAYMENTS_DISABLED",
                        "OPEN_ORDER", "CHANNEL_UNAVAILABLE", "SKU_UNAVAILABLE", "PAYMENT_UNAVAILABLE")) {
                    return JSONObject().put("code", result.getString("code")).put("order", result.optJSONObject("order"))
                }
                val message = when (val error = result.opt("error")) {
                    is String -> error
                    is JSONObject -> error.optString("message", "账号操作失败。")
                    else -> result.optString("message", "账号操作失败，请稍后重试。")
                }
                throw AccountHttpError(status, message.take(500))
            }
            checkActive(operation)
            return result
        } finally {
            synchronized(lock) { connections.remove(connection) }
            if (operation?.connection === connection) operation.connection = null
            connection.disconnect()
        }
    }

    private fun execute(callback: (JSONObject?, String?) -> Unit, cleanup: () -> Unit = {}, action: () -> JSONObject) {
        try {
            check(!closed) { "账号操作已停止。" }
            worker.execute {
                var result: JSONObject? = null
                var failure: String? = null
                try { result = action() } catch (error: Exception) {
                    failure = error.message?.take(500) ?: "账号操作失败，请稍后重试。"
                } finally { cleanup() }
                activity.runOnUiThread { if (!closed) callback(result, failure) }
            }
        } catch (error: Exception) { cleanup(); callback(null, "账号操作繁忙，请稍后重试。") }
    }

    fun close() {
        closed = true
        cancelOAuth()
        synchronized(lock) { connections.toList() }.forEach { it.disconnect() }
        worker.shutdownNow()
    }
}
