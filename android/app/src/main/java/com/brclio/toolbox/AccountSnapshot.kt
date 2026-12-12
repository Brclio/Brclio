package com.brclio.toolbox

import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONObject
import java.security.KeyStore
import java.security.MessageDigest
import java.time.Instant
import java.util.Base64
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey

/** The key stays in this Android installation, and the signature also binds the exact login token. */
internal class AccountSnapshot(private val key: (String, Boolean) -> SecretKey?) {
    fun sign(token: String, session: JSONObject, membership: JSONObject?): String {
        val userId = session.getJSONObject("user").getString("id")
        require(userId.isNotBlank() && (membership == null || membership.getString("userId") == userId))
        val payload = JSONObject().put("session", session).put("membership", membership).toString()
        val signature = mac(requireNotNull(key(userId, true)), token, payload)
        return JSONObject().put("payload", payload).put("signature", Base64.getEncoder().encodeToString(signature)).toString()
    }

    fun verify(token: String, record: String?): JSONObject? = runCatching {
        val envelope = JSONObject(record ?: return null)
        val payload = envelope.getString("payload")
        val data = JSONObject(payload)
        val id = data.getJSONObject("session").getJSONObject("user").getString("id")
        val secret = key(id, false) ?: return null
        val received = Base64.getDecoder().decode(envelope.getString("signature"))
        data.takeIf { MessageDigest.isEqual(mac(secret, token, payload), received) }
    }.getOrNull()

    private fun mac(secret: SecretKey, token: String, payload: String): ByteArray =
        Mac.getInstance("HmacSHA256").run {
            init(secret)
            update(token.toByteArray(Charsets.UTF_8))
            update(0.toByte())
            doFinal(payload.toByteArray(Charsets.UTF_8))
        }

    companion object {
        private val features = listOf("xhsOriginalVideo", "xhsProfileBatch")
        fun summary(result: JSONObject): JSONObject {
            val user = result.getJSONObject("user")
            require(user.getString("id").isNotBlank())
            val safeUser = JSONObject()
            for (field in listOf("id", "username", "nickname", "email", "avatarUrl", "providers")) {
                if (user.has(field)) safeUser.put(field, user.get(field))
            }
            val summary = JSONObject().put("user", safeUser)
            for (field in listOf("passwordEnabled", "passwordSessionPolicies", "providerUnlinkEnabled", "googleEnabled", "githubEnabled", "emailEnabled")) {
                if (result.opt(field) is Boolean) summary.put(field, result.getBoolean(field))
            }
            return summary
        }

        // Called only with an authenticated native token and its verified snapshot.
        fun currentLogin(token: String, owner: String, now: Instant = Instant.now()): Boolean = runCatching {
            if ('.' !in token) return AccountPolicy.validToken(token)
            val payload = Base64.getUrlDecoder().decode(token.substringBefore('.'))
            val claims = JSONObject(String(payload, Charsets.UTF_8))
            claims.opt("typ") == "account" && claims.opt("mode") == "native" && claims.opt("id") == owner &&
                (claims.opt("exp") === JSONObject.NULL ||
                    (claims.opt("exp") as? Number)?.toLong()?.let { it > now.epochSecond } == true)
        }.getOrDefault(false)

        fun decision(userId: String, member: JSONObject, now: Instant = Instant.now()): JSONObject {
            require(member.getString("userId") == userId && member.opt("active") is Boolean &&
                member.optJSONObject("permissions") != null) { "会员信息未能同步。" }
            val expiry = member.opt("expiresAt") as? String
            val end = expiry?.let { runCatching { Instant.parse(it) }.getOrNull() }
            require(member.opt("active") != true || end != null) { "会员有效期无效。" }
            val active = member.getBoolean("active") && end != null && end.isAfter(now)
            val permissions = JSONObject()
            for (feature in features) {
                permissions.put(feature, active && member.getJSONObject("permissions").opt(feature) == true)
            }
            return JSONObject().put("userId", userId).put("active", active)
                .put("expiresAt", expiry ?: JSONObject.NULL).put("permissions", permissions)
                .put("localCredential", true)
        }

        fun sameGrant(previous: JSONObject?, current: JSONObject): Boolean =
            previous != null && listOf("userId", "active", "expiresAt").all { previous.opt(it) == current.opt(it) } &&
                features.all { previous.optJSONObject("permissions")?.opt(it) == current.getJSONObject("permissions").opt(it) }
    }
}

internal class AndroidAccountCache(private val prefs: SharedPreferences) {
    private fun aliasFor(owner: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(owner.toByteArray(Charsets.UTF_8))
        return "brclio.account.v1." + Base64.getUrlEncoder().withoutPadding().encodeToString(digest)
    }
    private val snapshots = AccountSnapshot { owner, create ->
        val alias = aliasFor(owner)
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (keyStore.getKey(alias, null) as? SecretKey) ?: if (!create) null else
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_HMAC_SHA256, "AndroidKeyStore").run {
                init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
                    .setDigests(KeyProperties.DIGEST_SHA256).build())
                generateKey()
            }
    }
    private fun deleteKey(owner: String) {
        KeyStore.getInstance("AndroidKeyStore").apply { load(null); deleteEntry(aliasFor(owner)) }
    }
    fun forgetOwner(owner: String) { runCatching { deleteKey(owner) } }
    fun read(token: String) = snapshots.verify(token, prefs.getString("signedSnapshot", null))
    fun write(token: String, session: JSONObject, member: JSONObject?, rotateKey: Boolean = false) {
        // Keystore failures disable offline use; online confirmation still applies to this launch.
        try {
            if (rotateKey) deleteKey(session.getJSONObject("user").getString("id"))
            val record = snapshots.sign(token, session, member)
            if (prefs.edit().putString("signedSnapshot", record).commit()) return
        } catch (_: Exception) { /* Discard a superseded grant if the new one cannot be sealed. */ }
        prefs.edit().remove("signedSnapshot").commit()
    }
}

internal class AccountLaunch {
    val authVersion = java.util.concurrent.atomic.AtomicInteger(0)
    // Guarded by sync. Retained on rotation, reset when the user exits the app.
    var checkedMembershipThisLaunch = false
    val sync = Any()
    var token: String? = null
    var session: JSONObject? = null
    var membership: JSONObject? = null
    var membershipRetryAt = 0L
    fun reset() {
        token = null
        session = null
        membership = null
        membershipRetryAt = 0
    }
}
