package com.brclio.toolbox

import org.json.JSONObject
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test

class AccountPolicyTest {
    @Test fun confinesNativeRequestsToExactAccountOperations() {
        assertEquals("GET", AccountPolicy.validate(JSONObject().put("path", "/api/account/session")).method)
        assertEquals("PUT", AccountPolicy.validate(JSONObject().put("path", "/api/account/data").put("method", "PUT").put("body", JSONObject())).method)
        for (path in listOf("https://evil.example/api/account/login", "/api/account/device/poll", "/api/account/session?x=y", "/api/account/../login")) {
            assertThrows(IllegalArgumentException::class.java) { AccountPolicy.validate(JSONObject().put("path", path)) }
        }
        assertThrows(IllegalArgumentException::class.java) {
            AccountPolicy.validate(JSONObject().put("path", "/api/account/session").put("body", JSONObject()))
        }
        assertThrows(IllegalArgumentException::class.java) {
            AccountPolicy.validate(JSONObject().put("path", "/api/account/login").put("method", "POST").put("body", JSONObject().put("value", "字".repeat(50000))))
        }
    }
    @Test fun settingsAllowOnlyBoundedJsonAndRetainTheCurrentSession() {
        for ((path, method) in listOf("/api/account/profile" to "PUT", "/api/account/password" to "POST")) {
            val body = JSONObject().put("fixture", "value")
            val request = AccountPolicy.validate(JSONObject().put("path", path).put("method", method).put("body", body))
            assertEquals(body.toString(), request.body)
            assertTrue(request.cancelsBrowserLogin)
            assertFalse(request.changesAuth)
            for (invalidMethod in listOf("GET", "DELETE", "PATCH", method.lowercase(), if (method == "PUT") "POST" else "PUT")) {
                assertThrows(IllegalArgumentException::class.java) {
                    AccountPolicy.validate(JSONObject().put("path", path).put("method", invalidMethod).put("body", body))
                }
            }
            for (invalidPath in listOf("$path?x=y", "$path/", AccountPolicy.ORIGIN + path, path.replace("/api/", "//api/"), path.replace("/account/", "/account/%2e%2e/"))) {
                assertThrows(IllegalArgumentException::class.java) {
                    AccountPolicy.validate(JSONObject().put("path", invalidPath).put("method", method).put("body", body))
                }
            }
            for (invalidBody in listOf(JSONObject.NULL, JSONArray(), "fixture", JSONObject().put("nickname", "字".repeat(50000)))) {
                assertThrows(IllegalArgumentException::class.java) {
                    AccountPolicy.validate(JSONObject().put("path", path).put("method", method).put("body", invalidBody))
                }
            }
        }
        val session = AccountPolicy.validate(JSONObject().put("path", "/api/account/session"))
        assertFalse(session.cancelsBrowserLogin)
        assertFalse(session.changesAuth)
        for (path in listOf("/api/account/login", "/api/account/register", "/api/account/logout")) {
            val request = AccountPolicy.validate(JSONObject().put("path", path).put("method", "POST"))
            assertTrue(request.cancelsBrowserLogin)
            assertTrue(request.changesAuth)
        }
    }
    @Test fun unlinkRequiresAConfirmedProviderAndBoundAccount() {
        val input = JSONObject().put("path", AccountPolicy.UNLINK_PROVIDER).put("method", "POST")
        val body = JSONObject().put("confirmed", true).put("expectedUserId", "alice")
        for (provider in listOf("google", "github")) {
            val request = AccountPolicy.validate(input.put("body", body.put("provider", provider)))
            assertTrue(request.cancelsBrowserLogin)
            assertFalse(request.changesAuth)
        }
        for ((key, value) in listOf("confirmed" to false, "confirmed" to "true", "expectedUserId" to "", "expectedUserId" to 1, "provider" to "other")) {
            val invalid = JSONObject(body.toString()).put(key, value)
            assertThrows(IllegalArgumentException::class.java) { AccountPolicy.validate(input.put("body", invalid)) }
        }
        assertThrows(IllegalArgumentException::class.java) { AccountPolicy.validate(input.put("body", body).put("method", "GET")) }
    }
    @Test fun passwordDeviceChoiceRequiresExplicitServerConfirmation() {
        val path = AccountPolicy.PASSWORD_DEVICES
        val input = JSONObject().put("path", path).put("method", "POST")
        for (value in listOf("", "unknown", JSONObject.NULL)) {
            input.put("body", JSONObject().put("sessionPolicy", value))
            assertThrows(IllegalArgumentException::class.java) { AccountPolicy.validate(input) }
        }
        for (option in listOf("keepAll", "signOutAll")) {
            val request = AccountPolicy.validate(input.put("body", JSONObject().put("sessionPolicy", option)))
            assertTrue(request.cancelsBrowserLogin)
            assertFalse(request.changesAuth)
            assertThrows(IllegalStateException::class.java) {
                AccountPolicy.confirmPasswordSignOut(option, JSONObject().put("ok", true))
            }
        }
        val keep = JSONObject().put("ok", true).put("sessionPolicy", "keepAll")
        assertFalse(AccountPolicy.confirmPasswordSignOut("keepAll", keep))
        val revoke = JSONObject().put("ok", true).put("sessionPolicy", "signOutAll")
        for (value in listOf(false, "true", JSONObject.NULL)) {
            assertThrows(IllegalStateException::class.java) {
                AccountPolicy.confirmPasswordSignOut("signOutAll", revoke.put("signedOutAll", value))
            }
        }
        assertTrue(AccountPolicy.confirmPasswordSignOut("signOutAll", revoke.put("signedOutAll", true)))
        assertThrows(IllegalStateException::class.java) { AccountPolicy.confirmPasswordSignOut("keepAll", revoke) }
        assertFalse(AccountPolicy.confirmPasswordSignOut("", JSONObject().put("ok", true)))
    }
    @Test fun rewardsUseExactRoutesAndOptionalInvitationCodes() {
        for ((suffix, method) in listOf("rewards" to "GET", "invite" to "POST", "trial" to "POST")) {
            val path = "/api/account/membership/$suffix"
            val input = JSONObject().put("path", path).put("method", method)
            assertFalse(AccountPolicy.validate(input).changesAuth)
            assertThrows(IllegalArgumentException::class.java) { AccountPolicy.validate(input.put("path", "$path?x=y")) }
            assertThrows(IllegalArgumentException::class.java) {
                AccountPolicy.validate(input.put("path", path).put("method", if (method == "POST") "GET" else "POST"))
            }
        }
        assertNull(AccountPolicy.inviteCode(JSONObject()))
        assertEquals("ABCDEF987654", AccountPolicy.inviteCode(JSONObject().put("inviteCode", "abcdef987654")))
        for (invalid in listOf("123", "ABCDEF123456&next=x", "zzzzzzzzzzzz", 123456789012L, JSONObject.NULL)) {
            assertThrows(IllegalArgumentException::class.java) { AccountPolicy.inviteCode(JSONObject().put("inviteCode", invalid)) }
        }
    }
    @Test fun oauthUrlAndProofAreBoundToTrustedDeviceHandoff() {
        val id = "fixture_device_0123456789"
        for (provider in listOf("google", "github")) {
            val url = "${AccountPolicy.ORIGIN}/api/account/$provider/start?device=$id"
            val other = if (provider == "google") "github" else "google"
            assertTrue(AccountPolicy.validOAuthUrl(url, id, provider))
            for (invalid in listOf(
                url.replace("tools.brclio.com", "example.org"), url.replace("tools.", "user@tools."),
                url.replace("tools.brclio.com", "tools.brclio.com:443"), url.replace(id, "other"),
                "$url&device=$id", "$url&next=/", "$url#fragment", url.replace("/$provider/", "/$other/"),
            )) assertFalse(invalid, AccountPolicy.validOAuthUrl(invalid, id, provider))
        }
        assertFalse(AccountPolicy.validOAuthUrl("${AccountPolicy.ORIGIN}/api/account/custom/start?device=$id", id, "custom"))
        assertFalse(AccountPolicy.validOAuthUrl("${AccountPolicy.ORIGIN}/api/account/github/start?device=a&next=b", "a&next=b", "github"))
        assertEquals("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", AccountPolicy.challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"))
        assertTrue(AccountPolicy.verifier().matches(Regex("[A-Za-z0-9_-]{43}")))
        assertFalse(AccountPolicy.validToken("invalid\ntoken"))
    }
}
