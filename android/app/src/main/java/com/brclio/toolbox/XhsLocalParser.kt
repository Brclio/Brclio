package com.brclio.toolbox

import android.annotation.SuppressLint
import android.app.Activity
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewCompat
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

/** Use the shipped JS parser without handing the original page or its media URLs to the app UI. */
internal object XhsLocalParser {
    private const val ORIGIN = "https://brclio-xhs-parser.invalid"
    private const val PAGE = """<!doctype html><meta charset="utf-8"><script type="module">
      import {extractNoteId, parseNoteHtml} from '/parser.js';
      try {
        const page = await (await fetch('/note')).json();
        const noteId = extractNoteId(page.finalUrl) || extractNoteId(page.requestUrl);
        if (!noteId) throw new Error('无法识别当前笔记 ID。');
        const note = parseNoteHtml(page.html, {noteId});
        result.postMessage(JSON.stringify({...note, noteId, sourceUrl:page.finalUrl}));
      } catch (e) { result.postMessage(JSON.stringify({error:e.message})); }
    </script>"""

    // Called on a media worker. The separate WebView accepts only these three local
    // resources, executes trusted packaged code, and parses the remote HTML as text.
    @SuppressLint("SetJavaScriptEnabled")
    fun parse(activity: Activity, page: JSONObject): JSONObject {
        val payload = page.toString().toByteArray(Charsets.UTF_8)
        val result = CompletableFuture<JSONObject>()
        var browser: WebView? = null
        activity.runOnUiThread {
            if (result.isDone) return@runOnUiThread
            runCatching {
                val view = WebView(activity)
                browser = view
                view.settings.javaScriptEnabled = true
                view.settings.cacheMode = android.webkit.WebSettings.LOAD_NO_CACHE
                view.settings.allowFileAccess = false
                view.settings.allowContentAccess = false
                view.webViewClient = object : WebViewClient() {
                    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                        val url = request.url.toString()
                        if (request.method == "GET") when (url) {
                            "$ORIGIN/parser" -> return WebResourceResponse("text/html", "UTF-8", PAGE.byteInputStream())
                            "$ORIGIN/parser.js" -> return WebResourceResponse("text/javascript", "UTF-8", activity.assets.open("web/xhs/lib/xhs-parser.js"))
                            "$ORIGIN/note" -> return WebResourceResponse("application/json", "UTF-8", 200, "OK", mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(payload))
                        }
                        return WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                    }
                    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
                }
                WebViewCompat.addWebMessageListener(view, "result", setOf(ORIGIN)) { _, message, _, main, _ ->
                    if (main) runCatching { JSONObject(message.data ?: "") }
                        .onSuccess { result.complete(it) }.onFailure { result.completeExceptionally(it) }
                }
                view.loadUrl("$ORIGIN/parser")
            }.onFailure { result.completeExceptionally(it) }
        }
        try {
            val parsed = result.get(30, TimeUnit.SECONDS)
            check(!parsed.has("error")) { parsed.optString("error", "本地解析失败。") }
            return parsed
        } finally {
            result.cancel(false)
            activity.runOnUiThread { browser?.destroy() }
        }
    }
}
