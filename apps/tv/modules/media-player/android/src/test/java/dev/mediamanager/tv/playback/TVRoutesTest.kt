package dev.mediamanager.tv.playback

import okhttp3.Credentials
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.After
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ProxySelector
import java.net.SocketAddress
import java.net.URI
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class TVRoutesTest {
    @get:Rule val folder = TemporaryFolder()
    private val proxy = MockWebServer()
    private val credentials = Credentials.basic("fixture", "token")
    private val route get() = TVRoute.manual("http://fixture:token@127.0.0.1:${proxy.port}")
    private val routes = TVRoutes(null)

    @After fun close() { proxy.shutdown() }

    @Test fun profilesUseThePlatformOrDirectAndAlwaysExcludeLoopback() {
        proxy.start()
        val upstream = Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved("proxy.invalid", 8080))
        val system = object : ProxySelector() {
            override fun select(uri: URI) = listOf(upstream)
            override fun connectFailed(uri: URI, address: SocketAddress, failure: IOException) = Unit
        }
        val routing = TVRoutes(system)
        val remote = URI("https://tv-proxy.invalid")
        assertThrows(IOException::class.java) { routing.select(remote) }
        assertThrows(IllegalArgumentException::class.java) { TVRoute.manual("http://fixture:token@other.invalid") }
        assertThrows(IllegalArgumentException::class.java) { TVRoute.manual("http://127.0.0.1:8080") }
        for (profile in listOf(TVRoute.systemDefault, route, TVRoute.direct)) {
            routing.replace(profile)
            for (host in listOf("localhost", "a.localhost", "127.0.0.2", "[::1]", "[::ffff:127.0.0.1]")) {
                assertEquals(Proxy.NO_PROXY, routing.select(URI("https://$host")).single())
            }
            assertEquals(if (profile.system) upstream else profile.proxy ?: Proxy.NO_PROXY, routing.select(remote).single())
        }
    }

    @Test fun retainedClientRoutesEachRedirectAndNeverForwardsTheBridgeCredential() {
        proxy.start()
        val client = routes.client(OkHttpClient.Builder())
        MockWebServer().use { origin ->
            origin.start()
            origin.enqueue(MockResponse().setBody("ok"))
            proxy.enqueue(MockResponse().setResponseCode(302).setHeader("Location", origin.url("/target")))
            routes.replace(route)
            val request = Request.Builder().url("http://tv-proxy.invalid/start").header("Proxy-Authorization", "untrusted").build()
            client.newCall(request).execute().use { assertEquals("ok", it.body?.string()) }
            val first = proxy.takeRequest(5, TimeUnit.SECONDS)!!
            assertTrue(first.requestLine.startsWith("GET http://tv-proxy.invalid/start "))
            assertEquals(credentials, first.getHeader("Proxy-Authorization"))
            val last = origin.takeRequest(5, TimeUnit.SECONDS)!!
            assertEquals("/target", last.path)
            assertNull(last.getHeader("Proxy-Authorization"))
            routes.replace(TVRoute.direct)
            origin.enqueue(MockResponse().setBody("direct"))
            val direct = request.newBuilder().url(origin.url("/direct")).build()
            client.newCall(direct).execute().use { assertEquals("direct", it.body?.string()) }
            assertNull(origin.takeRequest(5, TimeUnit.SECONDS)!!.getHeader("Proxy-Authorization"))
            assertEquals(1, proxy.requestCount)
        }
        client.connectionPool.evictAll()
    }

    @Test fun offlineDownloadAuthenticatesOnlyConnectAndStillRequiresTrustedHostTLS() {
        val certificate = HeldCertificate.Builder().addSubjectAlternativeName("tv-proxy.invalid").build()
        val keys = HandshakeCertificates.Builder().heldCertificate(certificate).build()
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate).build()
        proxy.useHttps(keys.sslSocketFactory(), true)
        proxy.start()
        proxy.enqueue(MockResponse().setSocketPolicy(SocketPolicy.UPGRADE_TO_SSL_AT_END))
        proxy.enqueue(MockResponse().setBody("tunneled"))
        routes.replace(route)
        val base = routes.client(OkHttpClient.Builder().sslSocketFactory(trust.sslSocketFactory(), trust.trustManager))
        val client = mediaClient(base.newBuilder())
        try {
            val pending = File(folder.root, ".pending")
            val done = CountDownLatch(1)
            var size: Long? = null
            MediaDownload(client, "https://tv-proxy.invalid/media", pending, { _, _ -> }) {
                size = it
                done.countDown()
            }.start()
            assertTrue(done.await(10, TimeUnit.SECONDS))
            assertEquals(8L, size)
            assertEquals("tunneled", pending.readText())
            val connect = proxy.takeRequest(5, TimeUnit.SECONDS)!!
            assertTrue(connect.requestLine.startsWith("CONNECT tv-proxy.invalid:443 "))
            assertEquals(credentials, connect.getHeader("Proxy-Authorization"))
            val fetched = proxy.takeRequest(5, TimeUnit.SECONDS)!!
            assertEquals("/media", fetched.path)
            assertNull(fetched.getHeader("Proxy-Authorization"))
            proxy.enqueue(MockResponse().setSocketPolicy(SocketPolicy.UPGRADE_TO_SSL_AT_END))
            proxy.enqueue(MockResponse().setBody("wrong host"))
            val wrong = Request.Builder().url("https://tv-mismatch.invalid/media").build()
            assertThrows(javax.net.ssl.SSLPeerUnverifiedException::class.java) { client.newCall(wrong).execute().close() }
        } finally {
            client.connectionPool.evictAll()
            client.dispatcher.executorService.shutdown()
        }
    }

    @Test fun webSocketUpgradeUsesAuthenticatedProxyWithoutOriginDns() {
        proxy.start()
        proxy.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) { webSocket.send("hello") }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null) }
        }))
        routes.replace(route)
        val received = CountDownLatch(1)
        val closed = CountDownLatch(1)
        val socket = routes.openSocket("ws://tv-proxy.invalid/live", object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                if (text == "hello") received.countDown()
                webSocket.close(1000, null)
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { closed.countDown() }
        })
        try {
            assertTrue(received.await(10, TimeUnit.SECONDS))
            val handshake = proxy.takeRequest(5, TimeUnit.SECONDS)!!
            assertEquals("websocket", handshake.getHeader("Upgrade"))
            assertEquals(credentials, handshake.getHeader("Proxy-Authorization"))
            assertTrue(closed.await(10, TimeUnit.SECONDS))
        } finally { socket.cancel() }
    }
}
