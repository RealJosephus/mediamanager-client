package dev.mediamanager.tv.playback

import okhttp3.OkHttpClient
import okhttp3.Protocol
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
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

class MediaDownloadTest {
    @get:Rule val folder = TemporaryFolder()
    private val pending get() = File(folder.root, ".download-id")
    private val server = MockWebServer()
    private val certificate = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
    private val trust = HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate).build()
    private val protocol = AtomicReference<Protocol>()
    private val advertisedLength = AtomicLong(-2)
    private val client = mediaClient(OkHttpClient.Builder().sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)
        .addNetworkInterceptor { chain ->
            chain.proceed(chain.request()).also { protocol.set(it.protocol) }
        })

    private fun listen(http1Only: Boolean = false) {
        if (http1Only) server.protocols = listOf(Protocol.HTTP_1_1)
        val keys = HandshakeCertificates.Builder().heldCertificate(certificate).build()
        server.useHttps(keys.sslSocketFactory(), false)
        server.start()
    }

    @After fun close() {
        server.shutdown()
        client.connectionPool.evictAll()
        client.dispatcher.executorService.shutdown()
    }

    private fun get(response: MockResponse, abort: Boolean = false): Pair<Long?, Int> {
        server.enqueue(response)
        val done = CountDownLatch(1)
        val updates = AtomicInteger()
        var result: Long? = -1
        lateinit var download: MediaDownload
        download = MediaDownload(client, server.url("/movie.mkv?signature=test").toString(), pending, { written, total ->
            advertisedLength.set(total)
            if (written > 0 && (total < 0 || total >= written)) updates.incrementAndGet()
            if (abort) download.cancel()
        }) {
            result = it
            done.countDown()
        }
        download.start()
        assertTrue(done.await(10, TimeUnit.SECONDS))
        return Pair(result, updates.get())
    }

    @Test fun followsSecureRedirectWithoutCookiesAndStreamsChunkedData() {
        // MockResponse writes literal chunk delimiters. They belong on HTTP/1.1 connections.
        listen(http1Only = true)
        val payload = "0123456789".repeat(60_000)
        server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "/actual.mkv").setHeader("Set-Cookie", "session=private"))
        val (size, progress) = get(MockResponse().setHeader("Content-Type", "video/mp4; codecs=\"avc1.42E01E, mp4a.40.2\"")
            .setChunkedBody(payload, 4096))
        assertEquals(Protocol.HTTP_1_1, protocol.get())
        assertEquals(-1L, advertisedLength.get())
        assertEquals(payload.length.toLong(), size)
        assertTrue(progress > 0)
        assertEquals(payload, pending.readText())
        val initial = server.takeRequest()
        assertEquals("/movie.mkv?signature=test", initial.path)
        assertEquals("identity", initial.getHeader("Accept-Encoding"))
        val redirected = server.takeRequest()
        assertEquals("/actual.mkv", redirected.path)
        assertNull(redirected.getHeader("Cookie"))
    }

    @Test fun streamsHttp2FramesWithoutDeclaredLength() {
        listen()
        val payload = "0123456789".repeat(60_000)
        val (size, progress) = get(MockResponse().setBody(payload).removeHeader("Content-Length"))
        assertEquals(Protocol.HTTP_2, protocol.get())
        assertEquals(-1L, advertisedLength.get())
        assertEquals(payload.length.toLong(), size)
        assertTrue(progress > 0)
        assertEquals(payload, pending.readText())
    }

    @Test fun rejectsAmbiguousAndNonMediaResponsesBeforePublishingProgress() {
        listen()
        val payload = "media".repeat(4096)
        val invalid = listOf("video/mp4, application/octet-stream", "video/mp4; codecs=\"invalid",
            "multipart/byteranges; boundary=example", "text/html; charset=UTF-8", "application/problem+json",
            "application/xml", "application/vnd.apple.mpegurl", "application/dash+xml", "audio/x-scpls")
        val responses = invalid.map { MockResponse().setBody(payload).setHeader("Content-Type", it) } + listOf(
            MockResponse().setBody(payload).addHeader("Content-Type", "text/html").addHeader("Content-Type", "video/mp4"),
            MockResponse().setBody(payload).addHeader("Content-Encoding", "gzip").addHeader("Content-Encoding", "identity"),
        )
        for (response in responses) {
            val (size, updates) = get(response)
            assertNull(size)
            assertEquals(0, updates)
            assertFalse(pending.exists())
        }
    }

    @Test fun rejectsRangesErrorsDowngradesAndInterruptedTransfers() {
        listen()
        for (response in listOf(
            MockResponse().setResponseCode(206).setBody("prefix"),
            MockResponse().setHeader("Content-Range", "bytes 0-5/100").setBody("prefix"),
            MockResponse().setResponseCode(403).setBody("forbidden"),
            MockResponse().setResponseCode(302).setHeader("Location", "http://localhost:80/secret"),
            MockResponse().setHeader("Content-Encoding", "gzip").setBody("encoded"),
            MockResponse(),
            MockResponse().setBody("1234".repeat(32_768)).setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY)
        )) {
            assertNull(get(response).first)
            assertFalse(pending.exists())
        }
    }

    @Test fun cancellationAndDuplicateDestinationsCannotPublishOrOverwrite() {
        listen()
        val (size, updates) = get(MockResponse().setBody("1234".repeat(32_768)), abort = true)
        assertNull(size)
        assertTrue(updates > 0)
        assertFalse(pending.exists())
        pending.writeText("old")
        assertNull(get(MockResponse().setBody("replacement")).first)
        assertEquals("old", pending.readText())
    }
}
