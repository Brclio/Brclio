package com.brclio.toolbox

import android.content.res.AssetManager
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import org.json.JSONArray
import org.json.JSONObject

/** The WebView and native player use the same packaged catalog, covers and cue times. */
internal class ParentingAudioLibrary(private val assets: AssetManager) {
    private fun script(name: String) = assets.open("web/$name.js").bufferedReader().use { it.readText() }

    private val tracks = JSONArray(script("parenting-catalog")
        .substringAfter("const parentingTracks = ").substringBefore(";\n")).let { rows ->
        buildMap {
            for (index in 0 until rows.length()) {
                val row = rows.getJSONObject(index)
                if (!row.isNull("audio")) put(row.getString("id"), row)
            }
        }
    }
    private val packs = mutableMapOf<String, JSONObject>()

    fun contains(id: String) = id in tracks

    fun mediaItem(id: String): MediaItem {
        val row = tracks.getValue(id)
        val metadata = MediaMetadata.Builder().setTitle(row.getString("title"))
            .setArtist(row.getString("artist")).setAlbumArtist(row.getString("artist")).setAlbumTitle(row.optString("category"))
            .setArtworkUri(android.net.Uri.parse("asset:///web/" + row.getString("cover"))).build()
        return MediaItem.Builder().setMediaId(id).setUri(row.getString("audio")).setMediaMetadata(metadata).build()
    }

    fun duration(id: String) = tracks[id]?.optDouble("duration", 0.0) ?: 0.0

    /** Return the visible line and the delay until the next change, including instrumental gaps. */
    fun lyric(id: String, positionMs: Long, mode: String): Pair<String?, Long?> {
        val packName = if (id.startsWith("erge-")) "original" else "singles"
        val pack = packs.getOrPut(packName) {
            val source = script("parenting-lyrics-$packName")
            JSONObject(source.substringAfter(" = ").substringBeforeLast(";"))
        }
        val lines = pack.getJSONObject("tracks").optJSONArray(id) ?: return null to null
        var low = 0
        var high = lines.length() / 3
        while (low < high) {
            val mid = (low + high) / 2
            if (lines.getLong(mid * 3) <= positionMs) low = mid + 1 else high = mid
        }
        val previous = (low - 1) * 3
        if (previous >= 0 && positionMs < lines.getLong(previous + 1)) {
            val phrase = pack.getJSONArray("phrases").getJSONArray(lines.getInt(previous + 2))
            val en = phrase.optString(0)
            val zh = phrase.optString(1)
            val text = when (mode) {
                "zh" -> zh
                "en" -> en
                else -> (if (tracks[id]?.optString("language") == "zh") listOf(zh, en) else listOf(en, zh))
                    .filter { it.isNotBlank() }.distinct().joinToString(" · ")
            }
            return text.ifBlank { null } to (lines.getLong(previous + 1) - positionMs)
        }
        return null to (if (low * 3 < lines.length()) lines.getLong(low * 3) - positionMs else null)
    }
}
