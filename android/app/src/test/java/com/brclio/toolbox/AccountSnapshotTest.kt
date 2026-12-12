package com.brclio.toolbox

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.time.Instant
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

class AccountSnapshotTest {
    private val expiry = Instant.parse("2030-01-02T12:00:00Z")
    private val summary = AccountSnapshot.summary(JSONObject("""{
      "token":"never store", "csrf":"never store", "passwordEnabled":true, "passwordSessionPolicies":true, "providerUnlinkEnabled":true,
      "user":{"id":"alice","username":"Alice","privateData":"never store"}
    }"""))
    private val member = JSONObject().put("userId", "alice").put("active", true).put("expiresAt", expiry.toString())
        .put("permissions", JSONObject().put("xhsOriginalVideo", true))

    @Test fun snapshotBindsInstallationAccountAndLoginAndRejectsEdits() {
        fun installation(): AccountSnapshot {
            val keys = mutableMapOf<String, SecretKey>()
            return AccountSnapshot { owner, create ->
                keys[owner] ?: if (!create) null else KeyGenerator.getInstance("HmacSHA256").generateKey().also { keys[owner] = it }
            }
        }
        val store = installation()
        val record = store.sign("original token", summary, member)
        assertTrue(summary.getBoolean("passwordSessionPolicies"))
        assertTrue(summary.getBoolean("providerUnlinkEnabled"))
        assertFalse(record.contains("never store"))
        assertFalse(record.contains("original token"))
        assertEquals("alice", store.verify("original token", record)!!.getJSONObject("membership").getString("userId"))
        assertNull(installation().verify("original token", record))
        assertNull(store.verify("replacement token", record))
        for ((old, replacement) in listOf("alice" to "carol", "2030" to "2040", "Alice" to "Carol")) {
            assertNull(store.verify("original token", record.replace(old, replacement)))
        }
        assertThrows(IllegalArgumentException::class.java) {
            store.sign("original token", summary, JSONObject(member.toString()).put("userId", "bob"))
        }
    }

    @Test fun localEntitlementsExpireDuringUseAndRejectInvalidGrants() {
        val before = AccountSnapshot.decision("alice", member, expiry.minusMillis(1))
        assertTrue(before.getBoolean("active"))
        assertTrue(before.getBoolean("localCredential"))
        assertTrue(before.getJSONObject("permissions").getBoolean("xhsOriginalVideo"))
        for (now in listOf(expiry, expiry.plusMillis(1))) {
            val reopened = AccountSnapshot.decision("alice", member, now)
            assertFalse(reopened.getBoolean("active"))
            assertFalse(reopened.getJSONObject("permissions").getBoolean("xhsOriginalVideo"))
            assertEquals("alice", reopened.getString("userId"))
        }
        val inactive = JSONObject().put("userId", "alice").put("active", false).put("permissions", JSONObject())
        val empty = AccountSnapshot.decision("alice", inactive, expiry)
        assertFalse(empty.getBoolean("active"))
        assertTrue(empty.isNull("expiresAt"))
        assertThrows(IllegalArgumentException::class.java) {
            AccountSnapshot.decision("bob", member, expiry)
        }
        assertThrows(IllegalArgumentException::class.java) {
            AccountSnapshot.decision("alice", JSONObject(member.toString()).put("expiresAt", "invalid"), expiry)
        }
    }

    @Test fun keyRotationAndLogoutInvalidatePreviouslySignedMemberships() {
        var deviceKey: SecretKey? = null
        val snapshots = AccountSnapshot { _, create ->
            deviceKey ?: if (create) KeyGenerator.getInstance("HmacSHA256").generateKey().also { deviceKey = it } else null
        }
        val original = snapshots.sign("login", summary, member)
        deviceKey = null
        val renewal = snapshots.sign("login", summary,
            JSONObject(member.toString()).put("expiresAt", expiry.plusSeconds(86400).toString()))
        assertNull(snapshots.verify("login", original))
        assertNotNull(snapshots.verify("login", renewal))
        val known = AccountSnapshot.decision("alice", member, expiry.minusSeconds(1))
        assertTrue(AccountSnapshot.sameGrant(known, JSONObject(known.toString()).put("validForLaunch", true)))
        assertFalse(AccountSnapshot.sameGrant(known, JSONObject(known.toString()).put("expiresAt", expiry.plusSeconds(86400).toString())))
        assertFalse(AccountSnapshot.sameGrant(known, JSONObject(known.toString()).put("permissions", JSONObject())))
        deviceKey = null
        assertNull(snapshots.verify("login", renewal))
    }

    @Test fun localSessionHonorsBearerExpiryAndOwner() {
        fun token(exp: Any): String {
            val claims = JSONObject().put("typ", "account").put("mode", "native").put("id", "alice").put("exp", exp)
            val payload = java.util.Base64.getUrlEncoder().encodeToString(claims.toString().toByteArray())
            return "$payload.example"
        }
        val temporary = token(expiry.epochSecond)
        assertTrue(AccountSnapshot.currentLogin(temporary, "alice", expiry.minusSeconds(1)))
        assertFalse(AccountSnapshot.currentLogin(temporary, "alice", expiry))
        assertTrue(AccountSnapshot.currentLogin(token(JSONObject.NULL), "alice", expiry))
        assertFalse(AccountSnapshot.currentLogin(temporary, "bob", expiry.minusSeconds(1)))
        assertTrue(AccountSnapshot.currentLogin("opaque-authenticated-token", "alice", expiry))
        assertFalse(AccountSnapshot.currentLogin("invalid token", "alice", expiry))
    }
}
