package io.koryphaios.parastates

// Companion v2 enrolment, run by the native shell and never by a page: propose
// the device key with the QR token, then poll until the operator confirmed it
// at the Deck. Every answer is checked against the QR and the local key before
// anything is believed, and the credential goes to a store no plugin reaches.

import android.annotation.SuppressLint
import android.os.Handler
import android.os.Looper
import android.util.Log
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.net.Socket
import java.net.URI
import java.net.URISyntaxException
import java.net.URL
import java.security.GeneralSecurityException
import java.security.MessageDigest
import java.security.Signature
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.X509KeyManager
import javax.net.ssl.X509TrustManager

internal const val ID_MAX_LENGTH = 64
internal const val TOKEN_MAX_LENGTH = 128
internal const val FINGERPRINT_LENGTH = 64
internal val ID_PATTERN = Regex("^[A-Za-z0-9_-]{1,$ID_MAX_LENGTH}$")
internal val TOKEN_PATTERN = Regex("^[A-Za-z0-9_-]{16,$TOKEN_MAX_LENGTH}$")
private val SHA256_HEX = Regex("^[0-9a-f]{$FINGERPRINT_LENGTH}$")

private const val PROPOSE_PATH = "/companion/v2/propose"
private const val STATUS_PATH = "/companion/v2/status"
private const val MAX_RESPONSE_BYTES = 4096
/** Far longer than any `https://[IPv6]:port`: only a port padded with zeros gets there. */
internal const val MAX_ORIGIN_LENGTH = 267
private val IPV4 = Regex("^(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)$")

/**
 * A Deck lives on a private address, written as an IP literal: a name is refused
 * because what it resolves to is decided by whoever answers the DNS query.
 */
private fun isPrivateLiteral(host: String): Boolean {
    if (host.startsWith("[")) {
        val address = host.removeSurrounding("[", "]")
        if (address == "::1") return true
        if ('%' in address) return false
        val head = address.substringBefore(':').toIntOrNull(16) ?: return false
        return head and 0xfe00 == 0xfc00 || head and 0xffc0 == 0xfe80
    }
    if (!IPV4.matches(host)) return false
    val (first, second) = host.split('.').map { it.toInt() }
    return first == 10 || first == 127 ||
        first == 172 && second in 16..31 ||
        first == 192 && second == 168 ||
        first == 100 && second in 64..127 ||
        first == 169 && second == 254
}
private const val TIMEOUT_MS = 10_000

internal fun JSONObject.hasExactKeys(vararg names: String): Boolean =
    keys().asSequence().toSet() == names.toSet()

/** Integral JSON number only: org.json hands back Int, Long or Double. */
internal fun JSONObject.epochMs(key: String): Long? = when (val v = opt(key)) {
    is Int -> v.toLong()
    is Long -> v
    else -> null
}?.takeIf { it > 0 }

/** One way to reach a Deck: an https origin and the pin of the certificate served there. */
data class CompanionEndpoint(val origin: String, val serverCertFingerprint: String)

private fun endpointsOf(array: JSONArray): List<CompanionEndpoint>? {
    val endpoints = ArrayList<CompanionEndpoint>()
    for (index in 0 until array.length()) {
        val entry = array.opt(index) as? JSONObject ?: return null
        if (!entry.hasExactKeys("origin", "serverCertFingerprint")) return null
        val origin = entry.opt("origin") as? String ?: return null
        val pin = entry.opt("serverCertFingerprint") as? String ?: return null
        endpoints += CompanionEndpoint(origin, pin)
    }
    return endpoints
}

/** A Deck as its QR describes it, its endpoints in the order they are tried. */
class CompanionDeck private constructor(
    val deckId: String,
    val armEpoch: String,
    val endpoints: List<CompanionEndpoint>
) {
    fun endpointsJson(): JSONArray = JSONArray().also { array ->
        for (endpoint in endpoints) {
            array.put(
                JSONObject()
                    .put("origin", endpoint.origin)
                    .put("serverCertFingerprint", endpoint.serverCertFingerprint)
            )
        }
    }

    companion object {
        const val MAX_ENDPOINTS = 4

        /** Null for anything the Deck's own QR parser would refuse: one bad endpoint refuses them all. */
        fun of(deckId: String, armEpoch: String, endpoints: List<CompanionEndpoint>): CompanionDeck? {
            if (!ID_PATTERN.matches(deckId) || !ID_PATTERN.matches(armEpoch)) return null
            if (endpoints.size !in 1..MAX_ENDPOINTS) return null
            if (!endpoints.all { SHA256_HEX.matches(it.serverCertFingerprint) && isOrigin(it.origin) }) return null
            if (endpoints.map { addressKey(it.origin) }.toSet().size != endpoints.size) return null
            // Enrolment authenticates the first endpoint only: the others are the
            // same Deck only when they serve the same certificate.
            if (endpoints.map { it.serverCertFingerprint }.toSet().size != 1) return null
            return CompanionDeck(deckId, armEpoch, endpoints.toList())
        }

        fun of(deckId: String, armEpoch: String, endpoints: JSONArray?): CompanionDeck? =
            endpoints?.let { endpointsOf(it) }?.let { of(deckId, armEpoch, it) }

        private fun isOrigin(text: String): Boolean = try {
            val uri = URI(text)
            text.length <= MAX_ORIGIN_LENGTH && uri.scheme == "https" &&
                uri.host?.let { isPrivateLiteral(it) } == true && uri.rawUserInfo == null &&
                uri.rawPath.isNullOrEmpty() && uri.rawQuery == null && uri.rawFragment == null
        } catch (_: URISyntaxException) {
            false
        }

        /** Two spellings of one host and port are one origin. */
        private fun addressKey(origin: String): String {
            val uri = URI(origin)
            return "${uri.host.lowercase()}:${if (uri.port == -1) 443 else uri.port}"
        }
    }
}

data class CompanionRef(
    val deckId: String,
    val armEpoch: String,
    val candidateId: String,
    val clientKeyFingerprint: String
)

enum class EnrollmentFailure {
    BAD_REQUEST, BAD_IDENTITY, BAD_TOKEN, NOT_ARMED, LOCKED, BUSY, FULL,
    NO_CLIENT_CERTIFICATE, FORBIDDEN_ADDRESS, TOO_LARGE, INTERNAL,
    /** A well-formed answer naming another Deck, epoch or key. */
    MISMATCH,
    MALFORMED, UNEXPECTED_STATUS,
    /** The server certificate is not the one the QR pinned. */
    SERVER_PIN,
    /** The device key could not be read or used. */
    IDENTITY,
    NETWORK,
    /** A local failure no other value names; the cause is in the log. */
    UNEXPECTED
}

sealed class ProposeOutcome {
    data class Proposed(val ref: CompanionRef, val expiresAtEpochMs: Long) : ProposeOutcome()
    data class Failed(val reason: EnrollmentFailure) : ProposeOutcome()
}

/** No outcome exposes a credential: it is stored in [CompanionAdmissionStore], and only there. */
sealed class StatusOutcome {
    data class Pending(val expiresAtEpochMs: Long) : StatusOutcome()
    /**
     * Nothing is stored yet: [commit] does it and returns the deckId it had to
     * evict. Left to the receiver, so that a pairing cancelled meanwhile leaves
     * no trace.
     */
    class Admitted(val commit: () -> String?) : StatusOutcome()
    object Gone : StatusOutcome()
    data class Failed(val reason: EnrollmentFailure) : StatusOutcome()
}

private val COMMON_ERRORS = mapOf(
    401 to mapOf("no-client-certificate" to EnrollmentFailure.NO_CLIENT_CERTIFICATE),
    413 to mapOf("bad-request" to EnrollmentFailure.TOO_LARGE),
    500 to mapOf("internal" to EnrollmentFailure.INTERNAL)
)

private val PROPOSE_ERRORS = COMMON_ERRORS + mapOf(
    400 to mapOf("bad-request" to EnrollmentFailure.BAD_REQUEST, "bad-identity" to EnrollmentFailure.BAD_IDENTITY),
    403 to mapOf("bad-token" to EnrollmentFailure.BAD_TOKEN),
    409 to mapOf("not-armed" to EnrollmentFailure.NOT_ARMED),
    429 to mapOf(
        "locked" to EnrollmentFailure.LOCKED,
        "busy" to EnrollmentFailure.BUSY,
        "full" to EnrollmentFailure.FULL
    )
)

private val STATUS_ERRORS = COMMON_ERRORS + mapOf(
    400 to mapOf("bad-request" to EnrollmentFailure.BAD_REQUEST)
)

/** A 403 with no body is the address allow-set refusing before anything else. */
private fun errorOf(code: Int, body: String, table: Map<Int, Map<String, EnrollmentFailure>>): EnrollmentFailure {
    if (code == 403 && body.isEmpty()) return EnrollmentFailure.FORBIDDEN_ADDRESS
    val known = table[code] ?: return EnrollmentFailure.UNEXPECTED_STATUS
    return try {
        val json = JSONObject(body)
        val error = json.opt("error") as? String
        if (!json.hasExactKeys("error") || error == null) EnrollmentFailure.MALFORMED
        else known[error] ?: EnrollmentFailure.MALFORMED
    } catch (_: JSONException) {
        EnrollmentFailure.MALFORMED
    }
}

/** Accepts exactly the certificate whose DER hashes to the QR pin, and records a refusal. */
private class PinnedTrust(private val pin: String) : X509TrustManager {
    @Volatile var refused = false

    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        val leaf = chain?.firstOrNull()
        if (leaf != null && MessageDigest.isEqual(sha256Hex(leaf.encoded).toByteArray(), pin.toByteArray())) return
        refused = true
        throw CertificateException("server certificate does not match the pin")
    }

    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        throw CertificateException("no client is trusted here")
    }

    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
}

private fun refOf(json: JSONObject): CompanionRef? {
    if (!json.hasExactKeys("deckId", "armEpoch", "candidateId", "clientKeyFingerprint")) return null
    val deckId = json.opt("deckId") as? String ?: return null
    val armEpoch = json.opt("armEpoch") as? String ?: return null
    val candidateId = json.opt("candidateId") as? String ?: return null
    val key = json.opt("clientKeyFingerprint") as? String ?: return null
    if (!ID_PATTERN.matches(candidateId)) return null
    return CompanionRef(deckId, armEpoch, candidateId, key)
}

private fun objectOf(body: String): JSONObject? = try {
    JSONObject(body)
} catch (_: JSONException) {
    null
}

internal fun refMatches(ref: CompanionRef, deck: CompanionDeck, fingerprint: String): Boolean =
    ref.deckId == deck.deckId && ref.armEpoch == deck.armEpoch && ref.clientKeyFingerprint == fingerprint

/** What a propose answer means for this Deck and this device key. No I/O, no log. */
internal fun proposeOutcomeOf(code: Int, body: String, deck: CompanionDeck, fingerprint: String): ProposeOutcome {
    if (code != 200) return ProposeOutcome.Failed(errorOf(code, body, PROPOSE_ERRORS))
    val json = objectOf(body) ?: return ProposeOutcome.Failed(EnrollmentFailure.MALFORMED)
    val ref = (json.opt("ref") as? JSONObject)?.let { refOf(it) }
    val expires = json.epochMs("expiresAtEpochMs")
    if (!json.hasExactKeys("ref", "expiresAtEpochMs") || ref == null || expires == null) {
        return ProposeOutcome.Failed(EnrollmentFailure.MALFORMED)
    }
    if (!refMatches(ref, deck, fingerprint)) return ProposeOutcome.Failed(EnrollmentFailure.MISMATCH)
    return ProposeOutcome.Proposed(ref, expires)
}

/** A status answer: an outcome, or, when it admits the key, the credential and no outcome. */
internal class StatusReading(val outcome: StatusOutcome?, val credential: String?)

/**
 * What a status answer means. The answer names no Deck and no key: the ref sent
 * was checked against both before the request left, so there is nothing to match here.
 */
internal fun statusOutcomeOf(code: Int, body: String): StatusReading {
    val malformed = StatusReading(StatusOutcome.Failed(EnrollmentFailure.MALFORMED), null)
    if (code != 200) return StatusReading(StatusOutcome.Failed(errorOf(code, body, STATUS_ERRORS)), null)
    val json = objectOf(body) ?: return malformed
    return when (json.opt("state")) {
        "pending" -> json.epochMs("expiresAtEpochMs")
            ?.takeIf { json.hasExactKeys("state", "expiresAtEpochMs") }
            ?.let { StatusReading(StatusOutcome.Pending(it), null) }
            ?: malformed
        "admitted" -> {
            val credential = json.opt("credential") as? String
            if (!json.hasExactKeys("state", "credential") || credential == null || !TOKEN_PATTERN.matches(credential)) malformed
            else StatusReading(null, credential)
        }
        "gone" -> if (json.hasExactKeys("state")) StatusReading(StatusOutcome.Gone, null) else malformed
        else -> malformed
    }
}

internal class Answer(val code: Int, val body: String)

internal class FailedCall(val reason: EnrollmentFailure) : Exception()

// The pin authenticates the Deck; its self-signed certificate names an address, not a host to verify.
@SuppressLint("BadHostnameVerifier")
private val ANY_HOST = HostnameVerifier { _, _ -> true }

private val DEADLINES = Executors.newSingleThreadScheduledExecutor { task ->
    Thread(task, "parastates-deadline").apply { isDaemon = true }
}

/**
 * The sockets of one call. A socket added once [closeAll] ran is closed at once: registering and
 * sweeping share a lock, so none escapes by being created while the deadline fires.
 */
internal class SocketTracker {
    private val sockets = ArrayList<Socket>()
    private var closed = false

    fun add(socket: Socket) {
        val late = synchronized(this) {
            if (!closed) sockets += socket
            closed
        }
        if (late) closeTraced(socket)
    }

    fun closeAll() {
        val open = synchronized(this) {
            closed = true
            sockets.toList()
        }
        open.forEach { closeTraced(it) }
    }

    private fun closeTraced(socket: Socket) {
        try {
            socket.close()
        } catch (e: Exception) {
            Log.w("parastates", "companion socket close failed", e)
        }
    }
}

/** Hands every socket the connection opens to [onSocket], so that a deadline can close the one a read is blocked on. */
internal class TrackingSocketFactory(
    private val delegate: SSLSocketFactory,
    private val onSocket: (Socket) -> Unit
) : SSLSocketFactory() {
    private fun <T : Socket> tracked(socket: T): T = socket.also(onSocket)

    override fun getDefaultCipherSuites(): Array<String> = delegate.defaultCipherSuites
    override fun getSupportedCipherSuites(): Array<String> = delegate.supportedCipherSuites
    override fun createSocket(): Socket = tracked(delegate.createSocket())
    override fun createSocket(s: Socket, host: String?, port: Int, autoClose: Boolean): Socket {
        onSocket(s)
        return tracked(delegate.createSocket(s, host, port, autoClose))
    }
    override fun createSocket(host: String?, port: Int): Socket = tracked(delegate.createSocket(host, port))
    override fun createSocket(host: String?, port: Int, local: InetAddress?, localPort: Int): Socket =
        tracked(delegate.createSocket(host, port, local, localPort))
    override fun createSocket(host: InetAddress?, port: Int): Socket = tracked(delegate.createSocket(host, port))
    override fun createSocket(address: InetAddress?, port: Int, local: InetAddress?, localPort: Int): Socket =
        tracked(delegate.createSocket(address, port, local, localPort))
}

/**
 * One POST to the pinned server with the device key; every transport failure is a [FailedCall].
 * [timeoutMs] bounds each wait for data, so a server sending a byte just inside it holds the call open:
 * [deadlineMs], when given, is the whole call's limit and closes the connection.
 */
internal fun postPinned(
    url: String,
    pin: String,
    keyManager: X509KeyManager,
    body: ByteArray,
    timeoutMs: Int = TIMEOUT_MS,
    deadlineMs: Int? = null
): Answer {
    val trust = PinnedTrust(pin)
    val context = try {
        SSLContext.getInstance("TLS").apply { init(arrayOf(keyManager), arrayOf(trust), null) }
    } catch (e: GeneralSecurityException) {
        Log.w("parastates", "companion TLS context could not be built", e)
        throw FailedCall(EnrollmentFailure.IDENTITY)
    }
    val conn = URL(url).openConnection() as HttpsURLConnection
    val expired = AtomicBoolean(false)
    val sockets = SocketTracker()
    // disconnect() alone waits for the rest of a response the server is dripping: the sockets are closed first.
    val deadline = deadlineMs?.let {
        DEADLINES.schedule({
            expired.set(true)
            sockets.closeAll()
            conn.disconnect()
        }, it.toLong(), TimeUnit.MILLISECONDS)
    }
    try {
        conn.sslSocketFactory = if (deadlineMs == null) context.socketFactory else TrackingSocketFactory(context.socketFactory, sockets::add)
        conn.hostnameVerifier = ANY_HOST
        conn.connectTimeout = timeoutMs
        conn.readTimeout = timeoutMs
        conn.useCaches = false
        conn.instanceFollowRedirects = false
        conn.requestMethod = "POST"
        conn.doOutput = true
        conn.setRequestProperty("content-type", "application/json; charset=utf-8")
        conn.setFixedLengthStreamingMode(body.size)
        conn.outputStream.use { it.write(body) }
        val code = conn.responseCode
        val stream = if (code < 400) conn.inputStream else conn.errorStream
        val text = stream?.use { readBounded(it) } ?: ""
        if (expired.get()) throw FailedCall(EnrollmentFailure.NETWORK)
        return Answer(code, text)
    } catch (e: IOException) {
        val reason = when {
            trust.refused -> EnrollmentFailure.SERVER_PIN
            expired.get() -> EnrollmentFailure.NETWORK
            !canSign(keyManager) -> EnrollmentFailure.IDENTITY
            else -> EnrollmentFailure.NETWORK
        }
        Log.w("parastates", "companion enrolment request failed ($reason)", e)
        throw FailedCall(reason)
    } finally {
        deadline?.cancel(false)
        conn.disconnect()
    }
}

/** Asks the key itself: Android's TLS stack swallows a signing error and reports a bare handshake failure. */
private fun canSign(keys: X509KeyManager): Boolean = try {
    val key = keys.getPrivateKey(keys.chooseClientAlias(arrayOf("EC"), null, null))
    Signature.getInstance("NONEwithECDSA").run {
        initSign(key)
        update(ByteArray(32))
        sign()
    }
    true
} catch (e: Exception) {
    Log.w("parastates", "companion device key cannot sign", e)
    false
}

private fun readBounded(input: InputStream): String {
    val out = ByteArrayOutputStream()
    val chunk = ByteArray(1024)
    while (true) {
        val n = input.read(chunk)
        if (n < 0) break
        out.write(chunk, 0, n)
        if (out.size() > MAX_RESPONSE_BYTES) {
            Log.w("parastates", "companion enrolment answer over $MAX_RESPONSE_BYTES bytes")
            throw FailedCall(EnrollmentFailure.MALFORMED)
        }
    }
    return out.toString("UTF-8")
}

/** A ref naming another Deck, epoch or key is never sent; only an admitted answer stores anything. */
internal fun statusExchange(
    ref: CompanionRef,
    deck: CompanionDeck,
    fingerprint: String,
    admissions: CompanionAdmissionStore,
    post: (String, JSONObject) -> Answer
): StatusOutcome {
    if (!refMatches(ref, deck, fingerprint)) return StatusOutcome.Failed(EnrollmentFailure.MISMATCH)
    val body = JSONObject().put(
        "ref",
        JSONObject()
            .put("deckId", ref.deckId)
            .put("armEpoch", ref.armEpoch)
            .put("candidateId", ref.candidateId)
            .put("clientKeyFingerprint", ref.clientKeyFingerprint)
    )
    val answer = post(STATUS_PATH, body)
    val reading = statusOutcomeOf(answer.code, answer.body)
    reading.credential?.let { credential -> return StatusOutcome.Admitted { admissions.save(deck, credential) } }
    val outcome = checkNotNull(reading.outcome)
    if (outcome is StatusOutcome.Failed) Log.w("parastates", "companion status refused (${outcome.reason}, HTTP ${answer.code})")
    return outcome
}

/** What [work] returns, or the typed failure for whatever it throws. */
internal fun <T> outcomeOf(work: () -> T, failed: (EnrollmentFailure) -> T): T = try {
    work()
} catch (e: FailedCall) {
    failed(e.reason)
} catch (e: Exception) {
    Log.w("parastates", "companion enrolment failed locally", e)
    failed(EnrollmentFailure.UNEXPECTED)
}

class CompanionEnrollment(
    private val deck: CompanionDeck,
    private val admissions: CompanionAdmissionStore,
    private val toMain: (() -> Unit) -> Unit = { MAIN.post(it) }
) {

    companion object {
        private val EXECUTOR = Executors.newSingleThreadExecutor()
        private val MAIN = Handler(Looper.getMainLooper())
    }

    fun propose(token: String, done: (ProposeOutcome) -> Unit) {
        if (!TOKEN_PATTERN.matches(token)) {
            done(ProposeOutcome.Failed(EnrollmentFailure.BAD_REQUEST))
            return
        }
        submit({ proposeNow(token) }, { ProposeOutcome.Failed(it) }, done)
    }

    fun status(ref: CompanionRef, done: (StatusOutcome) -> Unit) {
        submit({ statusNow(ref) }, { StatusOutcome.Failed(it) }, done)
    }

    /** `done` runs exactly once, on the main thread, whatever `work` throws. */
    private fun <T> submit(work: () -> T, failed: (EnrollmentFailure) -> T, done: (T) -> Unit) {
        EXECUTOR.execute {
            val outcome = outcomeOf(work, failed)
            toMain { done(outcome) }
        }
    }

    private fun proposeNow(token: String): ProposeOutcome {
        val fingerprint = localFingerprint()
        val answer = post(PROPOSE_PATH, JSONObject().put("token", token))
        val outcome = proposeOutcomeOf(answer.code, answer.body, deck, fingerprint)
        if (outcome is ProposeOutcome.Failed) Log.w("parastates", "companion propose refused (${outcome.reason}, HTTP ${answer.code})")
        return outcome
    }

    private fun statusNow(ref: CompanionRef): StatusOutcome =
        statusExchange(ref, deck, localFingerprint(), admissions, ::post)

    private fun localFingerprint(): String = try {
        CompanionIdentity.fingerprint()
    } catch (e: GeneralSecurityException) {
        Log.w("parastates", "companion device key unreadable", e)
        throw FailedCall(EnrollmentFailure.IDENTITY)
    }

    /** Enrolment happens beside the Deck: only its first endpoint is used. */
    private fun post(path: String, body: JSONObject): Answer = postPinned(
        deck.endpoints.first().origin + path,
        deck.endpoints.first().serverCertFingerprint,
        CompanionIdentity.keyManager(),
        body.toString().toByteArray(Charsets.UTF_8)
    )
}
