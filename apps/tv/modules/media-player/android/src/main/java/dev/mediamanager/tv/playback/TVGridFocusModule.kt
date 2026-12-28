package dev.mediamanager.tv.playback

import android.content.Context
import android.os.SystemClock
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import com.facebook.react.R
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView

/**
 * FocusFinder only sees the cells attached on the current UI frame. While
 * FlashList is recycling, keep the requested row in the same column until
 * its cell is measured. Advance through the intermediate rows so that each
 * requestChildFocus drives the native scroll snap and the next render window.
 */
class TVGridFocusView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
    var count = 0
        set(value) {
            if (field != value) cancelMove()
            field = value
        }
    var columns = 0
        set(value) {
            if (field != value) cancelMove()
            field = value
        }
    private var cursor = -1
    private var requested = -1
    private var expires = 0L
    private val advance = Runnable { move() }

    private fun View.cellIndex(): Int? {
        val key = getTag(R.id.view_tag_native_id) as? String ?: return null
        if (!key.startsWith("tv-grid-item-")) return null
        return key.substringAfter("tv-grid-item-").toIntOrNull()?.takeIf { it in 0 until count }
    }

    private fun cell(view: View, index: Int): View? {
        if (view.isFocusable && view.cellIndex() == index) return view
        if (view is ViewGroup) {
            for (i in 0 until view.childCount) {
                val match = cell(view.getChildAt(i), index)
                if (match != null) return match
            }
        }
        return null
    }

    private fun cancelMove() {
        removeCallbacks(advance)
        cursor = -1
        requested = -1
    }

    private fun move() {
        removeCallbacks(advance)
        val current = findFocus()
        if (!isAttachedToWindow || !hasWindowFocus() || current == null || current.cellIndex() != cursor ||
            cursor == requested || SystemClock.uptimeMillis() > expires) {
            cancelMove()
            return
        }
        val down = requested > cursor
        val next = cursor + if (down) columns else -columns
        val target = cell(this, next)
        if (target != null && target.isLaidOut && target.isShown && target.width > 0 && target.height > 0) {
            val direction = if (down) View.FOCUS_DOWN else View.FOCUS_UP
            if (target.requestFocus(direction)) {
                cursor = next
                playSoundEffect(if (down) android.view.SoundEffectConstants.NAVIGATION_DOWN else android.view.SoundEffectConstants.NAVIGATION_UP)
            }
        }
        if (cursor != requested) postOnAnimation(advance) else cancelMove()
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (columns <= 0 || event.action != KeyEvent.ACTION_DOWN) return super.dispatchKeyEvent(event)
        val delta = when (event.keyCode) {
            KeyEvent.KEYCODE_DPAD_DOWN -> columns
            KeyEvent.KEYCODE_DPAD_UP -> -columns
            else -> {
                cancelMove()
                return super.dispatchKeyEvent(event)
            }
        }
        val position = findFocus()?.cellIndex()
        if (position == null) {
            cancelMove()
            return super.dispatchKeyEvent(event)
        }
        if (cursor != position || SystemClock.uptimeMillis() > expires) {
            cursor = position
            requested = position
        }
        val next = requested + delta
        if (next !in 0 until count) {
            // At the actual edge let Android focus the header/footer or
            // the nearest column in an incomplete final row.
            if (cursor != requested) return true
            cancelMove()
            return super.dispatchKeyEvent(event)
        }
        requested = next
        expires = SystemClock.uptimeMillis() + 1000L
        move()
        return true
    }

    override fun onDetachedFromWindow() {
        cancelMove()
        super.onDetachedFromWindow()
    }
}

class TVGridFocusModule : Module() {
    override fun definition() = ModuleDefinition {
        Name("TVGridFocus")
        View(TVGridFocusView::class) {
            Prop("count") { view: TVGridFocusView, count: Int -> view.count = count }
            Prop("columns") { view: TVGridFocusView, columns: Int -> view.columns = columns }
        }
    }
}
