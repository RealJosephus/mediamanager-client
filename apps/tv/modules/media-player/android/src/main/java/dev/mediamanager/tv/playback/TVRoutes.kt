package dev.mediamanager.tv.playback

import okhttp3.ConnectionPool
import okhttp3.Credentials
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ProxySelector
import java.net.SocketAddress
import java.net.URI
import java.util.WeakHashMap

/** A loopback-only bearer for the native proxy bridge. The actual upstream
 * password must never enter a URL, header or challenge visible to a plugin. */
internal class TVRoute private constructor(val system: Boolean, val proxy: Proxy?, val authorization: String?) {
    companion object {
        val systemDefault = TVRoute(true, null, null)
        val direct = TVRoute(false, null, null)
        fun manual(bridge: String): TVRoute {
            val url = bridge.toHttpUrl()
            require(url.scheme == "http" && url.host == "127.0.0.1" && url.username.isNotEmpty() && url.password.isNotEmpty())
            val proxy = Proxy(Proxy.Type.HTTP, InetSocketAddress(InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1)), url.port))
            return TVRoute(false, proxy, Credentials.basic(url.username, url.password))
        }
    }
}

private fun localAddress(value: String?): Boolean {
    val host = value?.lowercase()?.trim('[', ']')?.trimEnd('.') ?: return false
    if (host == "localhost" || host.endsWith(".localhost")) return true
    if (!host.contains(':') && !host.matches(Regex("[0-9.]+"))) return false
    return runCatching { InetAddress.getByName(host).isLoopbackAddress }.getOrDefault(false)
}

/** Route selection happens for each new request, including redirects.
 * React Native, Expo fetch and Fresco all retain their clients. */
internal class TVRoutes(private val platform: ProxySelector? = ProxySelector.getDefault()) : ProxySelector() {
    @Volatile private var selected: TVRoute? = null
    private val pools = WeakHashMap<ConnectionPool, Boolean>()

    fun replace(route: TVRoute) {
        selected = route
        synchronized(pools) { pools.keys.toList().forEach { it.evictAll() } }
    }

    override fun select(uri: URI): List<Proxy> {
        val route = selected ?: throw IOException("Network settings unavailable")
        if (localAddress(uri.host)) return listOf(Proxy.NO_PROXY)
        if (route.system) return platform?.select(uri) ?: listOf(Proxy.NO_PROXY)
        return listOf(route.proxy ?: Proxy.NO_PROXY)
    }

    override fun connectFailed(uri: URI, address: SocketAddress, failure: IOException) {
        if (selected?.system == true) platform?.connectFailed(uri, address, failure)
    }

    private fun configure(builder: OkHttpClient.Builder): OkHttpClient.Builder =
        builder.proxySelector(this).proxyAuthenticator { route, response ->
            val current = selected
            // OkHttp requests preemptive proxy credentials for CONNECT.
            // Never answer an origin challenge or retry a rejected password.
            if (route != null && current != null && current.proxy == route.proxy && response.request.method == "CONNECT"
                && response.request.header("Proxy-Authorization") == null) {
                response.request.newBuilder().header("Proxy-Authorization", checkNotNull(current.authorization)).build()
            } else null
        }

    fun client(builder: OkHttpClient.Builder): OkHttpClient {
        val client = configure(builder)
            .addInterceptor { chain ->
                // Keep callers from supplying a proxy credential of their own.
                chain.proceed(chain.request().newBuilder().removeHeader("Proxy-Authorization").build())
            }
            .addNetworkInterceptor { chain ->
                val request = chain.request()
                val route = selected ?: throw IOException("Network settings unavailable")
                val actual = chain.connection()?.route()?.proxy
                val expected = if (localAddress(request.url.host)) Proxy.NO_PROXY else (route.proxy ?: Proxy.NO_PROXY)
                if (!route.system && actual != expected) {
                    throw IOException("Network settings changed")
                }
                if (!request.url.isHttps && route.proxy != null && route.proxy == actual) {
                    val authenticated = request.newBuilder().header("Proxy-Authorization", checkNotNull(route.authorization)).build()
                    // Follow-ups, including cross-origin redirects, must start
                    // with the original request, without bridge credentials.
                    chain.proceed(authenticated).newBuilder().request(request).build()
                } else chain.proceed(request)
            }.build()
        synchronized(pools) { pools[client.connectionPool] = true }
        return client
    }

    fun openSocket(address: String, listener: WebSocketListener): WebSocket {
        val uri = URI(address)
        require(uri.scheme in listOf("ws", "wss") && uri.host != null && uri.userInfo == null && uri.fragment == null)
        val route = checkNotNull(selected)
        val builder = configure(OkHttpClient.Builder()).followRedirects(false).followSslRedirects(false)
        val request = Request.Builder().url(address)
        // WebSocket upgrades omit network interceptors. Pin a plain ws
        // handshake to the chosen bridge before attaching its one-hop header.
        if (route.proxy != null && !localAddress(uri.host)) {
            builder.proxy(route.proxy)
            if (uri.scheme == "ws") request.header("Proxy-Authorization", checkNotNull(route.authorization))
        }
        return builder.build().newWebSocket(request.build(), listener)
    }
}
