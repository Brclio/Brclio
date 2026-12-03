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

    @Test fun pythonPublicStreamsSurviveOptionalLocalSupplement() {
        val free = "https://sns-video-bd.xhscdn.com/stream/python.mp4"
        val local = "https://sns-video-bd.xhscdn.com/spectrum/local-live.mp4"
        val original = "https://sns-video-bd.xhscdn.com/spectrum/original.mp4"
        fun parsed(id: String, publicUrl: String) = JSONObject().put("noteId", id)
            .put("videos", JSONArray().put(JSONObject().put("url", publicUrl)))
        val gate = XhsMemberMedia { false }
        gate.present(parsed("first", free))
        gate.present(parsed("different", local), appendPublic = true)
        assertTrue(gate.isPublic(free))
        assertFalse(gate.isPublic(local))
        gate.present(parsed("", free).put("originalVideos", JSONArray().put(JSONObject().put("url", original))))
        val supplement = parsed("first", local)
        supplement.getJSONArray("videos").put(JSONObject().put("url", original))
        val visible = gate.present(supplement, appendPublic = true)
        assertTrue(gate.isPublic(free))
        assertTrue(gate.isPublic(local))
        assertFalse(gate.isPublic(original))
        assertFalse(visible.getJSONArray("videos").toString().contains("original.mp4"))
        gate.present(parsed("next", local))
        assertFalse(gate.isPublic(free))
    }
}
