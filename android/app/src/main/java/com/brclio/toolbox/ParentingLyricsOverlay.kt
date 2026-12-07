package com.brclio.toolbox

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.hardware.display.DisplayManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.text.TextUtils
import android.util.TypedValue
import android.view.Display
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import kotlin.math.abs
import kotlin.math.roundToInt

/** One application overlay, driven by the service's cue clock. All entry points run on the main thread. */
internal object ParentingLyricsOverlay {
    // The panel holds an application window context and is released when the overlay closes.
    @SuppressLint("StaticFieldLeak")
    private var panel: Panel? = null
    private var waitingForPermission = false
    private var title = ""
    private var lyric: String? = null
    var onVisibilityChanged: ((Boolean) -> Unit)? = null
    val visible: Boolean get() = panel != null

    fun setVisible(activity: Activity, enabled: Boolean): Boolean {
        if (!enabled) {
            waitingForPermission = false
            hide()
            return false
        }
        if (Settings.canDrawOverlays(activity)) return show(activity)
        if (!waitingForPermission) {
            val intent = Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + activity.packageName))
            try {
                waitingForPermission = true
                activity.startActivity(intent)
            } catch (_: ActivityNotFoundException) {
                waitingForPermission = false
                toast(activity, "请在系统设置中允许 ${activity.getString(R.string.app_name)}显示在其他应用上层。")
            }
        }
        return false
    }

    fun onResume(activity: Activity) {
        val allowed = Settings.canDrawOverlays(activity)
        if (!allowed) hide()
        if (!waitingForPermission) return
        waitingForPermission = false
        if (allowed) show(activity) else toast(activity, "未开启桌面歌词，音乐可以继续播放。")
    }

    fun update(songTitle: String, line: String?) {
        if (title == songTitle && lyric == line) return
        title = songTitle
        lyric = line
        panel?.render(title, lyric)
    }

    fun clear() {
        waitingForPermission = false
        hide()
        title = ""
        lyric = null
    }

    private fun show(activity: Activity): Boolean {
        if (panel != null) return true
        val app = activity.applicationContext
        val display = app.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY) ?: return false
        // A window context follows the overlay display across resolution and orientation changes.
        val context = if (Build.VERSION.SDK_INT >= 30) {
            app.createDisplayContext(display).createWindowContext(WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY, null)
        } else app
        val next = Panel(context)
        next.render(title, lyric)
        try {
            next.attach()
        } catch (_: WindowManager.BadTokenException) {
            toast(activity, "系统暂时无法显示桌面歌词。")
            return false
        } catch (_: SecurityException) {
            toast(activity, "请允许 ${activity.getString(R.string.app_name)}显示在其他应用上层。")
            return false
        } catch (_: WindowManager.InvalidDisplayException) {
            return false
        }
        panel = next
        onVisibilityChanged?.invoke(true)
        return true
    }

    private fun hide() {
        val current = panel ?: return
        panel = null
        current.detach()
        onVisibilityChanged?.invoke(false)
    }

    private fun toast(context: Context, message: String) = Toast.makeText(context, message, Toast.LENGTH_SHORT).show()

    // Native counterpart of the Brclio desktop lyrics panel. © Brclio · CC BY-NC-SA 4.0
    private class Panel(private val context: Context) {
        private val windows = context.getSystemService(WindowManager::class.java)
        // Raw pointer coordinates and the screen bounds use a physical left edge in every locale.
        @SuppressLint("RtlHardcoded")
        private val params = WindowManager.LayoutParams(
            0, WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.LEFT
            title = "${context.getString(R.string.app_name)}桌面歌词"
        }
        private val caption = label(12f, Color.rgb(202, 207, 213), 1)
        private val primary = label(17f, Color.WHITE, 3).apply { setTypeface(null, Typeface.BOLD) }
        private val translation = label(15f, Color.rgb(244, 215, 88), 3)
        private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
        private val root = object : LinearLayout(context) {
            override fun onConfigurationChanged(newConfig: Configuration) {
                super.onConfigurationChanged(newConfig)
                post { reposition() }
            }

            override fun performClick(): Boolean = super.performClick()
        }

        init {
            root.apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(12), dp(6), dp(2), dp(6))
                background = GradientDrawable().apply {
                    setColor(Color.rgb(34, 40, 47))
                    cornerRadius = dp(13).toFloat()
                }
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            }
            val text = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
            for (label in listOf(caption, primary, translation)) text.addView(label)
            root.addView(text, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            val close = Button(context).apply {
                this.text = "×"
                contentDescription = "关闭桌面歌词"
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 23f)
                setTextColor(Color.WHITE)
                setPadding(0, 0, 0, 0)
                minWidth = 0
                minHeight = 0
                stateListAnimator = null
                background = RippleDrawable(ColorStateList.valueOf(0x44ffffff), null, null)
                setOnClickListener { hide() }
            }
            root.addView(close, LinearLayout.LayoutParams(dp(48), dp(48)))
            root.addOnLayoutChangeListener { _, _, top, _, bottom, _, oldTop, _, oldBottom ->
                if (bottom - top != oldBottom - oldTop) root.post { reposition() }
            }
            var downX = 0f
            var downY = 0f
            var startX = 0
            var startY = 0
            var moved = false
            root.setOnTouchListener { view, event ->
                when (event.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        downX = event.rawX
                        downY = event.rawY
                        startX = params.x
                        startY = params.y
                        moved = false
                    }
                    MotionEvent.ACTION_MOVE -> {
                        val dx = event.rawX - downX
                        val dy = event.rawY - downY
                        if (abs(dx) > touchSlop || abs(dy) > touchSlop) moved = true
                        if (moved) reposition(startX + dx.roundToInt(), startY + dy.roundToInt())
                    }
                    MotionEvent.ACTION_UP -> if (!moved) view.performClick()
                }
                true
            }
        }

        fun render(title: String, line: String?) {
            val lines = line.orEmpty().split(" · ", limit = 2)
            caption.text = title
            caption.visibility = if (title.isNotBlank() && !line.isNullOrBlank()) View.VISIBLE else View.GONE
            primary.text = lines.first().ifBlank { title.ifBlank { "播放时显示歌词" } }
            translation.text = lines.getOrNull(1)
            translation.visibility = if (translation.text.isNullOrBlank()) View.GONE else View.VISIBLE
        }

        fun attach() {
            val (width, height) = availableSize()
            params.width = panelWidth(width)
            params.x = (width - params.width) / 2
            params.y = height * 2 / 3
            windows.addView(root, params)
        }

        fun detach() {
            try {
                windows.removeViewImmediate(root)
            } catch (_: IllegalArgumentException) {
                // The system may have already removed a window after its permission was revoked.
            }
        }

        private fun reposition(x: Int = params.x, y: Int = params.y) {
            if (!root.isAttachedToWindow) return
            val (width, height) = availableSize()
            val newWidth = panelWidth(width)
            val newX = x.coerceIn(0, (width - newWidth).coerceAtLeast(0))
            val newY = y.coerceIn(0, (height - root.height).coerceAtLeast(0))
            if (params.width == newWidth && params.x == newX && params.y == newY) return
            params.width = newWidth
            params.x = newX
            params.y = newY
            windows.updateViewLayout(root, params)
        }

        private fun availableSize(): Pair<Int, Int> {
            if (Build.VERSION.SDK_INT >= 30) {
                val metrics = windows.currentWindowMetrics
                val insets = metrics.windowInsets.getInsetsIgnoringVisibility(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
                return (metrics.bounds.width() - insets.left - insets.right) to
                    (metrics.bounds.height() - insets.top - insets.bottom)
            }
            val metrics = context.resources.displayMetrics
            return metrics.widthPixels to metrics.heightPixels
        }

        private fun panelWidth(width: Int) = minOf(dp(360), (width - dp(24)).coerceAtLeast(1))
        private fun dp(value: Int) = (value * context.resources.displayMetrics.density).roundToInt()
        private fun label(size: Float, color: Int, lines: Int) = TextView(context).apply {
            setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
            setTextColor(color)
            maxLines = lines
            ellipsize = TextUtils.TruncateAt.END
        }
    }
}
