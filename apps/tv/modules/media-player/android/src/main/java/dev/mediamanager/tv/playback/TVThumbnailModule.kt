package dev.mediamanager.tv.playback

import android.content.Context
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.widget.FrameLayout
import com.facebook.drawee.backends.pipeline.Fresco
import com.facebook.drawee.drawable.ScalingUtils
import com.facebook.drawee.generic.GenericDraweeHierarchyBuilder
import com.facebook.drawee.generic.RoundingParams
import com.facebook.drawee.view.SimpleDraweeView
import com.facebook.imagepipeline.common.ResizeOptions
import com.facebook.imagepipeline.request.ImageRequestBuilder
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView
import java.io.File

class TVThumbnailView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
    private val picture = SimpleDraweeView(context)
    private var source: Uri? = null

    init {
        val rounding = RoundingParams.fromCornersRadius(12 * resources.displayMetrics.density)
            .setRoundingMethod(RoundingParams.RoundingMethod.BITMAP_ONLY)
        picture.hierarchy = GenericDraweeHierarchyBuilder(resources)
            .setActualImageScaleType(ScalingUtils.ScaleType.CENTER_CROP)
            .setPlaceholderImage(ColorDrawable(Color.rgb(18, 18, 18)))
            .setFadeDuration(0).setRoundingParams(rounding).build()
        addView(picture, FrameLayout.LayoutParams(-1, -1))
    }

    fun setSource(value: String?) {
        val next = value?.let(Uri::parse)
        if (next == source) return
        val file = next?.takeIf { it.scheme == "file" }?.path?.let(::File)
        val cache = File(context.cacheDir, "mediamanager-photos")
        source = if (file != null && file.parentFile == cache && file.name != "." && file.name != "..") next else null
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
        val image = ImageRequestBuilder.newBuilderWithSource(uri)
            .setResizeOptions(ResizeOptions(width, height)).build()
        picture.controller = Fresco.newDraweeControllerBuilder().setOldController(picture.controller)
            .setImageRequest(image).build()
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
