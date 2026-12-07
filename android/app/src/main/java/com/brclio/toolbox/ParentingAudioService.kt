package com.brclio.toolbox

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import org.json.JSONArray
import org.json.JSONObject

@androidx.annotation.OptIn(UnstableApi::class)
class ParentingAudioService : MediaSessionService() {
    private lateinit var player: ExoPlayer
    private lateinit var session: MediaSession
    private val library by lazy { ParentingAudioLibrary(assets) }
    private val handler = Handler(Looper.getMainLooper())
    private val updateLyric = Runnable { refreshLyric() }
    private var queue = emptyList<String>()
    private var token = ""
    private var lyricMode = "both"
    private var filter = JSONObject()

    override fun onCreate() {
        super.onCreate()
        val audio = AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build()
        player = ExoPlayer.Builder(this)
            .setAudioAttributes(audio, true)
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_LOCAL)
            .build()
        val openPlayer = Intent(this, MainActivity::class.java).setAction(OPEN_PLAYER)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val pending = PendingIntent.getActivity(this, 0, openPlayer, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val controls = object : MediaSession.Callback {
            override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult {
                // Queue and URLs come from the packaged catalog. System clients operate its transport controls.
                val commands = MediaSession.ConnectionResult.DEFAULT_PLAYER_COMMANDS.buildUpon()
                    .remove(Player.COMMAND_CHANGE_MEDIA_ITEMS).remove(Player.COMMAND_SET_MEDIA_ITEM)
                    .remove(Player.COMMAND_SET_SPEED_AND_PITCH).remove(Player.COMMAND_SET_SHUFFLE_MODE)
                    .remove(Player.COMMAND_SET_REPEAT_MODE).build()
                return MediaSession.ConnectionResult.AcceptedResultBuilder(session).setAvailablePlayerCommands(commands).build()
            }
        }
        session = MediaSession.Builder(this, player).setSessionActivity(pending).setCallback(controls).build()
        addSession(session)
        player.addListener(object : Player.Listener {
            override fun onEvents(player: Player, events: Player.Events) {
                if (instance !== this@ParentingAudioService) return
                if (events.contains(Player.EVENT_PLAYBACK_STATE_CHANGED) && player.playbackState == Player.STATE_IDLE &&
                    player.playerError == null && player.currentMediaItem != null) {
                    this@ParentingAudioService.player.clearMediaItems()
                    queue = emptyList()
                    stopSelf()
                }
                if (events.containsAny(Player.EVENT_PLAYBACK_STATE_CHANGED, Player.EVENT_PLAY_WHEN_READY_CHANGED,
                        Player.EVENT_IS_PLAYING_CHANGED, Player.EVENT_MEDIA_ITEM_TRANSITION, Player.EVENT_POSITION_DISCONTINUITY,
                        Player.EVENT_PLAYER_ERROR, Player.EVENT_VOLUME_CHANGED, Player.EVENT_REPEAT_MODE_CHANGED)) {
                    listener?.invoke(snapshot())
                    refreshLyric()
                }
            }
        })
        instance = this
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo) = session

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action != COMMAND) return super.onStartCommand(intent, flags, startId)
        val input = JSONObject(intent.getStringExtra("input") ?: "{}")
        if (input.optString("action") == "play" && pendingPlay == input.optString("token")) pendingPlay = null
        applyCommand(input, startId)
        return START_NOT_STICKY
    }

    private fun applyCommand(input: JSONObject, startId: Int) {
        val action = input.optString("action")
        val id = input.optString("id")
        if (action !in setOf("play", "stop") && id != player.currentMediaItem?.mediaId) return
        if (action == "play" || action == "queue") {
            val source = input.optJSONObject("filter")
            filter = JSONObject().put("search", source?.optString("search").orEmpty())
                .put("language", source?.optString("language").orEmpty())
        }
        when (action) {
            "play" -> {
                if (!library.contains(id)) {
                    if (player.currentMediaItem == null) stopSelfResult(startId)
                    return
                }
                token = input.optString("token")
                lyricMode = input.optString("mode", lyricMode)
                val same = player.currentMediaItem?.mediaId == id
                val seek = input.optDouble("position").takeIf { it.isFinite() }?.let { (it * 1000).toLong().coerceAtLeast(0) }
                setQueue(id, input.optJSONArray("queue"), seek)
                player.repeatMode = if (input.optBoolean("repeat")) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
                player.volume = if (input.optBoolean("muted")) 0f else 1f
                if (same && seek == null && player.playbackState == Player.STATE_ENDED) player.seekTo(0)
                if (player.playbackState == Player.STATE_IDLE) player.prepare()
                player.play()
            }
            "pause" -> player.pause()
            "seek" -> player.seekTo((input.optDouble("position", 0.0) * 1000).toLong().coerceAtLeast(0))
            "settings" -> {
                if (input.has("repeat")) player.repeatMode = if (input.getBoolean("repeat")) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
                if (input.has("muted")) player.volume = if (input.getBoolean("muted")) 0f else 1f
                if (input.has("mode")) { lyricMode = input.optString("mode"); refreshLyric() }
            }
            "queue" -> setQueue(id, input.optJSONArray("queue"), null)
            "stop" -> {
                player.stop()
                player.clearMediaItems()
                queue = emptyList()
                token = input.optString("token")
                stopSelfResult(startId)
            }
        }
        listener?.invoke(snapshot())
    }

    private fun setQueue(id: String, requested: JSONArray?, position: Long?) {
        val filtered = buildList {
            if (requested != null) for (i in 0 until minOf(requested.length(), 4096)) {
                val key = requested.optString(i)
                if (library.contains(key)) add(key)
            }
        }.distinct()
        val ids = if (id in filtered) filtered else listOf(id)
        val current = player.currentMediaItem?.mediaId
        val index = ids.indexOf(id)
        if (ids != queue) {
            if (current == id) {
                // Keep the active media source, decoder and buffered bytes when a filter changes.
                val oldIndex = player.currentMediaItemIndex
                player.removeMediaItems(oldIndex + 1, player.mediaItemCount)
                player.removeMediaItems(0, oldIndex)
                player.addMediaItems(0, ids.take(index).map(library::mediaItem))
                player.addMediaItems(ids.drop(index + 1).map(library::mediaItem))
                if (position != null) player.seekTo(position)
            } else {
                player.setMediaItems(ids.map(library::mediaItem), index, position ?: 0)
            }
            queue = ids
        } else if (current != id || position != null) {
            player.seekTo(index, position ?: 0)
        }
    }

    private fun refreshLyric() {
        handler.removeCallbacks(updateLyric)
        val item = player.currentMediaItem ?: run { ParentingLyricsOverlay.clear(); return }
        val (line, delay) = library.lyric(item.mediaId, player.currentPosition, lyricMode)
        val metadata = item.mediaMetadata
        ParentingLyricsOverlay.update(metadata.title?.toString().orEmpty(), line)
        // System UI displays ARTIST on Android 13+, while older controllers can use DISPLAY_SUBTITLE.
        val subtitle = line ?: metadata.albumArtist?.toString()
        if (subtitle != metadata.subtitle?.toString()) {
            val updated = metadata.buildUpon().setDisplayTitle(metadata.title).setSubtitle(subtitle).setArtist(subtitle).build()
            player.replaceMediaItem(player.currentMediaItemIndex, item.buildUpon().setMediaMetadata(updated).build())
        }
        if (player.isPlaying && delay != null) handler.postDelayed(updateLyric, delay.coerceAtLeast(35))
    }

    private fun snapshot(): JSONObject {
        val id = player.currentMediaItem?.mediaId ?: return idle().put("token", token)
        val status = when {
            player.playerError != null -> "error"
            player.playbackState == Player.STATE_ENDED -> "ended"
            player.isPlaying -> "playing"
            player.playWhenReady && player.playbackState == Player.STATE_BUFFERING -> "loading"
            else -> "paused"
        }
        return JSONObject().put("id", id).put("status", status).put("token", token)
            .put("position", player.currentPosition.coerceAtLeast(0) / 1000.0)
            .put("duration", if (player.duration > 0) player.duration / 1000.0 else library.duration(id))
            .put("muted", player.volume == 0f).put("repeat", player.repeatMode == Player.REPEAT_MODE_ONE)
            .put("mode", lyricMode)
    }

    override fun onDestroy() {
        handler.removeCallbacks(updateLyric)
        ParentingLyricsOverlay.clear()
        instance = null
        listener?.invoke(idle().put("token", token))
        session.release()
        player.release()
        super.onDestroy()
    }

    companion object {
        const val OPEN_PLAYER = "com.brclio.toolbox.OPEN_MUSIC_PLAYER"
        private const val COMMAND = "com.brclio.toolbox.PARENTING_AUDIO"
        private var instance: ParentingAudioService? = null
        private var pendingPlay: String? = null
        internal var listener: ((JSONObject) -> Unit)? = null

        private fun idle() = JSONObject().put("id", "").put("status", "idle").put("position", 0).put("duration", 0)

        internal fun request(context: Context, input: JSONObject): JSONObject {
            val action = input.getString("action")
            if (action == "state") {
                val service = instance
                return (service?.snapshot()?.put("filter", service.filter) ?: idle()).put("pending", pendingPlay != null)
            }
            require(action in setOf("play", "pause", "stop", "seek", "settings", "queue")) { "未知播放操作。" }
            if (action == "play" || instance != null || pendingPlay != null) {
                val intent = Intent(context, ParentingAudioService::class.java).setAction(COMMAND).putExtra("input", input.toString())
                context.startService(intent)
                if (action == "play") pendingPlay = input.optString("token")
            }
            return JSONObject().put("ok", true)
        }
    }
}
