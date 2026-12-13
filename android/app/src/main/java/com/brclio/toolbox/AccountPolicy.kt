package com.brclio.toolbox

import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

/** The renderer may select only these API operations, never an origin or a header. */
object AccountPolicy {
    const val ORIGIN = "https://tools.brclio.com"
    const val MAX_BYTES = 128 * 1024
    const val PASSWORD_DEVICES = "/api/account/password/devices"
    const val UNLINK_PROVIDER = "/api/account/oauth/unlink"
    private val membershipOrder = Regex("/api/account/membership/orders/br_[A-Za-z0-9_-]{43}")
    private val routes = mapOf(
        "/api/account/session" to setOf("GET"), "/api/account/code" to setOf("POST"),
        "/api/account/register" to setOf("POST"), "/api/account/login" to setOf("POST"),
        "/api/account/logout" to setOf("POST"), "/api/account/data" to setOf("GET", "PUT"),
        "/api/account/feedback" to setOf("POST"), "/api/account/profile" to setOf("PUT"), "/api/account/password" to setOf("POST"),
        PASSWORD_DEVICES to setOf("POST"), UNLINK_PROVIDER to setOf("POST"),
        "/api/account/membership" to setOf("GET"), "/api/account/membership/catalog" to setOf("GET"),
        "/api/account/membership/rewards" to setOf("GET"), "/api/account/membership/invite" to setOf("POST"),
        "/api/account/membership/trial" to setOf("POST"),
        "/api/account/membership/orders" to setOf("GET", "POST"),
    )
    fun validate(input: JSONObject): AccountRequest {
        val path = input.optString("path")
        val method = input.optString("method", "GET")
        require(routes[path]?.contains(method) == true || (method == "GET" && membershipOrder.matches(path))) { "账号请求路径或方法无效。" }
        val body = if (input.has("body")) {
            require(method != "GET" && input.opt("body") is JSONObject) { "账号请求数据无效。" }
            input.getJSONObject("body").toString().also {
                require(it.toByteArray(Charsets.UTF_8).size <= (if (path == "/api/account/feedback") 1024 * 1024 else MAX_BYTES)) { "账号请求数据过大。" }
            }
        } else null
        if (path == PASSWORD_DEVICES) {
            require(input.optJSONObject("body")?.opt("sessionPolicy") in setOf("keepAll", "signOutAll")) { "请选择修改密码后的设备登录方式。" }
        }
        if (path == UNLINK_PROVIDER) {
            val data = input.optJSONObject("body")
            val owner = data?.opt("expectedUserId") as? String
            require(data?.opt("confirmed") == true && owner != null && owner.length in 1..128 &&
                supportsProvider(data.optString("provider"))) { "请确认要解除关联的账号和登录方式。" }
        }
        return AccountRequest(path, method, body)
    }
    fun validToken(token: String): Boolean = token.length in 16..4096 && token.all { it.code in 33..126 }
    fun confirmPasswordSignOut(requested: String, response: JSONObject): Boolean {
        if (requested.isEmpty()) return false
        check(response.opt("ok") == true) { "服务端未确认密码修改结果，请刷新账号。" }
        val confirmed = when (requested) {
            "signOutAll" -> response.opt("signedOutAll") == true
            "keepAll" -> response.opt("signedOutAll") != true
            else -> false
        }
        check(confirmed && response.opt("sessionPolicy") == requested) {
            "密码已修改，但服务端未确认所选设备登录方式，请刷新账号。"
        }
        return requested == "signOutAll"
    }
    fun validCheckout(value: String): Boolean = value.length <= 4096 && runCatching {
        val uri = java.net.URI(value)
        uri.scheme == "https" && uri.host == "pay.bornforthis.cn" && uri.port in setOf(-1, 443) &&
            uri.rawUserInfo == null && uri.rawFragment.orEmpty().split('&').any { it.startsWith("token=") && it.length > 6 }
    }.getOrDefault(false)
    fun supportsProvider(provider: String): Boolean = provider == "google" || provider == "github"
    fun inviteCode(payload: JSONObject): String? {
        if (!payload.has("inviteCode")) return null
        val code = payload.opt("inviteCode")
        require(code is String && code.matches(Regex("[0-9A-Fa-f]{12}"))) { "邀请码无效。" }
        return code.uppercase()
    }
    fun validOAuthUrl(value: String, id: String, provider: String): Boolean =
        supportsProvider(provider) && id.matches(Regex("[A-Za-z0-9_-]{16,128}")) &&
            value == "$ORIGIN/api/account/$provider/start?device=$id"
    fun verifier(): String = base64(ByteArray(32).also { SecureRandom().nextBytes(it) })
    fun challenge(verifier: String): String = base64(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII)))
    private fun base64(bytes: ByteArray) = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
}

data class AccountRequest(val path: String, val method: String, val body: String?) {
    val changesAuth: Boolean get() = path in setOf("/api/account/login", "/api/account/register", "/api/account/logout")
    // Profile/password updates keep this session while canceling another account's pending handoff.
    val cancelsBrowserLogin: Boolean get() = changesAuth || path in setOf("/api/account/profile", "/api/account/password", AccountPolicy.PASSWORD_DEVICES, AccountPolicy.UNLINK_PROVIDER)
}
