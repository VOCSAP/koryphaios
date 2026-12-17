package io.koryphaios.parastates

import android.security.keystore.KeyProperties
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.BeforeClass
import org.junit.ClassRule
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.Closeable
import java.io.File
import java.net.InetAddress
import java.security.KeyStore
import java.security.PrivateKey
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509KeyManager
import kotlin.concurrent.thread

private const val OWN_KEY = "a1"
private val FINGERPRINT = OWN_KEY.repeat(32)
private val CREDENTIAL = "k".repeat(32)

private fun deckOf(deckId: String, origin: String, pin: String = "b".repeat(64)) =
    CompanionDeck.of(deckId, "epoch1", listOf(CompanionEndpoint(origin, pin)))

class CompanionEnrollmentTest {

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
            deckContext = SSLContext.getInstance("TLS").apply {
                init(keyManagers(server, secret), trust.trustManagers, null)
            }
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

    @get:Rule val tmp = TemporaryFolder()

    private val deck = deckOf("deck1", "https://127.0.0.1:1")!!

    /** Accepts one client-authenticated connection and reads its request before [reply] runs. */
    private class OneShotDeck(reply: (SSLSocket) -> Unit) : Closeable {
        val requestBytes = AtomicInteger()
        private val server = deckContext.serverSocketFactory
            .createServerSocket(0, 1, InetAddress.getByName("127.0.0.1")) as SSLServerSocket
        val url get() = "https://127.0.0.1:${server.localPort}/companion/v2/status"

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
                            requestBytes.addAndGet(n)
                            request.append(String(buffer, 0, n))
                        }
                        reply(socket)
                    }
                } catch (e: Exception) {
                    println("test deck: $e")
                }
            }
        }

        override fun close() = server.close()
    }

    private fun answering(body: String): (SSLSocket) -> Unit = { socket ->
        socket.outputStream.write(
            "HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body".toByteArray()
        )
        socket.outputStream.flush()
    }

    private fun post(url: String, pin: String = deckPin, keys: X509KeyManager = deviceKey, timeoutMs: Int = 5000) =
        postPinned(url, pin, keys, "{}".toByteArray(), timeoutMs)

    private fun failureOf(call: () -> Any): EnrollmentFailure = try {
        val got = call()
        throw AssertionError("expected a failure, got $got")
    } catch (e: FailedCall) {
        e.reason
    }

    private fun ref(deckId: String = "deck1", armEpoch: String = "epoch1", key: String = FINGERPRINT) =
        CompanionRef(deckId, armEpoch, "candidate1", key)

    private fun proposeAnswer(ref: CompanionRef = ref()) = JSONObject()
        .put(
            "ref",
            JSONObject().put("deckId", ref.deckId).put("armEpoch", ref.armEpoch)
                .put("candidateId", ref.candidateId).put("clientKeyFingerprint", ref.clientKeyFingerprint)
        )
        .put("expiresAtEpochMs", 1000L)

    private fun proposed(answer: JSONObject) = proposeOutcomeOf(200, answer.toString(), deck, FINGERPRINT)

    private fun admissions() = CompanionAdmissionStore(File(tmp.root, "admissions.json"))

    private fun admitted(credential: String) = """{"state":"admitted","credential":"$credential"}"""

    private fun statusAnswered(store: CompanionAdmissionStore, body: String) =
        statusExchange(ref(), deck, FINGERPRINT, store) { _, _ -> Answer(200, body) }

    @Test fun thePinnedDeckAnswersTheDeviceKey() {
        OneShotDeck(answering("{}")).use {
            val answer = post(it.url)
            assertEquals(200, answer.code)
            assertEquals("{}", answer.body)
        }
    }

    @Test fun aServerOutsideThePinIsRefusedBeforeAnyRequest() {
        OneShotDeck(answering("{}")).use {
            assertEquals(EnrollmentFailure.SERVER_PIN, failureOf { post(it.url, pin = "0".repeat(64)) })
            assertEquals(0, it.requestBytes.get())
        }
    }

    @Test fun aProposeAnswerNamingAnotherDeckEpochOrKeyIsAFailure() {
        assertTrue(proposed(proposeAnswer()) is ProposeOutcome.Proposed)
        for (other in listOf(ref(deckId = "deck2"), ref(armEpoch = "epoch2"), ref(key = "c".repeat(64)))) {
            assertEquals(ProposeOutcome.Failed(EnrollmentFailure.MISMATCH), proposed(proposeAnswer(other)))
        }
    }

    @Test fun aStatusForAForeignRefSendsNothing() {
        val outcome = statusExchange(ref(armEpoch = "epoch2"), deck, FINGERPRINT, admissions()) { _, _ ->
            fail("a foreign ref reached the network")
            Answer(200, "")
        }
        assertEquals(StatusOutcome.Failed(EnrollmentFailure.MISMATCH), outcome)
    }

    @Test fun anAdmittedCredentialIsStoredOnlyWhenItMatchesTheTokenPattern() {
        val store = admissions()
        assertEquals(StatusOutcome.Failed(EnrollmentFailure.MALFORMED), statusAnswered(store, admitted("short")))
        assertNull(store.get("deck1", "epoch1"))
        val outcome = statusAnswered(store, admitted(CREDENTIAL)) as StatusOutcome.Admitted
        assertNull("nothing may be stored before the result is delivered", store.get("deck1", "epoch1"))
        assertNull(outcome.commit())
        val stored = store.get("deck1", "epoch1")!!
        assertEquals(CREDENTIAL, stored.credential)
        assertEquals(deck.endpoints, stored.deck.endpoints)
    }

    @Test fun aConfirmedAdmissionStoresEveryEndpointOfTheDeck() {
        val both = CompanionDeck.of(
            "deck1", "epoch1",
            listOf(
                CompanionEndpoint("https://127.0.0.1:1", "b".repeat(64)),
                CompanionEndpoint("https://100.64.0.7:2", "b".repeat(64))
            )
        )!!
        val store = admissions()
        val outcome = statusExchange(ref(), both, FINGERPRINT, store) { _, _ -> Answer(200, admitted(CREDENTIAL)) }
        (outcome as StatusOutcome.Admitted).commit()
        assertEquals(both.endpoints, store.get("deck1", "epoch1")!!.deck.endpoints)
    }

    @Test fun anAdmissionNamesTheOneItEvicted() {
        var now = 0L
        val store = CompanionAdmissionStore(File(tmp.root, "full.json"), { ++now })
        (1..12).forEach {
            store.save(CompanionDeck.of("old$it", "epoch1", deck.endpoints)!!, CREDENTIAL)
        }
        assertEquals("old1", (statusAnswered(store, admitted(CREDENTIAL)) as StatusOutcome.Admitted).commit())
    }

    @Test fun theOutcomeReachesTheCallerOnlyThroughTheMainThreadDispatcher() {
        val posted = LinkedBlockingQueue<() -> Unit>()
        var received: ProposeOutcome? = null
        CompanionEnrollment(deck, admissions()) { posted.add(it) }.propose("t".repeat(32)) { received = it }
        val task = posted.poll(5, TimeUnit.SECONDS)
        assertNotNull("nothing was posted to the main thread", task)
        assertNull(received)
        task!!()
        assertEquals(ProposeOutcome.Failed(EnrollmentFailure.IDENTITY), received)
    }

    @Test fun aDeckDescriptorThatIsNotAnHttpsOriginIsRefused() {
        fun of(origin: String, pin: String = "b".repeat(64)) = deckOf("deck1", origin, pin)
        assertNotNull(of("https://127.0.0.1:1"))
        assertNull(of("http://127.0.0.1:1"))
        assertNull(of("https://127.0.0.1:1/path"))
        assertNull(of("https://user@127.0.0.1:1"))
        assertNull(of("https://*.example.com"))
        assertNull(of("https://*"))
        assertNull(of("https://10.0.0.1:" + "0".repeat(300) + "8443"))
        assertNull(of("https://127.0.0.1:1", pin = "B".repeat(64)))
    }

    @Test fun oneToFourEndpointsAreTakenAndOneBadOneRefusesThemAll() {
        fun at(vararg origins: String) =
            CompanionDeck.of("deck1", "epoch1", origins.map { CompanionEndpoint(it, "b".repeat(64)) })
        assertNull(at())
        assertEquals(4, at("https://10.0.0.1:1", "https://10.0.0.2:1", "https://10.0.0.3:1", "https://10.0.0.4:1")!!.endpoints.size)
        assertNull(at("https://10.0.0.1:1", "https://10.0.0.2:1", "https://10.0.0.3:1", "https://10.0.0.4:1", "https://10.0.0.5:1"))
        assertNull(at("https://10.0.0.1:1", "https://8.8.8.8:1"))
        assertNull(at("https://10.0.0.1:1", "https://10.0.0.1:1"))
        assertNull(at("https://10.0.0.1", "https://10.0.0.1:443"))
        assertNull(at("https://[FE80::1]:1", "https://[fe80::1]:1"))
        assertNotNull(at("https://10.0.0.1:1", "https://10.0.0.1:2"))
    }

    // Only the first endpoint proves itself at enrolment: another certificate is another server.
    @Test fun endpointsWithDifferentPinsRefuseTheDeck() {
        fun of(vararg pins: Char) = CompanionDeck.of(
            "deck1", "epoch1",
            pins.mapIndexed { i, pin -> CompanionEndpoint("https://10.0.0.${i + 1}:1", pin.toString().repeat(64)) }
        )
        assertNotNull(of('b', 'b', 'b'))
        assertNull(of('b', 'c'))
        assertNull(of('b', 'b', 'c'))
    }

    @Test fun theEndpointsSurviveTheirWireFormAndAnyOtherShapeIsRefused() {
        fun parsed(text: String) = CompanionDeck.of("deck1", "epoch1", JSONArray(text))
        val good = """{"origin":"https://10.0.0.1:1","serverCertFingerprint":"${"b".repeat(64)}"}"""
        val second = """{"origin":"https://100.64.0.7:2","serverCertFingerprint":"${"b".repeat(64)}"}"""
        val deck = parsed("[$good,$second]")!!
        assertEquals(listOf("https://10.0.0.1:1", "https://100.64.0.7:2"), deck.endpoints.map { it.origin })
        assertEquals(listOf("b".repeat(64), "b".repeat(64)), deck.endpoints.map { it.serverCertFingerprint })
        assertNull(parsed("[$good,${second.replace("b".repeat(64), "c".repeat(64))}]"))
        assertEquals(deck.endpoints, CompanionDeck.of("deck1", "epoch1", deck.endpointsJson())!!.endpoints)
        assertNull(parsed("[]"))
        assertNull(parsed("""[$good,"https://10.0.0.2:1"]"""))
        assertNull(parsed("""[$good,{"origin":"https://10.0.0.2:1"}]"""))
        assertNull(parsed("""[$good,${second.dropLast(1)},"extra":1}]"""))
        assertNull(parsed("""[$good,{"origin":"https://10.0.0.2:1","serverCertFingerprint":1}]"""))
        assertNull(CompanionDeck.of("deck1", "epoch1", null as JSONArray?))
    }

    @Test fun onlyAPrivateIpLiteralIsADeckAddress() {
        fun of(host: String) = deckOf("deck1", "https://$host:8443")
        val private = listOf(
            "10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.1.20", "100.64.0.25", "100.127.0.1",
            "127.0.0.1", "169.254.1.1", "[::1]", "[fc00::1]", "[fdff::1]", "[fe80::1]", "[febf::1]"
        )
        for (host in private) assertNotNull(host, of(host))
        val others = listOf(
            "10.evil.com", "127.0.0.1.nip.io", "localhost", "deck.local", "8.8.8.8", "11.0.0.1",
            "172.15.0.1", "172.32.0.1", "192.169.0.1", "100.63.0.1", "100.128.0.1", "169.253.0.1",
            "010.0.0.1", "192.168.01.20", "[2001:db8::1]", "[fec0::1]", "[::ffff:10.0.0.1]", "[fe80::1%25eth0]"
        )
        for (host in others) assertNull(host, of(host))
    }

    @Test fun aBodyThatIsNotJsonIsAFailure() {
        assertEquals(StatusOutcome.Failed(EnrollmentFailure.MALFORMED), statusOutcomeOf(200, "<html>").outcome)
        assertEquals(
            ProposeOutcome.Failed(EnrollmentFailure.MALFORMED),
            proposeOutcomeOf(200, "<html>", deck, FINGERPRINT)
        )
    }

    @Test fun aBodyOverTheSizeBoundIsAFailure() {
        OneShotDeck(answering("x".repeat(4096))).use { assertEquals(4096, post(it.url).body.length) }
        OneShotDeck(answering("x".repeat(4097))).use {
            assertEquals(EnrollmentFailure.MALFORMED, failureOf { post(it.url) })
        }
    }

    @Test fun aRefusedAddressAndAMissingClientCertificateAreDistinctFailures() {
        assertEquals(StatusOutcome.Failed(EnrollmentFailure.FORBIDDEN_ADDRESS), statusOutcomeOf(403, "").outcome)
        assertEquals(
            StatusOutcome.Failed(EnrollmentFailure.NO_CLIENT_CERTIFICATE),
            statusOutcomeOf(401, """{"error":"no-client-certificate"}""").outcome
        )
    }

    @Test fun aCutConnectionIsANetworkFailure() {
        OneShotDeck { }.use { assertEquals(EnrollmentFailure.NETWORK, failureOf { post(it.url) }) }
    }

    @Test fun aSilentDeckTimesOutWithinItsBound() {
        val release = CountDownLatch(1)
        OneShotDeck { release.await(8, TimeUnit.SECONDS) }.use {
            val started = System.nanoTime()
            val reason = try {
                failureOf { post(it.url, timeoutMs = 300) }
            } finally {
                release.countDown()
            }
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
            assertEquals(EnrollmentFailure.NETWORK, reason)
            assertTrue("gave up after $elapsedMs ms", elapsedMs < 4000)
        }
    }

    @Test fun whateverTheWorkThrowsBecomesATypedFailure() {
        assertEquals(
            EnrollmentFailure.LOCKED,
            outcomeOf<EnrollmentFailure>({ throw FailedCall(EnrollmentFailure.LOCKED) }, { it })
        )
        assertEquals(
            EnrollmentFailure.UNEXPECTED,
            outcomeOf<EnrollmentFailure>({ throw IllegalStateException("boom") }, { it })
        )
    }

    @Test fun aDeviceKeyThatCannotSignIsAnIdentityFailure() {
        val unusable = object : PrivateKey {
            override fun getAlgorithm() = "EC"
            override fun getFormat(): String? = null
            override fun getEncoded(): ByteArray? = null
        }
        val broken = object : X509KeyManager by deviceKey {
            override fun getPrivateKey(alias: String?): PrivateKey = unusable
        }
        OneShotDeck(answering("{}")).use {
            assertEquals(EnrollmentFailure.IDENTITY, failureOf { post(it.url, keys = broken) })
        }
    }

    @Test fun aProposeAnswerWithAnExtraKeyIsRefused() {
        assertEquals(
            ProposeOutcome.Failed(EnrollmentFailure.MALFORMED),
            proposed(proposeAnswer().put("extra", 1))
        )
    }

    @Test fun aFractionalExpiryIsRefused() {
        assertEquals(
            ProposeOutcome.Failed(EnrollmentFailure.MALFORMED),
            proposed(proposeAnswer().put("expiresAtEpochMs", 1000.5))
        )
    }

    @Test fun onlyAKeySigningRawAndSha256DigestsServesTls() {
        val both = arrayOf(KeyProperties.DIGEST_NONE, KeyProperties.DIGEST_SHA256)
        val signing = KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY
        assertTrue(keyServesTls(both, signing))
        assertFalse(keyServesTls(arrayOf(KeyProperties.DIGEST_SHA256), signing))
        assertFalse(keyServesTls(arrayOf(KeyProperties.DIGEST_NONE), signing))
        assertFalse(keyServesTls(both, KeyProperties.PURPOSE_VERIFY))
    }

    @Test fun theKeyManagerOffersOneAliasAndNothingUnderAnyOther() {
        val keys = CompanionIdentity.keyManager()
        val alias = keys.chooseClientAlias(arrayOf("EC"), null, null)
        assertEquals(alias, keys.chooseClientAlias(arrayOf("RSA"), null, null))
        assertArrayEquals(arrayOf(alias), keys.getClientAliases("RSA", null))
        assertNull(keys.getPrivateKey("other"))
        assertNull(keys.getCertificateChain("other"))
        assertNull(keys.chooseServerAlias("EC", null, null))
    }
}
