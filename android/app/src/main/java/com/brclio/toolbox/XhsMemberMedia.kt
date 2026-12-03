package com.brclio.toolbox

import org.json.JSONArray
import org.json.JSONObject

/** The native parsers alone may register public playback files and Live Photos. */
internal class XhsMemberMedia(private val hasOriginals: () -> Boolean) {
    @Volatile private var publicUrls = emptySet<String>()

    private var primaryNoteId: String? = null
    private var primaryPublic = emptySet<String>()
    private var primaryOriginals = emptySet<String>()

    private fun objects(items: JSONArray?) =
        (0 until (items?.length() ?: 0)).mapNotNull { index -> items?.optJSONObject(index) }

    private fun urls(item: JSONObject): List<String> {
        val backup = item.optJSONArray("backupUrls")
        return listOf(item.optString("url")) + (0 until (backup?.length() ?: 0)).map { backup!!.optString(it) }
    }

    private fun mediaKey(url: String): String = runCatching {
        val uri = java.net.URI(url).normalize()
        uri.host.lowercase() + uri.rawPath
    }.getOrDefault(url)

    fun present(note: JSONObject, appendPublic: Boolean = false): JSONObject {
        val noteId = note.optString("noteId")
        val supplemental = appendPublic && primaryNoteId != null
        // The UI accepts local results when Python omitted the ID. It ignores
        // a supplement for a different ID and retains its original Python note.
        val matchesPrimary = supplemental && (primaryNoteId.isNullOrBlank() || noteId == primaryNoteId)
        val originals = objects(note.optJSONArray("originalVideos"))
        val localOriginals = originals.flatMap(::urls).map(::mediaKey).toSet()
        val denied = if (matchesPrimary) primaryOriginals + localOriginals else localOriginals
        fun publicCandidate(item: JSONObject): JSONObject? {
            val candidates = urls(item)
            val allowed = candidates.filter { it.isNotBlank() && mediaKey(it) !in denied }
            if (allowed.isEmpty()) return null
            if (allowed.size != candidates.size) item.put("url", allowed.first()).put("backupUrls", JSONArray(allowed.drop(1)))
            return item
        }
        val videos = objects(note.optJSONArray("videos")).mapNotNull(::publicCandidate)
        val images = objects(note.optJSONArray("images")).mapNotNull(::publicCandidate)
        for (image in images) image.optJSONObject("liveVideo")?.let { image.put("liveVideo", publicCandidate(it) ?: JSONObject.NULL) }
        note.put("videos", JSONArray(videos)).put("images", JSONArray(images))
            .put("videoCount", videos.size).put("count", images.size)
        val public = (videos + images + images.mapNotNull { it.optJSONObject("liveVideo") }).flatMap(::urls)
        if (!supplemental) {
            primaryNoteId = noteId
            primaryPublic = public.takeLast(2048).toSet()
            primaryOriginals = localOriginals
            publicUrls = primaryPublic
        } else if (matchesPrimary) {
            publicUrls = (primaryPublic + public).filter { mediaKey(it) !in denied }.takeLast(2048).toSet()
        }
        if (originals.isNotEmpty() && !runCatching { hasOriginals() }.getOrDefault(false)) {
            note.put("originalVideoCount", maxOf(note.optInt("originalVideoCount"), originals.size))
            note.put("originalVideos", JSONArray()).put("hasOriginalVideo", true).put("originalLocked", true)
        }
        return note
    }

    fun isPublic(url: String) = url in publicUrls

    fun requireOriginal() {
        check(hasOriginals()) { "小红书原视频需要有效的 Brclio 会员，请在账号中查看会员。" }
    }
}
