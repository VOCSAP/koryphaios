package io.koryphaios.parastates

// What a paired Deck says about itself without being opened: bounded counters, read over the
// channel enrolment uses (pinned server certificate, device key) and never by a page.

import android.util.Log
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ExecutorService
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import javax.net.ssl.X509KeyManager

internal const val SUMMARY_PATH = "/companion/summary"
internal const val SUMMARY_COUNTER_MAX = 9999
internal const val SUMMARY_TIMEOUT_MS = 3_000
internal const val SUMMARY_DEADLINE_MS = 3_000
internal const val SUMMARY_WORKERS = 4
internal const val SUMMARY_QUEUE = 8
private const val SUMMARY_BODY_MAX = 512
private val SUMMARY_KEYS = setOf("v", "working", "idle", "unknown", "background", "waiting", "unread")

internal data class DeckSummary(
    val working: Int,
    val idle: Int,
    val unknown: Int,
    val background: Int,
    val waiting: Int,
    val unread: Int
)

internal enum class DeckState { ACTIVE, INACTIVE_SHELL, INACTIVE }

internal sealed class SummaryOutcome {
    data class Reading(val summary: DeckSummary) : SummaryOutcome()
    object Unreachable : SummaryOutcome()
    object CertChanged : SummaryOutcome()
    object NotPaired : SummaryOutcome()
}

/**
 * The summary is one flat object of lowercase keys and integer literals, and nothing a lenient JSON
 * parser would add to that is read: no comment, no repeated key, no nesting, no text after the object.
 */
internal fun readSummaryObject(body: String): Map<String, Int>? {
    if (body.length > SUMMARY_BODY_MAX) return null
    var i = 0
    fun skip() {
        while (i < body.length && body[i] in " \t\r\n") i++
    }
    skip()
    if (i >= body.length || body[i] != '{') return null
    i++
    val fields = LinkedHashMap<String, Int>()
    while (true) {
        skip()
        if (i >= body.length || body[i] != '"') return null
        val keyStart = ++i
        while (i < body.length && body[i] in 'a'..'z') i++
        if (i >= body.length || body[i] != '"' || i == keyStart) return null
        val key = body.substring(keyStart, i++)
        skip()
        if (i >= body.length || body[i] != ':') return null
        i++
        skip()
        val digitsStart = i
        while (i < body.length && body[i] in '0'..'9') i++
        val digits = body.substring(digitsStart, i)
        if (digits.isEmpty() || digits.length > 5 || (digits.length > 1 && digits[0] == '0')) return null
        if (fields.put(key, digits.toInt()) != null) return null
        skip()
        if (i >= body.length) return null
        when (body[i++]) {
            ',' -> continue
            '}' -> break
            else -> return null
        }
    }
    skip()
    return if (i == body.length) fields else null
}

private fun Map<String, Int>.counter(key: String): Int? = this[key]?.takeIf { it in 0..SUMMARY_COUNTER_MAX }

/** Anything but the exact summary means this server does not admit this phone; a server error says nothing of the pairing. */
internal fun summaryOutcomeOf(code: Int, body: String): SummaryOutcome {
    if (code == 401 || code == 403) return SummaryOutcome.NotPaired
    if (code != 200) return SummaryOutcome.Unreachable
    val fields = readSummaryObject(body) ?: return SummaryOutcome.NotPaired
    if (fields.keys != SUMMARY_KEYS || fields["v"] != 1) return SummaryOutcome.NotPaired
    return SummaryOutcome.Reading(
        DeckSummary(
            fields.counter("working") ?: return SummaryOutcome.NotPaired,
            fields.counter("idle") ?: return SummaryOutcome.NotPaired,
            fields.counter("unknown") ?: return SummaryOutcome.NotPaired,
            fields.counter("background") ?: return SummaryOutcome.NotPaired,
            fields.counter("waiting") ?: return SummaryOutcome.NotPaired,
            fields.counter("unread") ?: return SummaryOutcome.NotPaired
        )
    )
}

internal fun deckStateOf(summary: DeckSummary): DeckState = when {
    summary.working > 0 -> DeckState.ACTIVE
    summary.background > 0 -> DeckState.INACTIVE_SHELL
    else -> DeckState.INACTIVE
}

internal fun summaryUrl(endpoint: CompanionEndpoint): String = endpoint.origin + SUMMARY_PATH

/**
 * Walks the endpoints in order. An answer ends the walk, a server error excepted; a network failure moves on.
 * A refused pin is remembered: a server that answered under another certificate is not this Deck.
 */
internal fun summaryExchange(deck: CompanionDeck, post: (CompanionEndpoint) -> Answer): SummaryOutcome {
    var pinRefused = false
    for (endpoint in deck.endpoints) {
        val answer = try {
            post(endpoint)
        } catch (e: FailedCall) {
            when (e.reason) {
                EnrollmentFailure.SERVER_PIN -> pinRefused = true
                EnrollmentFailure.MALFORMED -> {
                    Log.w("parastates", "companion summary answer unreadable")
                    return SummaryOutcome.NotPaired
                }
                else -> Unit
            }
            continue
        }
        val outcome = summaryOutcomeOf(answer.code, answer.body)
        if (outcome is SummaryOutcome.NotPaired) Log.w("parastates", "companion summary refused (HTTP ${answer.code})")
        if (outcome !is SummaryOutcome.Unreachable) return outcome
    }
    return if (pinRefused) SummaryOutcome.CertChanged else SummaryOutcome.Unreachable
}

internal fun summaryCall(
    endpoint: CompanionEndpoint,
    keys: X509KeyManager,
    timeoutMs: Int = SUMMARY_TIMEOUT_MS,
    deadlineMs: Int = SUMMARY_DEADLINE_MS
): Answer =
    postPinned(summaryUrl(endpoint), endpoint.serverCertFingerprint, keys, "{}".toByteArray(Charsets.UTF_8), timeoutMs, deadlineMs)

internal fun summaryOf(deck: CompanionDeck): SummaryOutcome =
    summaryExchange(deck) { summaryCall(it, CompanionIdentity.keyManager()) }

/**
 * Runs the summary requests on a bounded pool, one at a time per key: a request for a key already in
 * flight joins it and shares its outcome. Every caller is resolved exactly once, a request the pool
 * cannot take as unreachable.
 */
internal class SummaryGate(private val pool: ExecutorService) {
    private val waiting = HashMap<String, MutableList<(SummaryOutcome) -> Unit>>()

    fun ask(key: String, work: () -> SummaryOutcome, done: (SummaryOutcome) -> Unit) {
        synchronized(waiting) {
            val running = waiting[key]
            if (running != null) {
                running += done
                return
            }
            waiting[key] = mutableListOf(done)
        }
        try {
            pool.execute {
                // An Error is not an Exception: whatever the work throws still resolves its callers.
                val outcome = try {
                    work()
                } catch (e: Throwable) {
                    Log.w("parastates", "companion summary failed locally", e)
                    SummaryOutcome.Unreachable
                }
                finish(key, outcome)
            }
        } catch (e: RejectedExecutionException) {
            Log.w("parastates", "companion summary refused: too many requests", e)
            finish(key, SummaryOutcome.Unreachable)
        }
    }

    private fun finish(key: String, outcome: SummaryOutcome) {
        val callers = synchronized(waiting) { waiting.remove(key) } ?: return
        for (caller in callers) {
            try {
                caller(outcome)
            } catch (e: Throwable) {
                Log.w("parastates", "companion summary caller failed", e)
            }
        }
    }
}

internal fun summaryPool(workers: Int, queued: Int): ThreadPoolExecutor =
    ThreadPoolExecutor(workers, workers, 30, TimeUnit.SECONDS, ArrayBlockingQueue<Runnable>(queued)) { task ->
        Thread(task, "parastates-summary").apply { isDaemon = true }
    }.apply { allowCoreThreadTimeOut(true) }

internal val SUMMARY_GATE = SummaryGate(summaryPool(SUMMARY_WORKERS, SUMMARY_QUEUE))

internal fun summaryAnswerOf(outcome: SummaryOutcome): Map<String, Any> = when (outcome) {
    is SummaryOutcome.Reading -> mapOf(
        "state" to "reading",
        "session" to when (deckStateOf(outcome.summary)) {
            DeckState.ACTIVE -> "active"
            DeckState.INACTIVE_SHELL -> "inactiveShell"
            DeckState.INACTIVE -> "inactive"
        },
        "working" to outcome.summary.working,
        "idle" to outcome.summary.idle,
        "unknown" to outcome.summary.unknown,
        "background" to outcome.summary.background,
        "waiting" to outcome.summary.waiting,
        "unread" to outcome.summary.unread
    )
    SummaryOutcome.Unreachable -> mapOf("state" to "unreachable")
    SummaryOutcome.CertChanged -> mapOf("state" to "certChanged")
    SummaryOutcome.NotPaired -> mapOf("state" to "notPaired")
}
