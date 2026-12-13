package com.brclio.toolbox

import android.app.Activity
import android.app.ActivityManager
import android.app.Dialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.widget.TextView
import android.widget.FrameLayout
import android.view.ViewGroup
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File

class MainActivity : Activity() {
    private lateinit var webView: WebView
    private val preferences by lazy { getSharedPreferences("brclio-settings", MODE_PRIVATE) }
    private var pageReady = false
    private var pendingPickerId: String? = null
    private var pendingPickerKind = "file"
    private var incomingPaths = JSONArray()
    private var updater: AndroidUpdater? = null
    private lateinit var startupCheck: StartupUpdateCheck
    private val accountLaunch by lazy { lastNonConfigurationInstance as? AccountLaunch ?: AccountLaunch() }
    private var account: AndroidAccount? = null
    private var xhs: AndroidXhs? = null
    private var incomingXhsText = ""
    private var xhsFileCallback: ValueCallback<Array<Uri>>? = null
    private var fullscreenVideo: Dialog? = null
    private var openMusicPlayer = false
    private val musicListener: (JSONObject) -> Unit = { state ->
        if (pageReady) webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('brclio:android-audio',{detail:$state}));", null)
    }
    private val lyricsVisibilityListener: (Boolean) -> Unit = { visible ->
        if (pageReady) webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('brclio:desktop-lyrics-visibility',{detail:{visible:$visible}}));", null)
    }
    private val videoCache = lazy {
        val catalog = assets.open("core/parenting-videos.json").bufferedReader().use { ParentingVideoCache.readCatalog(it.readText()) }
        ParentingVideoCache(File(cacheDir, "parenting-videos"), catalog)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // A task can outlive its Activity when Android reclaims a background screen.
        if (savedInstanceState == null) {
            startupChecks.remove(taskId)?.close()
            if (startupChecks.isNotEmpty()) {
                @Suppress("DEPRECATION")
                val recentIds = runCatching { getSystemService(ActivityManager::class.java).appTasks.map { it.taskInfo.persistentId } }
                recentIds.onSuccess { ids -> for (id in startupChecks.keys - ids) startupChecks.remove(id)?.close() }
            }
        }
        startupCheck = startupChecks.getOrPut(taskId) {
            val record = savedInstanceState?.getString(STARTUP_UPDATE_RESULT)
            when {
                record != null -> StartupUpdateCheck.restore(record)
                intent.action == UpdateRelaunchReceiver.ACTION_RETURN_AFTER_UPDATE -> StartupUpdateCheck.restore("")
                else -> StartupUpdateCheck.create(this)
            }
        }
        webView = WebView(this)
        webView.setBackgroundColor(Color.rgb(244, 243, 238))
        val container = FrameLayout(this).apply {
            setBackgroundColor(Color.rgb(244, 243, 238))
            addView(webView, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        setContentView(container)

        // Android 15 enforces edge-to-edge. Keep the web app clear of system bars/keyboard.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            container.setOnApplyWindowInsetsListener { view, insets ->
                val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
                insets
            }
        }

        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            setContentView(TextView(this).apply {
                setText(R.string.webview_update)
                gravity = Gravity.CENTER
                textSize = 18f
                setPadding(32, 32, 32, 32)
            })
            return
        }

        configureWebView()
        acceptIntent(intent)
        webView.isFocusableInTouchMode = true
        webView.requestFocus()
        webView.loadUrl("$LOCAL_ORIGIN/assets/web/index.html")
    }

    @Suppress("SetJavaScriptEnabled")
    private fun configureWebView() {
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        xhs() // Prepare local media state on the UI thread before asset requests.
        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
        webView.webViewClient = object : WebViewClientCompat() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                if (!request.isForMainFrame && request.url.scheme == "https" &&
                    request.url.encodedAuthority == "appassets.androidplatform.net" &&
                    request.url.encodedPath.orEmpty().startsWith("/parenting-video/")) {
                    return parentingVideoRequest(request)
                }
                xhs?.intercept(request)?.let { return it }
                if (isLocal(request.url)) {
                    loader.shouldInterceptRequest(request.url)?.let { return it }
                }
                // Stream only catalog media through WebView so HTTP ranges and seeking work.
                if (!request.isForMainFrame && request.method == "GET" && isParentingMedia(request.url)) return null
                return WebResourceResponse(
                    "text/plain", "UTF-8", 403, "Blocked", emptyMap(),
                    ByteArrayInputStream(ByteArray(0)),
                )
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (isLocal(request.url)) return false
                if (request.isForMainFrame && request.hasGesture() &&
                    request.url.scheme in setOf("https", "http")) {
                    runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }
                }
                return true
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (!isLocal(Uri.parse(url))) return
                pageReady = true
                flushIncomingPaths()
                flushIncomingXhs()
                flushMusicNavigation()
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                if (fullscreenVideo != null) {
                    callback.onCustomViewHidden()
                    return
                }
                val dialog = Dialog(this@MainActivity, android.R.style.Theme_Material_NoActionBar_Fullscreen)
                dialog.setContentView(view)
                dialog.setOnDismissListener {
                    fullscreenVideo = null
                    callback.onCustomViewHidden()
                }
                fullscreenVideo = dialog
                dialog.show()
            }

            override fun onHideCustomView() {
                fullscreenVideo?.dismiss()
            }

            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                if (!isLocal(Uri.parse(view.url))) return false
                xhsFileCallback?.onReceiveValue(null)
                xhsFileCallback = callback
                return try {
                    startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE); type = "*/*"
                        putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("image/*", "video/*"))
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    }, XHS_FILES)
                    true
                } catch (_: Exception) { xhsFileCallback = null; callback.onReceiveValue(null); true }
            }
        }

        // Unlike addJavascriptInterface, this bridge is restricted to the local origin
        // and rejects frames. Remote navigation is also blocked above.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(
                webView, "AndroidBridge", setOf(LOCAL_ORIGIN),
            ) { _, message, sourceOrigin, isMainFrame, _ ->
                if (isMainFrame && sourceOrigin.toString().trimEnd('/') == LOCAL_ORIGIN) {
                    message.data?.let { processMessage(it) }
                }
            }
        }
    }

    private fun processMessage(raw: String) {
        if (raw.length > 1_048_576) return
        val request = runCatching { JSONObject(raw) }.getOrNull() ?: return
        val id = request.optString("id").takeIf { it.isNotEmpty() && it.length <= 128 } ?: return
        val payload = request.optJSONObject("payload") ?: JSONObject()
        try {
            when (request.optString("method")) {
                "parentingAudio" -> resolve(id, ParentingAudioService.request(this, payload))
                "getDesktopLyricsVisible" -> resolve(id, JSONObject().put("visible", ParentingLyricsOverlay.visible))
                "setDesktopLyricsVisible" -> resolve(id, JSONObject().put("visible",
                    ParentingLyricsOverlay.setVisible(this, payload.getBoolean("visible"))))
                "releaseParentingVideo" -> {
                    if (videoCache.isInitialized()) videoCache.value.cancel(payload.optString("id"))
                    resolve(id, JSONObject().put("ok", true))
                }
                "xhsRequest" -> xhs().request(payload.optString("action"), payload.optJSONObject("input") ?: JSONObject()) { result, error -> resolve(id, result, error) }
                "accountRequest" -> account().request(payload) { result, error -> resolve(id, result, error) }
                "openMembershipCheckout" -> {
                    val url = payload.getString("url")
                    require(AccountPolicy.validCheckout(url)) { "收银台地址无效。" }
                    try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE)) }
                    catch (_: Exception) { error("系统浏览器未能打开收银台。") }
                    resolve(id, JSONObject().put("opened", true))
                }
                "accountGoogle" -> account().oauth("google") { result, error -> resolve(id, result, error) }
                "accountOAuth" -> account().oauth(payload.optString("provider"), inviteCode = AccountPolicy.inviteCode(payload)) { result, error -> resolve(id, result, error) }
                "accountLinkOAuth" -> account().oauth(payload.getString("provider"), payload.getString("expectedUserId")) { result, error -> resolve(id, result, error) }
                "accountConfirmLinkOAuth" -> account().confirmLinkOAuth(payload.getString("provider"), payload.getString("expectedUserId")) { result, error -> resolve(id, result, error) }
                "accountCancelGoogle", "accountCancelOAuth" -> resolve(id, account().cancelOAuth())
                "getPlatform" -> resolve(id, JSONObject()
                    .put("platform", "android")
                    .put("version", BuildConfig.VERSION_NAME)
                    .put("capabilities", JSONObject()
                        .put("filePicker", true)
                        .put("folderPicker", true)
                        .put("systemIntegration", false)))
                "getSettings" -> resolve(id, readSettings())
                "saveSettings" -> {
                    val settings = Settings.normalize(payload.optJSONObject("settings") ?: payload)
                    if (!preferences.edit().putString("settings", settings.toString()).commit()) {
                        error("无法保存设置，请重试。")
                    }
                    resolve(id, settings)
                }
                "pickPaths" -> launchPicker(id, payload.optString("kind", "file"))
                "copyText" -> {
                    val text = payload.optString("text")
                    require(text.length <= 524_288) { "复制内容过长。" }
                    val clipboard = getSystemService(CLIPBOARD_SERVICE) as ClipboardManager
                    clipboard.setPrimaryClip(ClipData.newPlainText("${getString(R.string.app_name)}路径", text))
                    resolve(id, JSONObject().put("ok", true))
                }
                "getIntegrationStatus" -> resolve(id, integrationStatus())
                "setIntegration" -> resolve(id, error = "Android 不支持向系统文件管理器统一添加右键菜单。请使用文件选择或分享至 ${getString(R.string.app_name)}。")
                "checkForUpdates" -> updater().check(startupCheck.inFlight()) { result, error -> resolve(id, result, error) }
                "checkForStartupUpdate" -> startupCheck.result.thenAccept { release ->
                    runOnUiThread {
                        if (!isFinishing && !isDestroyed) resolve(id, updater().acceptStartupRelease(release))
                    }
                }
                "downloadUpdate" -> updater().download { result, error -> resolve(id, result, error) }
                "installUpdate" -> {
                    check(xhs?.isBusy() != true) { "请先完成或取消小红书解析、保存或复制，再安装更新。" }
                    updater().install { result, error -> resolve(id, result, error) }
                }
                "getUpdateProxyState" -> resolve(id, updater().getUpdateProxyState())
                "setUpdateProxyEnabled" -> {
                    require(payload.opt("enabled") is Boolean) { "更新代理开关必须是布尔值。" }
                    resolve(id, updater().setUpdateProxyEnabled(payload.getBoolean("enabled")))
                }
                else -> resolve(id, error = "未知操作。")
            }
        } catch (exception: Exception) {
            resolve(id, error = exception.message ?: "操作失败，请重试。")
        }
    }

    private fun readSettings(): JSONObject {
        val saved = runCatching { JSONObject(preferences.getString("settings", "{}") ?: "{}") }
            .getOrDefault(JSONObject())
        return Settings.normalize(saved)
    }

    private fun xhs(): AndroidXhs = xhs ?: AndroidXhs(this, account()::canDownloadOriginal) { event ->
        if (pageReady) webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('brclio:xhs',{detail:$event}));", null)
    }.also { xhs = it }

    private fun flushIncomingXhs() {
        if (!pageReady || incomingXhsText.isEmpty()) return
        val text = incomingXhsText; incomingXhsText = ""
        webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('brclio:xhs-share',{detail:{text:${JSONObject.quote(text)}}}));", null)
    }

    private fun account(): AndroidAccount = account ?: AndroidAccount(this, accountLaunch) { xhs?.accountChanged() }.also { account = it }

    private fun updater(): AndroidUpdater = updater ?: AndroidUpdater(this) { state ->
        if (pageReady) webView.evaluateJavascript(
            "window.dispatchEvent(new CustomEvent('brclio:update',{detail:$state}));", null,
        )
    }.also { updater = it }

    private fun integrationStatus() = JSONObject()
        .put("supported", false)
        .put("enabled", false)
        .put("message", "选择文件或文件夹，或从文件管理器分享至 ${getString(R.string.app_name)}。长按应用内的路径即可复制。")

    @Suppress("DEPRECATION")
    private fun launchPicker(id: String, kind: String) {
        val pickerKind = PickerKind.fromWebKind(kind)
        check(pendingPickerId == null) { "请先完成当前文件选择。" }
        val folder = pickerKind == PickerKind.DIRECTORY
        val picker = Intent(if (folder) Intent.ACTION_OPEN_DOCUMENT_TREE else Intent.ACTION_OPEN_DOCUMENT).apply {
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            if (!folder) {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            }
        }
        pendingPickerId = id
        pendingPickerKind = if (folder) "directory" else "file"
        try {
            startActivityForResult(picker, PICK_PATHS)
        } catch (exception: Exception) {
            pendingPickerId = null
            throw exception
        }
    }

    @Deprecated("Activity result compatibility for Android 8+, no AndroidX Activity dependency needed.")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == XHS_FILES) {
            val callback = xhsFileCallback; xhsFileCallback = null
            callback?.onReceiveValue(if (resultCode == RESULT_OK && data != null) selectedUris(data).filter { it.scheme == "content" }.toTypedArray() else null)
            return
        }
        if (xhs?.onActivityResult(requestCode, resultCode, data) == true) return
        if (requestCode != PICK_PATHS) return
        val id = pendingPickerId ?: return
        pendingPickerId = null
        if (resultCode != RESULT_OK || data == null) {
            resolve(id, JSONArray())
            return
        }
        val paths = JSONArray()
        selectedUris(data).forEach { uri -> paths.put(pathRecord(uri, pendingPickerKind)) }
        resolve(id, paths)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        acceptIntent(intent)
        flushIncomingPaths()
        flushIncomingXhs()
        flushMusicNavigation()
    }

    override fun onStart() {
        super.onStart()
        ParentingAudioService.listener = musicListener
        ParentingLyricsOverlay.onVisibilityChanged = lyricsVisibilityListener
        lyricsVisibilityListener(ParentingLyricsOverlay.visible)
    }

    override fun onStop() {
        if (ParentingAudioService.listener === musicListener) ParentingAudioService.listener = null
        if (ParentingLyricsOverlay.onVisibilityChanged === lyricsVisibilityListener) ParentingLyricsOverlay.onVisibilityChanged = null
        super.onStop()
    }

    private fun flushMusicNavigation() {
        if (!openMusicPlayer || !pageReady) return
        openMusicPlayer = false
        webView.evaluateJavascript("""
            (() => {
                const open = () => window.dispatchEvent(new CustomEvent('brclio:navigate', {detail:{name:'parenting',music:true}}));
                if (document.body.dataset.ready === 'true') { open(); return; }
                const observer = new MutationObserver(() => {
                    if (document.body.dataset.ready === 'true') { observer.disconnect(); open(); }
                });
                observer.observe(document.body, {attributes:true, attributeFilter:['data-ready']});
            })()
        """.trimIndent(), null)
    }

    override fun onResume() {
        super.onResume()
        ParentingLyricsOverlay.onResume(this)
        updater?.onResume()
        if (pageReady) webView.evaluateJavascript("window.dispatchEvent(new Event('brclio:resume'));", null)
    }

    private fun acceptIntent(received: Intent?) {
        if (received?.action == ParentingAudioService.OPEN_PLAYER) openMusicPlayer = true
        if (received?.action !in setOf(Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE, Intent.ACTION_VIEW)) return
        val xhsText = XhsSharePolicy.noteText(received?.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString())
        if (xhsText != null) incomingXhsText = xhsText
        selectedUris(received ?: return).forEach { uri ->
            if (uri.scheme == "content" || uri.scheme == "file") {
                incomingPaths.put(pathRecord(uri))
            }
        }
        if (xhsText != null) return // Attachments above still reach the existing path tool.
        // Plain text shares may contain a path/URI but must never be opened as web content.
        if (incomingPaths.length() == 0) {
            received.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.trim()?.let { text ->
                val path = text.takeIf {
                    it.length <= 16_384 && !it.contains('\u0000') &&
                        (it.startsWith('/') || it.startsWith("content://"))
                } ?: return@let
                incomingPaths.put(JSONObject()
                    .put("path", path)
                    .put("name", path.substringAfterLast('/').ifEmpty { "已分享的路径" })
                    .put("kind", "file")
                    .put("isUri", path.startsWith("content://")))
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun selectedUris(data: Intent): List<Uri> {
        val uris = linkedSetOf<Uri>()
        data.data?.let(uris::add)
        data.clipData?.let { clips ->
            for (index in 0 until minOf(clips.itemCount, MAX_PATHS)) {
                clips.getItemAt(index).uri?.let(uris::add)
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            data.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)?.let(uris::add)
            data.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)?.let(uris::addAll)
        } else {
            data.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)?.let(uris::add)
            data.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)?.let(uris::addAll)
        }
        return uris.take(MAX_PATHS)
    }

    @Suppress("DEPRECATION")
    private fun pathRecord(uri: Uri, expectedKind: String? = null): JSONObject {
        var name = uri.lastPathSegment ?: "文件"
        var kind = expectedKind ?: "file"
        if (uri.scheme == "content") {
            runCatching {
                val metadataUri = if (DocumentsContract.isTreeUri(uri) &&
                    !DocumentsContract.isDocumentUri(this, uri)) {
                    DocumentsContract.buildDocumentUriUsingTree(uri, DocumentsContract.getTreeDocumentId(uri))
                } else uri
                contentResolver.query(metadataUri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val column = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (column >= 0 && !cursor.isNull(column)) name = cursor.getString(column)
                    }
                }
                if (contentResolver.getType(metadataUri) == DocumentsContract.Document.MIME_TYPE_DIR) kind = "directory"
            }
        }

        val documentId = runCatching {
            when {
                DocumentsContract.isDocumentUri(this, uri) -> DocumentsContract.getDocumentId(uri)
                DocumentsContract.isTreeUri(uri) -> DocumentsContract.getTreeDocumentId(uri)
                else -> null
            }
        }.getOrNull()
        val absolute = documentId?.let {
            DocumentPath.primaryPath(uri.authority, it, Environment.getExternalStorageDirectory().absolutePath)
        } ?: if (uri.scheme == "file") uri.path?.takeIf { it.startsWith('/') } else null
        val path = absolute ?: uri.toString()
        return JSONObject()
            .put("path", path)
            .put("name", if (name.isBlank() || name == uri.lastPathSegment) path.substringAfterLast('/') else name)
            .put("kind", kind)
            .put("isUri", absolute == null)
    }

    private fun flushIncomingPaths() {
        if (!pageReady || incomingPaths.length() == 0) return
        val paths = incomingPaths
        incomingPaths = JSONArray()
        webView.evaluateJavascript(
            "window.dispatchEvent(new CustomEvent('brclio:paths',{detail:$paths}));", null,
        )
    }

    private fun resolve(id: String, result: Any? = null, error: String? = null) {
        val response = JSONObject()
            .put("result", result ?: JSONObject.NULL)
            .put("error", error ?: JSONObject.NULL)
        webView.evaluateJavascript(
            "window.__brclioResolve?.(${JSONObject.quote(id)},$response);", null,
        )
    }

    @Deprecated("Compatible with Android versions before predictive back.")
    override fun onBackPressed() {
        val video = fullscreenVideo
        if (video != null) video.dismiss()
        else if (::webView.isInitialized && webView.canGoBack()) webView.goBack()
        else finish()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(STARTUP_UPDATE_RESULT, startupCheck.savedResult())
    }

    override fun onRetainNonConfigurationInstance(): Any = accountLaunch

    override fun onDestroy() {
        if (isFinishing && startupChecks[taskId] === startupCheck) startupChecks.remove(taskId)?.close()
        fullscreenVideo?.dismiss()
        if (videoCache.isInitialized()) videoCache.value.close()
        xhs?.close()
        xhsFileCallback?.onReceiveValue(null); xhsFileCallback = null
        account?.close()
        updater?.close()
        if (::webView.isInitialized) {
            webView.stopLoading()
            webView.destroy()
        }
        super.onDestroy()
    }

    private fun isLocal(uri: Uri): Boolean = uri.scheme == "https" &&
        uri.host == "appassets.androidplatform.net" && uri.port == -1 &&
        uri.path?.startsWith("/assets/") == true

    private fun parentingVideoRequest(request: WebResourceRequest): WebResourceResponse {
        fun text(code: Int, reason: String, json: JSONObject? = null) = WebResourceResponse(
            "application/json", "UTF-8", code, reason, mapOf("Cache-Control" to "no-store"),
            ByteArrayInputStream(json?.toString()?.toByteArray(Charsets.UTF_8) ?: ByteArray(0)))
        val uri = request.url
        val match = parentingBufferPath.matchEntire(uri.encodedPath.orEmpty()) ?: return text(404, "Not Found")
        val id = match.groupValues[1]
        return try {
            if (match.groupValues[2].isNotEmpty()) {
                if (request.method != "GET" || (uri.encodedQuery != null && uri.encodedQuery != "start=1")) return text(400, "Bad Request")
                val status = videoCache.value.status(id, uri.encodedQuery == "start=1") ?: return text(404, "Not Found")
                return text(200, "OK", JSONObject().put("state", status.state).put("received", status.received).put("total", status.total))
            }
            if (uri.encodedQuery != null) return text(400, "Bad Request")
            if (request.method == "DELETE") {
                if (videoCache.isInitialized()) videoCache.value.cancel(id)
                return text(200, "OK")
            }
            if (request.method != "GET" && request.method != "HEAD") return text(405, "Method Not Allowed")
            val range = request.requestHeaders.entries.firstOrNull { it.key.equals("Range", ignoreCase = true) }?.value
            val result = videoCache.value.open(id, range, request.method == "HEAD")
            val reason = when (result.code) {
                200 -> "OK"
                206 -> "Partial Content"
                404 -> "Not Found"
                416 -> "Range Not Satisfiable"
                else -> "Service Unavailable"
            }
            WebResourceResponse("video/mp4", null, result.code, reason, result.headers, result.body ?: ByteArrayInputStream(ByteArray(0)))
        } catch (_: Exception) {
            text(503, "Service Unavailable")
        }
    }

    private fun isParentingMedia(uri: Uri): Boolean {
        if (uri.scheme != "https" || uri.port != -1 || uri.userInfo != null) return false
        val path = uri.path ?: return false
        return when (uri.host) {
            "media.bornforthis.cn" -> catalogMediaPath.matches(path)
            "erge-duoduo.bornforthis.cn" -> chineseSongPath.matches(path)
            else -> false
        }
    }

    companion object {
        private const val STARTUP_UPDATE_RESULT = "brclio.startupUpdateResult"
        private val startupChecks = mutableMapOf<Int, StartupUpdateCheck>()
        private val parentingBufferPath = Regex("""/parenting-video/([A-Za-z0-9_-]{11})(/status)?""")
        private val catalogMediaPath = Regex("""/originals/[A-Za-z0-9_-]{11}/(?:audio\.(?:webm|m4a)|video\.mp4)""")
        private val chineseSongPath = Regex("""/[0-9]{2} - [^/]+ - 儿歌多多\.mp3""")
        private const val LOCAL_ORIGIN = "https://appassets.androidplatform.net"
        private const val PICK_PATHS = 41
        private const val XHS_FILES = 4202
        private const val MAX_PATHS = 128
    }
}
