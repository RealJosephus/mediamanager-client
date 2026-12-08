package dev.mediamanager.tv.playback

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Build
import com.facebook.drawee.backends.pipeline.Fresco
import com.facebook.drawee.drawable.ScalingUtils
import com.facebook.drawee.generic.GenericDraweeHierarchy
import com.facebook.drawee.generic.GenericDraweeHierarchyBuilder
import com.facebook.drawee.generic.RoundingParams
import com.facebook.drawee.view.DraweeHolder
import com.facebook.imagepipeline.common.ImageDecodeOptions
import com.facebook.imagepipeline.common.ResizeOptions
import com.facebook.imagepipeline.request.ImageRequestBuilder
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView
import java.io.File

private val hardwareThumbnails = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
    ImageDecodeOptions.newBuilder().setBitmapConfig(Bitmap.Config.HARDWARE).build()
} else null

class TVThumbnailView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
    private val picture: DraweeHolder<GenericDraweeHierarchy>
    private var source: Uri? = null

    init {
        val rounding = RoundingParams.fromCornersRadius(12 * resources.displayMetrics.density)
            .setRoundingMethod(RoundingParams.RoundingMethod.BITMAP_ONLY)
        val hierarchy = GenericDraweeHierarchyBuilder(resources)
            .setActualImageScaleType(ScalingUtils.ScaleType.CENTER_CROP)
            .setPlaceholderImage(ColorDrawable(Color.rgb(18, 18, 18)))
            .setFadeDuration(0).setRoundingParams(rounding).build()
        picture = DraweeHolder.create(hierarchy, context)
        foreground = hierarchy.topLevelDrawable
    }

    override fun onAttachedToWindow() { super.onAttachedToWindow(); picture.onAttach() }
    override fun onDetachedFromWindow() { picture.onDetach(); super.onDetachedFromWindow() }
    override fun onStartTemporaryDetach() { picture.onDetach(); super.onStartTemporaryDetach() }
    override fun onFinishTemporaryDetach() { super.onFinishTemporaryDetach(); picture.onAttach() }

    fun setSource(value: String?) {
        val next = value?.let(Uri::parse)
        if (next == source) return
        source = try {
            val file = next?.takeIf { it.scheme == "file" }?.path?.let(::File)?.canonicalFile
            val cache = File(context.cacheDir, "mediamanager-photos").canonicalFile
            if (file != null && file.parentFile == cache && file.isFile) Uri.fromFile(file) else null
        } catch (_: Exception) {
            null
        }
        request()
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        request()
    }

    private fun request() {
        val uri = source
        if (uri == null || width <= 0 || height <= 0) {
            picture.controller = null
            return
        }
        val image = ImageRequestBuilder.newBuilderWithSource(uri).setResizeOptions(ResizeOptions(width, height))
        // These display-only bitmaps can be uploaded by the decoder before the next scrolling frame.
        if (hardwareThumbnails != null && isHardwareAccelerated) {
            image.setImageDecodeOptions(hardwareThumbnails)
        }
        picture.controller = Fresco.newDraweeControllerBuilder().setOldController(picture.controller)
            .setImageRequest(image.build()).build()
    }
}

class TVThumbnailModule : Module() {
    override fun definition() = ModuleDefinition {
        Name("TVThumbnail")
        View(TVThumbnailView::class) {
            Prop("source") { view: TVThumbnailView, source: String? -> view.setSource(source) }
            OnViewDestroys { view: TVThumbnailView -> view.setSource(null) }
        }
    }
}
