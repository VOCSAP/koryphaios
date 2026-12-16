package io.koryphaios.parastates

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.BeforeClass
import org.junit.ClassRule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.Closeable
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.Socket
import java.security.KeyStore
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509KeyManager
import kotlin.concurrent.thread

class CompanionSummaryTest {

    companion object {
        @ClassRule @JvmField val keyFiles = TemporaryFolder()

        private lateinit var deckContext: SSLContext
        private lateinit var deckPin: String
        private lateinit var deviceKey: X509KeyManager

        /** Both keys are generated per run: nothing secret is committed. */
        @BeforeClass @JvmStatic fun generateKeys() {
            val secret = UUID.randomUUID().toString()
            val server = keyStore("server", secret)
            val device = keyStore("device", secret)
            deviceKey = keyManagers(device, secret).filterIsInstance<X509KeyManager>().single()
            val trusted = KeyStore.getInstance("PKCS12").apply {
                load(null)
                setCertificateEntry("device", device.getCertificate("key"))
            }
            val trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(trusted) }
            deckContext = SSLContext.getInstance("TLS").apply { init(keyManagers(server, secret), trust.trustManagers, null) }
            deckPin = sha256Hex(server.getCertificate("key").encoded)
        }

        private fun keyStore(name: String, secret: String): KeyStore {
            val file = File(keyFiles.root, "$name.p12")
            val process = ProcessBuilder(
                File(System.getProperty("java.home"), "bin/keytool").path,
                "-genkeypair", "-alias", "key", "-keyalg", "EC", "-groupname", "secp256r1",
                "-dname", "CN=$name", "-validity", "1", "-storetype", "PKCS12",
                "-keystore", file.path, "-storepass", secret, "-keypass", secret
            ).redirectErrorStream(true).start()
            val output = process.inputStream.readBytes()
            check(process.waitFor() == 0) { String(output) }
            return KeyStore.getInstance("PKCS12").apply { file.inputStream().use { load(it, secret.toCharArray()) } }
        }

        private fun keyManagers(store: KeyStore, secret: String) =
            KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm())
                .apply { init(store, secret.toCharArray()) }
                .keyManagers
    }

    /** A pinned Deck that answers 200 and then sends one byte every [everyMs] for as long as the client listens. */
    private class DrippingDeck(everyMs: Long) : Closeable {
        val sent = AtomicInteger()
        private val server = deckContext.serverSocketFactory
            .createServerSocket(0, 1, InetAddress.getByName("127.0.0.1")) as SSLServerSocket
        val endpoint get() = CompanionEndpoint("https://127.0.0.1:${server.localPort}", deckPin)

        init {
            server.needClientAuth = true
            thread(isDaemon = true) {
                try {
                    (server.accept() as SSLSocket).use { socket ->
                        val buffer = ByteArray(4096)
                        val request = StringBuilder()
                        while (!request.endsWith("}")) {
                            val n = socket.inputStream.read(buffer)
                            if (n < 0) break
                            request.append(String(buffer, 0, n))
                        }
                        socket.outputStream.write("HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n".toByteArray())
                        socket.outputStream.flush()
                        while (true) {
                            Thread.sleep(everyMs)
                            socket.outputStream.write('x'.code)
                            socket.outputStream.flush()
                            sent.incrementAndGet()
                        }
                    }
                } catch (e: Exception) {
                    println("test deck: $e")
                }
            }
        }

        override fun close() = server.close()
    }

    /** A pinned Deck that keeps the first request it receives and answers it 200 with [body]. */
    private class RecordingDeck(private val body: String) : Closeable {
        val received = AtomicReference("")
        private val server = deckContext.serverSocketFactory
            .createServerSocket(0, 1, InetAddress.getByName("127.0.0.1")) as SSLServerSocket
        val endpoint get() = CompanionEndpoint("https://127.0.0.1:${server.localPort}", deckPin)

        init {
            server.needClientAuth = true
            thread(isDaemon = true) {
                try {
                    (server.accept() as SSLSocket).use { socket ->
                        val buffer = ByteArray(4096)
                        val request = StringBuilder()
                        while (!request.endsWith("}")) {
                            val n = socket.inputStream.read(buffer)
                            if (n < 0) break
                            request.append(String(buffer, 0, n))
                        }
                        received.set(request.toString())
                        val payload = body.toByteArray()
                        socket.outputStream.write("HTTP/1.1 200 OK\r\nContent-Length: ${payload.size}\r\nConnection: close\r\n\r\n".toByteArray())
                        socket.outputStream.write(payload)
                        socket.outputStream.flush()
                    }
                } catch (e: Exception) {
                    println("test deck: $e")
                }
            }
        }

        override fun close() = server.close()
    }

    private val pin = "b".repeat(64)

    private fun deck(vararg origins: String) =
        CompanionDeck.of("deck1", "epoch1", origins.map { CompanionEndpoint(it, pin) })!!

    private fun summaryBody(
        v: Any = 1,
        working: Any = 0,
        idle: Any = 0,
        unknown: Any = 0,
        background: Any = 0,
        waiting: Any = 0,
        unread: Any = 0
    ) = JSONObject()
        .put("v", v).put("working", working).put("idle", idle).put("unknown", unknown)
        .put("background", background).put("waiting", waiting).put("unread", unread)

    private fun outcomeOf(body: JSONObject, code: Int = 200) = summaryOutcomeOf(code, body.toString())

    private fun reading(working: Int = 0, idle: Int = 0, unknown: Int = 0, background: Int = 0, waiting: Int = 0, unread: Int = 0) =
        SummaryOutcome.Reading(DeckSummary(working, idle, unknown, background, waiting, unread))

    @Test fun theExactSummaryIsAReading() {
        val body = summaryBody(working = 2, idle = 1, unknown = 3, background = 4, waiting = 5, unread = 6)
        assertEquals(reading(2, 1, 3, 4, 5, 6), outcomeOf(body))
    }

    @Test fun theCountersAreTakenUpToTheirBoundAndNoFurther() {
        assertEquals(reading(working = SUMMARY_COUNTER_MAX), outcomeOf(summaryBody(working = SUMMARY_COUNTER_MAX)))
        assertEquals(SummaryOutcome.NotPaired, outcomeOf(summaryBody(working = SUMMARY_COUNTER_MAX + 1)))
        assertEquals(SummaryOutcome.NotPaired, outcomeOf(summaryBody(unread = -1)))
    }

    @Test fun aCounterThatIsNotAWholeNumberIsNotASummary() {
        assertEquals(SummaryOutcome.NotPaired, outcomeOf(summaryBody(idle = "3")))
        assertEquals(SummaryOutcome.NotPaired, outcomeOf(summaryBody(idle = 3.5)))
        assertEquals(SummaryOutcome.NotPaired, outcomeOf(summaryBody(waiting = JSONObject.NULL)))
    }

    @Test fun anotherVersionOrAnotherShapeIsNotASummary() {
        assertEquals(SummaryOutcome.NotPaired, outcomeOf(summaryBody(v = 2)))
        assertEquals(SummaryOutcome.NotPaired, outcomeOf(summaryBody(v = "1")))
        assertEquals(SummaryOutcome.NotPaired, outcomeOf(summaryBody().put("extra", 1)))
        assertEquals(SummaryOutcome.NotPaired, outcomeOf(summaryBody().apply { remove("unread") }))
    }

    @Test fun aBodyThatIsNotJsonIsNotASummary() {
        assertEquals(SummaryOutcome.NotPaired, summaryOutcomeOf(200, "<!doctype html><title>Koryphaios</title>"))
        assertEquals(SummaryOutcome.NotPaired, summaryOutcomeOf(200, ""))
    }

    @Test fun theExplanatoryPageServedToAKeyNotAdmittedIsNotASummaryWhateverItsStatusSaysOfSuccess() {
        val page = "<!doctype html><html><body><h1>This device is not paired</h1></body></html>"
        assertEquals(SummaryOutcome.NotPaired, summaryOutcomeOf(200, page))
        assertEquals(SummaryOutcome.NotPaired, summaryOutcomeOf(200, "\n  $page"))
    }

    @Test fun aRefusalOfTheKeyIsNotPairedAndAServerErrorIsNotAnAnswerAboutThePairing() {
        assertEquals(SummaryOutcome.NotPaired, summaryOutcomeOf(401, """{"error":"no-client-certificate"}"""))
        assertEquals(SummaryOutcome.NotPaired, summaryOutcomeOf(403, ""))
        assertEquals(SummaryOutcome.Unreachable, summaryOutcomeOf(500, """{"error":"internal"}"""))
        assertEquals(SummaryOutcome.Unreachable, summaryOutcomeOf(404, ""))
        assertEquals(SummaryOutcome.Unreachable, summaryOutcomeOf(429, ""))
    }

    @Test fun aWorkingTileMakesTheDeckActiveWhateverElseRuns() {
        assertEquals(DeckState.ACTIVE, deckStateOf(DeckSummary(1, 0, 0, 0, 0, 0)))
        assertEquals(DeckState.ACTIVE, deckStateOf(DeckSummary(1, 5, 2, 3, 4, 5)))
    }

    @Test fun withNothingWorkingAShellBehindATileIsItsOwnState() {
        assertEquals(DeckState.INACTIVE_SHELL, deckStateOf(DeckSummary(0, 1, 0, 1, 0, 0)))
        assertEquals(DeckState.INACTIVE_SHELL, deckStateOf(DeckSummary(0, 0, 0, 7, 3, 3)))
    }

    @Test fun neitherMailNorIdleTilesNorUnknownOnesMakeADeckActive() {
        assertEquals(DeckState.INACTIVE, deckStateOf(DeckSummary(0, 4, 3, 0, 2, 9)))
        assertEquals(DeckState.INACTIVE, deckStateOf(DeckSummary(0, 0, 0, 0, 0, 0)))
    }

    private fun answering(vararg bodies: Any): Pair<(CompanionEndpoint) -> Answer, MutableList<String>> {
        val asked = mutableListOf<String>()
        val queue = bodies.toMutableList()
        return Pair({ endpoint ->
            asked += endpoint.origin
            when (val next = queue.removeAt(0)) {
                is EnrollmentFailure -> throw FailedCall(next)
                is Answer -> next
                else -> error("unexpected fake")
            }
        }, asked)
    }

    private val ok = Answer(200, summaryBody(working = 1).toString())
    private val a = "https://10.0.0.20:8443"
    private val b = "https://10.0.0.21:8443"

    @Test fun theSecondEndpointAnswersWhenTheFirstIsUnreachable() {
        val (post, asked) = answering(EnrollmentFailure.NETWORK, ok)
        assertEquals(reading(working = 1), summaryExchange(deck(a, b), post))
        assertEquals(listOf(a, b), asked)
    }

    @Test fun anAnswerEndsTheWalkEvenWhenItRefusesThePairing() {
        val (post, asked) = answering(Answer(403, ""), ok)
        assertEquals(SummaryOutcome.NotPaired, summaryExchange(deck(a, b), post))
        assertEquals(listOf(a), asked)
    }

    @Test fun aServerErrorMovesOnToTheNextEndpoint() {
        val (post, asked) = answering(Answer(500, ""), ok)
        assertEquals(reading(working = 1), summaryExchange(deck(a, b), post))
        assertEquals(listOf(a, b), asked)
    }

    @Test fun noEndpointAnsweringIsUnreachable() {
        val (post, _) = answering(EnrollmentFailure.NETWORK, EnrollmentFailure.NETWORK)
        assertEquals(SummaryOutcome.Unreachable, summaryExchange(deck(a, b), post))
    }

    @Test fun aRefusedPinWithNoAnswerIsACertificateChange() {
        val (post, _) = answering(EnrollmentFailure.SERVER_PIN, EnrollmentFailure.NETWORK)
        assertEquals(SummaryOutcome.CertChanged, summaryExchange(deck(a, b), post))
    }

    @Test fun aRefusedPinFollowedByTheRightServerIsAReading() {
        val (post, _) = answering(EnrollmentFailure.SERVER_PIN, ok)
        assertEquals(reading(working = 1), summaryExchange(deck(a, b), post))
    }

    @Test fun anUnreadableAnswerIsNotPairedAndEndsTheWalk() {
        val (post, asked) = answering(EnrollmentFailure.MALFORMED, ok)
        assertEquals(SummaryOutcome.NotPaired, summaryExchange(deck(a, b), post))
        assertEquals(listOf(a), asked)
    }

    @Test fun aDeviceKeyThatCannotSignLeavesTheDeckUnreachable() {
        val (post, _) = answering(EnrollmentFailure.IDENTITY)
        assertEquals(SummaryOutcome.Unreachable, summaryExchange(deck(a), post))
    }

    @Test fun theRequestGoesToTheSummaryPathOfTheEndpoint() {
        assertEquals("https://10.0.0.20:8443/companion/summary", summaryUrl(CompanionEndpoint(a, pin)))
    }

    @Test fun theJsAnswerNamesTheStateAndCarriesCountersOnlyForAReading() {
        assertEquals(
            mapOf("state" to "reading", "session" to "active", "working" to 1, "idle" to 2, "unknown" to 3, "background" to 4, "waiting" to 5, "unread" to 6),
            summaryAnswerOf(reading(1, 2, 3, 4, 5, 6))
        )
        assertEquals("inactiveShell", summaryAnswerOf(reading(background = 1))["session"])
        assertEquals("inactive", summaryAnswerOf(reading(idle = 2, waiting = 1))["session"])
        assertEquals(mapOf("state" to "unreachable"), summaryAnswerOf(SummaryOutcome.Unreachable))
        assertEquals(mapOf("state" to "certChanged"), summaryAnswerOf(SummaryOutcome.CertChanged))
        assertEquals(mapOf("state" to "notPaired"), summaryAnswerOf(SummaryOutcome.NotPaired))
    }

    private val flat = """{"v":1,"working":1,"idle":0,"unknown":0,"background":0,"waiting":0,"unread":0}"""

    @Test fun theFlatObjectIsReadWhateverItsSpacing() {
        val spaced = "\n  " + flat.replace(",", " ,\n ").replace(":", " : ") + " \r\n"
        assertEquals(reading(working = 1), summaryOutcomeOf(200, flat))
        assertEquals(reading(working = 1), summaryOutcomeOf(200, spaced))
    }

    @Test fun aLenientSpellingOfTheObjectIsNotASummary() {
        val lenient = listOf(
            flat.replace("{", "{/*c*/"),
            flat.replace("{", "{//c\n"),
            flat.replace("\"v\"", "v"),
            flat.replace("\"v\"", "'v'"),
            flat.replace("\"working\":1", "\"working\":1,\"working\":2"),
            "$flat x", "$flat{}", "$flat,", "x$flat", "$flat$flat", flat.removeSuffix("}"),
            flat.replace("\"idle\":0", "\"idle\":{\"a\":1}"),
            flat.replace("\"idle\":0", "\"idle\":[0]"),
            flat.replace("\"idle\":0", "\"idle\":0.0"),
            flat.replace("\"idle\":0", "\"idle\":1e1"),
            flat.replace("\"idle\":0", "\"idle\":0x1"),
            flat.replace("\"idle\":0", "\"idle\":01"),
            flat.replace("\"idle\":0", "\"idle\":+1"),
            flat.replace("\"idle\":0", "\"idle\":-0"),
            flat.replace("\"idle\":0", "\"idle\":\"0\""),
            flat.replace("\"idle\":0", "\"idle\":null"),
            flat.replace("\"idle\":0", "\"idle\":true"),
            flat.replace("\"v\"", "\"v\\u0000\""),
            flat.replace("\"working\":1,", "\"working\":1;"),
            flat.replace("}", ",}"),
            "{}", "[]", "null", "\"{}\"", ""
        )
        for (body in lenient) assertEquals(body, SummaryOutcome.NotPaired, summaryOutcomeOf(200, body))
    }

    @Test fun nestingOfAnyDepthIsRefusedWithoutAnError() {
        val deep = listOf("[".repeat(100_000), "{".repeat(100_000), "{\"v\":".repeat(60) + "1" + "}".repeat(60), "[".repeat(400))
        for (body in deep) assertEquals(SummaryOutcome.NotPaired, summaryOutcomeOf(200, body))
    }

    @Test fun aWellFormedObjectPaddedPastTheSizeBoundIsNotASummary() {
        assertEquals(SummaryOutcome.NotPaired, summaryOutcomeOf(200, flat + " ".repeat(600)))
    }

    private fun newGate(workers: Int, queued: Int) = SummaryGate(summaryPool(workers, queued))

    private class Held {
        val release = CountDownLatch(1)
        val started = CountDownLatch(1)
        val ran = AtomicInteger()
        fun work(outcome: SummaryOutcome = SummaryOutcome.Unreachable): () -> SummaryOutcome = {
            ran.incrementAndGet()
            started.countDown()
            release.await(10, TimeUnit.SECONDS)
            outcome
        }
    }

    private fun collect() = mutableListOf<SummaryOutcome>().let { list -> Pair(list, { o: SummaryOutcome -> synchronized(list) { list += o }; Unit }) }

    @Test(timeout = 20_000) fun aRequestThePoolCannotTakeIsResolvedAsUnreachableAtOnce() {
        val gate = newGate(1, 1)
        val first = Held()
        gate.ask("a", first.work(), {})
        assertTrue(first.started.await(5, TimeUnit.SECONDS))
        gate.ask("b", { SummaryOutcome.NotPaired }, {})
        val (answers, done) = collect()
        var ran = false
        gate.ask("c", { ran = true; SummaryOutcome.NotPaired }, done)
        assertEquals("the call came back with an answer, before anything was released", listOf<SummaryOutcome>(SummaryOutcome.Unreachable), answers)
        assertEquals(false, ran)
        first.release.countDown()
    }

    @Test(timeout = 20_000) fun twoCallsForOneDeckShareOneRequest() {
        val gate = newGate(2, 2)
        val held = Held()
        val finished = CountDownLatch(2)
        val (answers, done) = collect()
        val counted = { o: SummaryOutcome -> done(o); finished.countDown() }
        gate.ask("deck:epoch", held.work(reading(working = 1)), counted)
        assertTrue(held.started.await(5, TimeUnit.SECONDS))
        gate.ask("deck:epoch", held.work(reading(working = 9)), counted)
        held.release.countDown()
        assertTrue(finished.await(5, TimeUnit.SECONDS))
        assertEquals(1, held.ran.get())
        assertEquals(listOf<SummaryOutcome>(reading(working = 1), reading(working = 1)), answers)
    }

    @Test(timeout = 20_000) fun aKeyThatFinishedIsAskedAgainAfresh() {
        val gate = newGate(1, 1)
        val runs = AtomicInteger()
        repeat(2) {
            val finished = CountDownLatch(1)
            gate.ask("deck:epoch", { runs.incrementAndGet(); SummaryOutcome.Unreachable }, { finished.countDown() })
            assertTrue(finished.await(5, TimeUnit.SECONDS))
        }
        assertEquals(2, runs.get())
    }

    @Test(timeout = 20_000) fun whateverTheWorkThrowsStillResolvesItsCallers() {
        val gate = newGate(1, 1)
        val finished = CountDownLatch(2)
        val (answers, done) = collect()
        val counted = { o: SummaryOutcome -> done(o); finished.countDown() }
        gate.ask("a", { throw StackOverflowError() }, counted)
        gate.ask("b", { throw IllegalStateException("boom") }, counted)
        assertTrue(finished.await(5, TimeUnit.SECONDS))
        assertEquals(listOf<SummaryOutcome>(SummaryOutcome.Unreachable, SummaryOutcome.Unreachable), answers)
    }

    @Test(timeout = 20_000) fun aCallerThatFailsDoesNotStrandTheOthers() {
        val gate = newGate(1, 1)
        val held = Held()
        val finished = CountDownLatch(1)
        gate.ask("a", held.work(), { throw IllegalStateException("caller") })
        assertTrue(held.started.await(5, TimeUnit.SECONDS))
        gate.ask("a", held.work(), { finished.countDown() })
        held.release.countDown()
        assertTrue(finished.await(5, TimeUnit.SECONDS))
    }

    @Test(timeout = 15_000) fun aServerSendingAByteJustInsideTheTimeoutIsCutAtTheDeadline() {
        DrippingDeck(everyMs = 250).use { deck ->
            val started = System.nanoTime()
            try {
                summaryCall(deck.endpoint, deviceKey, timeoutMs = 400, deadlineMs = 900)
                throw AssertionError("expected the call to be cut")
            } catch (e: FailedCall) {
                assertEquals(EnrollmentFailure.NETWORK, e.reason)
            }
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
            assertTrue("cut at the deadline, took ${elapsedMs}ms", elapsedMs in 700..3_000)
            assertTrue("the handshake and the headers went through, the read was cut mid-drip: ${deck.sent.get()} bytes sent", deck.sent.get() > 0)
            assertTrue("the server was still dripping when it was cut", deck.sent.get() < 20)
        }
    }

    @Test fun aSocketAddedAfterTheSweepIsClosedAtOnceAndOneAddedBeforeIsClosedByIt() {
        val tracker = SocketTracker()
        val early = Socket()
        val late = Socket()
        tracker.add(early)
        assertFalse(early.isClosed)
        tracker.closeAll()
        assertTrue("the sweep closed the socket it held", early.isClosed)
        tracker.add(late)
        assertTrue("a socket registered after the sweep is closed by the registration", late.isClosed)
    }

    @Test fun aSocketTheFactoryHandsOutAfterTheSweepIsClosed() {
        val tracker = SocketTracker()
        tracker.closeAll()
        val factory = TrackingSocketFactory(deckContext.socketFactory, tracker::add)
        assertTrue(factory.createSocket().isClosed)
    }

    @Test fun theSocketAFactoryWrapsIsTrackedToo() {
        val tracker = SocketTracker()
        val plain = Socket()
        TrackingSocketFactory(deckContext.socketFactory, tracker::add).let { runCatching { it.createSocket(plain, "127.0.0.1", 1, false) } }
        tracker.closeAll()
        assertTrue("the plain socket under the TLS one is closed by the sweep", plain.isClosed)
    }

    @Test fun theReaderRefusesAnyKeyThatIsNotLowercaseLettersAndAnyNegativeValue() {
        val keys = listOf("V", "v1", "v/", "v-w", "v w", "v${Char(1)}", "v\\u0000", "")
        for (key in keys) assertNull(key, readSummaryObject(flat.replace("\"v\"", "\"$key\"")))
        assertNull(readSummaryObject(flat.replace("\"idle\":0", "\"idle\":-1")))
        assertEquals(setOf("v", "working", "idle", "unknown", "background", "waiting", "unread"), readSummaryObject(flat)!!.keys)
    }

    @Test fun aSocketThatFailsToCloseDoesNotStopTheSweepNorTheRegistration() {
        class Stubborn : Socket() {
            override fun close() {
                throw IOException("close refused")
            }
        }
        val tracker = SocketTracker()
        val after = Socket()
        tracker.add(Stubborn())
        tracker.add(after)
        tracker.closeAll()
        assertTrue("the sweep went on past the socket that refused to close", after.isClosed)
        tracker.add(Stubborn())
    }

    @Test fun theSummaryIsPostedToItsPathWithItsBodyAndTheEndpointPin() {
        RecordingDeck(flat).use { deck ->
            val answer = summaryCall(deck.endpoint, deviceKey)
            assertEquals(reading(working = 1), summaryOutcomeOf(answer.code, answer.body))
            val request = deck.received.get()
            assertTrue(request, request.startsWith("POST /companion/summary HTTP/1.1\r\n"))
            assertEquals("{}", request.substringAfter("\r\n\r\n"))
        }
        RecordingDeck(flat).use { deck ->
            try {
                summaryCall(CompanionEndpoint(deck.endpoint.origin, "c".repeat(64)), deviceKey)
                throw AssertionError("a Deck under another certificate was answered")
            } catch (e: FailedCall) {
                assertEquals(EnrollmentFailure.SERVER_PIN, e.reason)
            }
        }
    }

    @Test(timeout = 15_000) fun theReadTimeoutOfTheCallIsTheOneItWasGiven() {
        DrippingDeck(everyMs = 10_000).use { deck ->
            val started = System.nanoTime()
            try {
                summaryCall(deck.endpoint, deviceKey, timeoutMs = 300, deadlineMs = 8_000)
                throw AssertionError("expected the silent server to time out")
            } catch (e: FailedCall) {
                assertEquals(EnrollmentFailure.NETWORK, e.reason)
            }
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
            assertTrue("timed out on the read timeout, took ${elapsedMs}ms", elapsedMs < 3_000)
        }
    }

    @Test(timeout = 15_000) fun aCallWithItsDefaultBoundsIsCutAtTheDeadlineOfTheSummary() {
        DrippingDeck(everyMs = SUMMARY_TIMEOUT_MS / 2L).use { deck ->
            val started = System.nanoTime()
            try {
                summaryCall(deck.endpoint, deviceKey)
                throw AssertionError("expected the call to be cut")
            } catch (e: FailedCall) {
                assertEquals(EnrollmentFailure.NETWORK, e.reason)
            }
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
            assertTrue("cut at the deadline, took ${elapsedMs}ms", elapsedMs in (SUMMARY_DEADLINE_MS * 7L / 10)..(SUMMARY_DEADLINE_MS * 2L))
        }
    }

    @Test(timeout = 15_000) fun aCallCutAtItsDeadlineIsANetworkFailureWhateverTheKeyCanSignAfterwards() {
        DrippingDeck(everyMs = 250).use { deck ->
            val keyThatStopsSigning = object : X509KeyManager by deviceKey {
                override fun chooseClientAlias(keyType: Array<out String>?, issuers: Array<out java.security.Principal>?, socket: Socket?): String? =
                    if (deck.sent.get() > 0) null else deviceKey.chooseClientAlias(keyType, issuers, socket)
            }
            try {
                summaryCall(deck.endpoint, keyThatStopsSigning, timeoutMs = 400, deadlineMs = 900)
                throw AssertionError("expected the call to be cut")
            } catch (e: FailedCall) {
                assertEquals(EnrollmentFailure.NETWORK, e.reason)
            }
        }
    }

    @Test(timeout = 20_000) fun theSharedGateRunsItsWorkersQueuesItsBacklogAndRefusesTheRestAtOnce() {
        val held = Held()
        val (answers, done) = collect()
        repeat(SUMMARY_WORKERS + SUMMARY_QUEUE) { SUMMARY_GATE.ask("shared:$it", held.work(), {}) }
        val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
        while (held.ran.get() < SUMMARY_WORKERS && System.nanoTime() < until) Thread.sleep(5)
        SUMMARY_GATE.ask("shared:over", held.work(), done)
        assertEquals("the call over the bound came back with an answer, before anything was released", listOf<SummaryOutcome>(SummaryOutcome.Unreachable), answers)
        assertEquals("only the workers run, the backlog waits", SUMMARY_WORKERS, held.ran.get())
        held.release.countDown()
    }

    // The plugin method takes a Capacitor PluginCall, which the JVM cannot build: its one wiring is read as text.
    @Test fun thePluginAsksTheGateForTheDeckOfTheNativeAdmission() {
        val plugin = File("../../android-src/java/io/koryphaios/parastates/ParastatesShellPlugin.kt").readText()
        assertTrue("else SUMMARY_GATE.ask(\"\$deckId:\$armEpoch\", { summaryOf(admission.deck) }, resolve)" in plugin)
    }
}
