package com.brclio.toolbox

import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Only the installation that logged out can replay the old token, exclusively to /logout. */
internal class AndroidLogoutQueue(private val prefs: SharedPreferences) {
    private companion object {
        val lock = Any()
        const val records = "pendingAccountLogouts"
        const val alias = "brclio.account.logout.v1"
    }
    fun pending(): Set<String> = synchronized(lock) { prefs.getStringSet(records, emptySet()).orEmpty().toSet() }
    fun hasPending() = pending().isNotEmpty()

    private fun key(create: Boolean): SecretKey? {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        return (store.getKey(alias, null) as? SecretKey) ?: if (!create) null else
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
                init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
                generateKey()
            }
    }

    fun enqueueAndForget(token: String) = synchronized(lock) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key(true))
        val encoder = Base64.getEncoder()
        val entry = encoder.encodeToString(cipher.iv) + "." + encoder.encodeToString(cipher.doFinal(token.toByteArray(Charsets.UTF_8)))
        check(prefs.edit().putStringSet(records, pending() + entry).remove("token").remove("signedSnapshot").commit()) {
            "无法保存退出登录记录。"
        }
    }

    fun tokenFor(entry: String): String? = runCatching {
        val parts = entry.split('.', limit = 2)
        val decoder = Base64.getDecoder()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(false) ?: return null, GCMParameterSpec(128, decoder.decode(parts[0])))
        String(cipher.doFinal(decoder.decode(parts[1])), Charsets.UTF_8).takeIf(AccountPolicy::validToken)
    }.getOrNull()

    fun remove(entry: String) = synchronized(lock) {
        check(prefs.edit().putStringSet(records, pending() - entry).commit()) { "无法更新退出登录记录。" }
    }
}
