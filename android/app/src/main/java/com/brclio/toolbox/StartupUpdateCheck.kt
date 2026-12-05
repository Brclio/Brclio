package com.brclio.toolbox

import android.content.Context
import java.util.concurrent.CompletableFuture
import org.json.JSONArray
import org.json.JSONObject

/** One metadata request per launch. Recreated WebViews can observe the same result. */
internal class StartupUpdateCheck private constructor(
    private val request: Lazy<CompletableFuture<UpdateRelease?>>,
    private val cancel: () -> Unit,
) {
    constructor(fetch: () -> UpdateRelease, cancel: () -> Unit) : this(lazy {
        CompletableFuture.supplyAsync {
            try { fetch() } catch (_: Exception) { null } finally { cancel() }
        }
    }, cancel)

    val result get() = request.value

    fun inFlight() = if (request.isInitialized()) result.takeUnless { it.isDone } else null

    // null means no request yet; an empty record means a request already ran or was in flight.
    fun savedResult(): String? {
        if (!request.isInitialized()) return null
        val release = result.getNow(null) ?: return ""
        fun asset(value: UpdateAsset) = JSONObject().put("name", value.name)
            .put("browser_download_url", value.url).put("size", value.size)
        val record = JSONObject().put("tag_name", release.version).put("body", release.notes.take(1600))
            .put("assets", JSONArray().put(asset(release.apk)).put(asset(release.checksums))).toString()
        return record.takeIf { it.length <= 16_384 }.orEmpty()
    }

    fun close() = cancel()

    companion object {
        fun restore(record: String): StartupUpdateCheck {
            val release = record.takeIf { it.isNotEmpty() }?.let {
                runCatching { UpdatePolicy.parseRelease(JSONObject(it)) }.getOrNull()
            }
            return StartupUpdateCheck(lazyOf(CompletableFuture.completedFuture(release)), {})
        }

        fun create(context: Context): StartupUpdateCheck {
            val network = UpdateTransport(context.applicationContext)
            return StartupUpdateCheck({ fetchRelease(System.currentTimeMillis() + 60_000L, network::fetchRelease) }, network::close)
        }

        internal fun fetchRelease(deadline: Long, fetch: (Long, String) -> UpdateRelease): UpdateRelease {
            try { return fetch(deadline, UpdateProxyConfig.ADDRESS) } catch (failure: UpdateNetworkFailure) {
                val useBackup = failure is UpdateConfigurationUnavailable ||
                    (failure is UpdateBootstrapFailure && failure.nextAddress == UpdateProxyConfig.FALLBACK_ADDRESS)
                if (!useBackup) throw failure
            }
            // Both failures originate in bootstrap, before the GitHub metadata request.
            return fetch(deadline, UpdateProxyConfig.FALLBACK_ADDRESS)
        }
    }
}
