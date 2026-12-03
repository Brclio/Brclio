package com.brclio.toolbox

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class XhsMemberMediaTest {
    @Test fun guestGetsOnlyPublicCandidatesIncludingBackupAndLivePhotoLinks() {
        val paid = "https://sns-video-bd.xhscdn.com/spectrum/original.mp4"
        val backup = paid.replace("original", "alternate")
        val free = paid.replace("spectrum/original", "stream/free")
        val image = "https://ci.xiaohongshu.com/photo"
        fun video(url: String, vararg others: String) = JSONObject().put("url",url).put("backupUrls",JSONArray(others.toList()))
        val note = JSONObject().put("originalVideos",JSONArray().put(video(paid,backup)))
            .put("videos",JSONArray().put(video(paid + "?token=two",free,backup)).put(video(backup)))
            .put("images",JSONArray().put(video(image).put("liveVideo",video(free,paid))))
        val gate = XhsMemberMedia { false }
        val visible = gate.present(note)
        assertFalse(visible.toString().contains("spectrum"))
        assertTrue(visible.getBoolean("originalLocked"))
        assertEquals(free, visible.getJSONArray("videos").getJSONObject(0).getString("url"))
        assertTrue(gate.isPublic(free))
        assertFalse(gate.isPublic(paid))
        assertFalse(gate.isPublic(backup))
    }
}
