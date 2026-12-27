package dev.mediamanager.tv.playback

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import com.facebook.react.modules.network.OkHttpClientProvider
import dev.mediamanager.playback.PlaybackSurface
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private const val defaultSettings = """{"mode":"system","url":"","bypass":""}"""
private const val keyAlias = "dev.mediamanager.tv.outbound"
private const val keyProvider = "AndroidKeyStore"

private class ProxyStore(context: Context) {
    private val file = AtomicFile(File(context.noBackupFilesDir, "outbound.bin"))

    private fun key(): SecretKey {
        val keys = KeyStore.getInstance(keyProvider).apply { load(null) }
        (keys.getKey(keyAlias, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, keyProvider)
        generator.init(KeyGenParameterSpec.Builder(keyAlias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
        return generator.generateKey()
    }

    fun read(): String {
        if (!file.baseFile.exists()) return defaultSettings
        val encrypted = file.readFully()
        require(encrypted.size in 28..32768)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, encrypted.copyOfRange(0, 12)))
        return String(cipher.doFinal(encrypted, 12, encrypted.size - 12), Charsets.UTF_8)
    }

    fun write(settings: String) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val content = cipher.iv + cipher.doFinal(settings.toByteArray(Charsets.UTF_8))
        check(cipher.iv.size == 12 && content.size <= 32768)
        val stream = file.startWrite()
        try {
            stream.write(content)
            file.finishWrite(stream)
        } catch (error: Exception) {
            file.failWrite(stream)
            throw error
        }
    }
}

internal object TVNetwork {
    val routes = TVRoutes()
    @Volatile var settings: String? = null
        private set

    private fun activate(raw: String): TVRoute {
        val mode = JSONObject(raw).getString("mode")
        require(mode in listOf("system", "manual", "direct"))
        check(PlaybackSurface.setNetworkProxy(raw))
        return when (mode) {
            "manual" -> TVRoute.manual(PlaybackSurface.networkProxyBridge())
            "direct" -> TVRoute.direct
            else -> TVRoute.systemDefault
        }
    }

    @Synchronized fun configure(context: Context, value: String?): Boolean {
        val store = ProxyStore(context)
        return try {
            val raw = value ?: store.read()
            val next = activate(raw)
            if (value != null) store.write(value)
            settings = raw
            routes.replace(next)
            true
        } catch (_: Exception) {
            // A failed manual activation must not silently revert to system.
            settings?.let { old -> runCatching { routes.replace(activate(old)) } }
            false
        }
    }
}

// Install before React Native creates its first OkHttp or Fresco instance.
class TVNetworkProvider : ContentProvider() {
    override fun onCreate(): Boolean {
        OkHttpClientProvider.setOkHttpClientFactory {
            TVNetwork.routes.client(OkHttpClientProvider.createClientBuilder())
        }
        return true
    }
    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, args: Array<out String>?, order: String?): Cursor? = null
    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, args: Array<out String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<out String>?) = 0
}

class TVNetworkModule : Module() {
    private val sockets = ConcurrentHashMap<String, WebSocket>()
    override fun definition() = ModuleDefinition {
        Name("TVNetwork")
        Events("onSocket")
        AsyncFunction("initialize") { TVNetwork.configure(checkNotNull(appContext.reactContext), null) }
        Function("readOutboundProxy") { TVNetwork.settings }
        AsyncFunction("saveOutboundProxy") { settings: String -> TVNetwork.configure(checkNotNull(appContext.reactContext), settings) }
        Function("openSocket") { id: String, address: String ->
            val listener = object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    sendEvent("onSocket", mapOf("id" to id, "type" to "open"))
                }
                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (text.length <= 4 * 1024 * 1024) sendEvent("onSocket", mapOf("id" to id, "type" to "message", "data" to text))
                }
                private fun finish(socket: WebSocket, code: Int) {
                    if (synchronized(sockets) { sockets.remove(id, socket) }) {
                        sendEvent("onSocket", mapOf("id" to id, "type" to "close", "code" to code))
                    }
                }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                    finish(webSocket, code)
                }
                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = finish(webSocket, code)
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = finish(webSocket, 1006)
            }
            synchronized(sockets) {
                require(!sockets.containsKey(id))
                sockets[id] = TVNetwork.routes.openSocket(address, listener)
            }
        }
        Function("sendSocket") { id: String, message: String -> check(sockets[id]?.send(message) == true) }
        Function("closeSocket") { id: String ->
            sockets.remove(id)?.cancel()
            Unit
        }
        OnDestroy {
            val active = synchronized(sockets) { sockets.values.toList().also { sockets.clear() } }
            active.forEach { it.cancel() }
        }
    }
}
