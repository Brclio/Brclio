package com.brclio.toolbox

import org.json.JSONArray
import org.json.JSONObject

/** The native parsers alone may register public playback files and Live Photos. */
internal class XhsMemberMedia(private val hasOriginals: () -> Boolean) {
    @Volatile private var publicUrls = emptySet<String>()

    private var lastNote = ""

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
        val originals = objects(note.optJSONArray("originalVideos"))
        val denied = originals.flatMap(::urls).map(::mediaKey).toSet()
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
        val noteId = note.optString("noteId")
        val previous = if (appendPublic && noteId.isNotBlank() && noteId == lastNote) publicUrls else emptySet()
        publicUrls = (previous + public).filter { mediaKey(it) !in denied }.takeLast(2048).toSet()
        lastNote = noteId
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
