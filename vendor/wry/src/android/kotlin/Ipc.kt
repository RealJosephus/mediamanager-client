// Copyright 2020-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

@file:Suppress("unused")

package {{package}}

import android.net.Uri
import android.webkit.*
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.util.concurrent.Executors

class Ipc(val webView: RustWebView, val webViewClient: RustWebViewClient, initialPage: String) {
    private val appOrigin = origin(Uri.parse(initialPage))
    private val nativeListener = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
    private var port: WebMessagePort? = null

    init {
        webViewClient.ipc = this
        if (nativeListener && appOrigin != null) {
            WebViewCompat.addWebMessageListener(webView, "ipc", setOf(appOrigin.toString())) { _, message, source, mainFrame, _ ->
                if (!mainFrame || origin(source) != appOrigin) return@addWebMessageListener
                val page = webView.url?.takeIf { origin(Uri.parse(it)) == appOrigin } ?: return@addWebMessageListener
                val body = try { message.data } catch (e: IllegalStateException) { null }
                body?.let { dispatcher.execute { Rust.ipc(webView.id, page, it) } }
            }
        }
    }

    private fun origin(uri: Uri): Uri? {
        if ((uri.scheme != "http" && uri.scheme != "https") || uri.host == null || uri.userInfo != null) return null
        return Uri.Builder().scheme(uri.scheme).encodedAuthority(uri.encodedAuthority).build()
    }

    fun closePort() {
        port?.close()
        port = null
    }

    // Framework WebMessagePort works from API 23, including engines without AndroidX origin listeners.
    fun connectPort(page: String) {
        if (nativeListener || appOrigin == null || origin(Uri.parse(page)) != appOrigin || webView.url != page) return
        closePort()
        val pair = webView.createWebMessageChannel()
        port = pair[0]
        pair[0].setWebMessageCallback(object : WebMessagePort.WebMessageCallback() {
            override fun onMessage(sender: WebMessagePort, message: WebMessage) {
                if (port !== sender || origin(Uri.parse(webView.url ?: "")) != appOrigin) return
                message.data?.let { body -> dispatcher.execute { Rust.ipc(webView.id, page, body) } }
            }
        })
        webView.postWebMessage(WebMessage("wry:main-ipc", arrayOf(pair[1])), appOrigin)
    }

    companion object {
        private val dispatcher = Executors.newSingleThreadExecutor()
    }

    {{class-extension}}
}
