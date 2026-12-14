package dev.mediamanager.tv.playback

import android.annotation.TargetApi
import android.graphics.Typeface
import android.graphics.fonts.Font
import android.graphics.fonts.FontFamily
import android.graphics.fonts.FontStyle
import android.graphics.fonts.SystemFonts
import android.os.Build
import android.util.Xml
import com.facebook.react.common.assets.ReactFontManager
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.xmlpull.v1.XmlPullParser
import java.io.File
import java.util.Locale
import kotlin.math.abs

class TVTypographyModule : Module() {
    private val families by lazy {
        val installed = when {
            Build.VERSION.SDK_INT >= 29 -> runCatching { systemFaces() }.getOrNull().orEmpty()
            else -> emptyMap()
        }.toMutableMap()
        if (Build.VERSION.SDK_INT >= 26 && installed.size < 5) {
            runCatching { readFontCollection(installed) }
        }
        val names = mutableMapOf<String, String>()
        for ((language, face) in installed) {
            val name = "MediaManager-$language"
            ReactFontManager.getInstance().addCustomFont(name, face)
            names[language] = name
        }
        if ("zh-HK" !in names) names["zh-TW"]?.let { names["zh-HK"] = it }
        names
    }

    override fun definition() = ModuleDefinition {
        Name("TVTypography")
        Function("glyphFamilies") { families }
    }

    private fun variant(locale: Locale): String? = when (locale.language) {
        "ja" -> "ja-JP"
        "ko" -> "ko-KR"
        "zh" -> when {
            locale.script == "Hans" -> "zh-CN"
            locale.country == "HK" || locale.country == "MO" -> "zh-HK"
            locale.script == "Hant" || locale.country == "TW" -> "zh-TW"
            else -> "zh-CN"
        }
        else -> null
    }

    @TargetApi(29)
    private fun systemFaces(): Map<String, Typeface> {
        val candidates = mutableMapOf<String, MutableList<Font>>()
        for (face in SystemFonts.getAvailableFonts()) {
            if (face.style.slant != FontStyle.FONT_SLANT_UPRIGHT) continue
            for (index in 0 until face.localeList.size()) {
                val key = variant(face.localeList[index]) ?: continue
                candidates.getOrPut(key) { mutableListOf() }.add(face)
            }
        }
        val result = mutableMapOf<String, Typeface>()
        for ((key, faces) in candidates) {
            val ordered = faces.sortedWith(compareBy<Font> { it.file?.name?.contains("Sans", true) != true }
                .thenBy { abs(it.style.weight - 400) }).distinctBy { it.style.weight }
            val family = FontFamily.Builder(ordered.first())
            for (face in ordered.drop(1)) family.addFont(face)
            result[key] = Typeface.CustomFallbackBuilder(family.build()).setSystemFallback("sans-serif").build()
        }
        return result
    }

    // Some releases expose the regional collection indices only in the system font configuration.
    @TargetApi(26)
    private fun readFontCollection(installed: MutableMap<String, Typeface>) {
        val root = File("/system/fonts").canonicalFile
        File("/system/etc/fonts.xml").inputStream().use { input ->
            val xml = Xml.newPullParser()
            xml.setInput(input, "UTF-8")
            var key: String? = null
            while (xml.next() != XmlPullParser.END_DOCUMENT) {
                if (xml.eventType == XmlPullParser.END_TAG && xml.name == "family") key = null
                if (xml.eventType != XmlPullParser.START_TAG) continue
                if (xml.name == "family") {
                    key = xml.getAttributeValue(null, "lang")?.split(',')?.firstNotNullOfOrNull {
                        variant(Locale.forLanguageTag(it.trim()))
                    }
                    continue
                }
                val tag = key ?: continue
                if (xml.name != "font" || installed.containsKey(tag) ||
                    xml.getAttributeValue(null, "weight") != "400" || xml.getAttributeValue(null, "style") == "italic") continue
                val index = xml.getAttributeValue(null, "index")?.toIntOrNull() ?: 0
                if (xml.next() != XmlPullParser.TEXT) continue
                val file = File(root, xml.text.trim()).canonicalFile
                if (file.parentFile != root || !file.isFile || file.name.contains("Serif", true)) continue
                Typeface.Builder(file).setTtcIndex(index).build()?.let { installed[tag] = it }
            }
        }
    }
}
