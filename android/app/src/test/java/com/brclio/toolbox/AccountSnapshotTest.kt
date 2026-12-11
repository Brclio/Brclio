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

    @Test fun offlineReopenChecksKnownExpiryOnceAndPreservesAccountWithoutMembership() {
        val before = AccountSnapshot.decision("alice", member, expiry.minusMillis(1), true)
        assertTrue(before.getBoolean("active"))
        assertTrue(before.getBoolean("validForLaunch"))
        assertTrue(before.getJSONObject("permissions").getBoolean("xhsOriginalVideo"))
        for (now in listOf(expiry, expiry.plusMillis(1))) {
            val reopened = AccountSnapshot.decision("alice", member, now, true)
            assertFalse(reopened.getBoolean("active"))
            assertFalse(reopened.getJSONObject("permissions").getBoolean("xhsOriginalVideo"))
            assertEquals("alice", reopened.getString("userId"))
        }
        assertTrue(before.getBoolean("active"))
        val empty = AccountSnapshot.decision("alice", null, expiry)
        assertFalse(empty.getBoolean("active"))
        assertTrue(empty.isNull("expiresAt"))
        assertFalse(AccountSnapshot.decision("alice", JSONObject(member.toString()).put("active", false), null).getBoolean("active"))
    }
}
