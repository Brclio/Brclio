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

        /** Called once when launching offline. The returned decision stays fixed during this launch. */
        fun decision(userId: String, member: JSONObject?, now: Instant?, fallback: Boolean = false): JSONObject {
            if (member != null) require(member.getString("userId") == userId && member.opt("active") is Boolean &&
                member.optJSONObject("permissions") != null) { "会员信息未能同步。" }
            val expiry = member?.opt("expiresAt") as? String
            val end = expiry?.let { runCatching { Instant.parse(it) }.getOrNull() }
            val active = member?.opt("active") == true && end != null && (now == null || end.isAfter(now))
            val permissions = JSONObject()
            for (feature in listOf("xhsOriginalVideo", "xhsProfileBatch")) {
                permissions.put(feature, active && member?.optJSONObject("permissions")?.opt(feature) == true)
            }
            return JSONObject().put("userId", userId).put("active", active)
                .put("expiresAt", expiry ?: JSONObject.NULL).put("permissions", permissions)
                .put("validForLaunch", true).also { if (fallback) it.put("offline", true) }
        }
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
    fun forgetOwner(owner: String) {
        runCatching { KeyStore.getInstance("AndroidKeyStore").apply { load(null); deleteEntry(aliasFor(owner)) } }
    }
    fun read(token: String) = snapshots.verify(token, prefs.getString("signedSnapshot", null))
    fun write(token: String, session: JSONObject, member: JSONObject?) {
        // Keystore failures disable offline use; online confirmation still applies to this launch.
        try {
            val record = snapshots.sign(token, session, member)
            if (prefs.edit().putString("signedSnapshot", record).commit()) return
        } catch (_: Exception) { /* Discard a superseded grant if the new one cannot be sealed. */ }
        prefs.edit().remove("signedSnapshot").commit()
    }
}

internal class AccountLaunch {
    val sync = Any()
    var startedAt: Instant = Instant.now()
    var token: String? = null
    var session: JSONObject? = null
    var membership: JSONObject? = null
    var refreshSession = true
    fun reset() {
        startedAt = Instant.now()
        token = null
        session = null
        membership = null
        refreshSession = true
    }
}
