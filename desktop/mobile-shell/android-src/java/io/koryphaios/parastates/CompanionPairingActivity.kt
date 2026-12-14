package io.koryphaios.parastates

// Companion pairing, native from end to end: shows the fingerprint of this
// phone's own key, proposes that key to the Deck, and waits while the operator
// types there the number shown for this request. The credential goes straight to
// the native store.

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowManager
import android.widget.Button
import android.widget.GridLayout
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONException
import java.io.IOException
import java.security.GeneralSecurityException
import kotlin.concurrent.thread

private const val POLL_MS = 2_000L
/** The Deck keeps a candidate 2 minutes; the margin covers the answer that carried it. */
private const val EXPIRED_AFTER_MS = 115_000L
/** Measured on the monotonic clock: the Deck's expiry date is on another machine's clock. */
private const val GIVE_UP_AFTER_MS = 150_000L
private const val MAX_NETWORK_FAILURES = 5

private const val CODE_CANCELLED = "cancelled"
private const val CODE_EXPIRED = "expired"
private const val CODE_REJECTED = "rejected"

/** The code the shell's JavaScript receives for a failure. */
internal val EnrollmentFailure.code: String get() = name.lowercase().replace('_', '-')

/** The device code as displayed: two blocks of three are easier to copy. */
internal fun codeShown(code: String): String = code.chunked(3).joinToString(" ")

/** Spelled digit by digit, or a screen reader announces one large number. */
internal fun codeSpoken(code: String): String = code.toList().joinToString(" ")

internal sealed class PairingStep {
    object Poll : PairingStep()
    class Admitted(val commit: () -> String?) : PairingStep()
    data class Failed(val code: String) : PairingStep()
}

private fun pollOrGiveUp(elapsedMs: Long): PairingStep =
    if (elapsedMs >= GIVE_UP_AFTER_MS) PairingStep.Failed(CODE_EXPIRED) else PairingStep.Poll

/**
 * What to do after a status answer. [elapsedMs] runs since the proposal was
 * accepted, [networkFailures] counts the consecutive ones, this answer included.
 */
internal fun pairingStep(outcome: StatusOutcome, elapsedMs: Long, networkFailures: Int): PairingStep = when (outcome) {
    is StatusOutcome.Admitted -> PairingStep.Admitted(outcome.commit)
    StatusOutcome.Gone -> PairingStep.Failed(if (elapsedMs >= EXPIRED_AFTER_MS) CODE_EXPIRED else CODE_REJECTED)
    is StatusOutcome.Pending -> pollOrGiveUp(elapsedMs)
    is StatusOutcome.Failed ->
        if (outcome.reason == EnrollmentFailure.NETWORK && networkFailures < MAX_NETWORK_FAILURES) pollOrGiveUp(elapsedMs)
        else PairingStep.Failed(outcome.reason.code)
}

/** Null resolves `pairDeck`; anything else is the code it rejects with. */
internal fun pairingRejection(resultCode: Int, code: String?): String? = when (resultCode) {
    Activity.RESULT_OK -> null
    Activity.RESULT_CANCELED -> CODE_CANCELLED
    else -> code ?: EnrollmentFailure.UNEXPECTED.code
}

/**
 * Store an admission and report it, unless the screen is closing: then nothing
 * is written. Runs on the main thread, where cancelling runs too, so no cancel
 * lands between the check and the write.
 */
internal fun admit(closing: Boolean, step: PairingStep.Admitted, delivered: (String?) -> Unit, failed: () -> Unit) {
    if (closing) return
    val evicted = try {
        step.commit()
    } catch (e: IOException) {
        Log.w("parastates", "the companion admission could not be stored", e)
        failed()
        return
    }
    delivered(evicted)
}

/** The Deck as the pairing screen receives it, every endpoint included. */
internal fun pairingExtras(deck: CompanionDeck): Map<String, String> =
    mapOf("deckId" to deck.deckId, "armEpoch" to deck.armEpoch, "endpoints" to deck.endpointsJson().toString())

internal fun pairingDeck(extra: (String) -> String?): CompanionDeck? {
    val endpoints = try {
        JSONArray(extra("endpoints").orEmpty())
    } catch (_: JSONException) {
        return null
    }
    return CompanionDeck.of(extra("deckId").orEmpty(), extra("armEpoch").orEmpty(), endpoints)
}

/** What `pairDeck` resolves; `evictedDeckId` only when an admission was dropped. */
internal fun pairingAnswer(deckId: String, armEpoch: String, evictedDeckId: String?): Map<String, String> =
    buildMap {
        put("deckId", deckId)
        put("armEpoch", armEpoch)
        if (evictedDeckId != null) put("evictedDeckId", evictedDeckId)
    }

class CompanionPairingActivity : Activity() {

    companion object {
        const val EXTRA_CODE = "code"
        const val EXTRA_EVICTED = "evictedDeckId"

        fun intent(ctx: Context, deck: CompanionDeck, token: String): Intent =
            Intent(ctx, CompanionPairingActivity::class.java).also { intent ->
                pairingExtras(deck).forEach { (key, value) -> intent.putExtra(key, value) }
                intent.putExtra("token", token)
            }
    }

    private val handler = Handler(Looper.getMainLooper())
    private var proposedAtMs = 0L
    private var networkFailures = 0
    private lateinit var codeView: TextView
    private lateinit var grid: GridLayout
    private lateinit var status: TextView

    private val closing: Boolean get() = isFinishing || isDestroyed

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // The number here must be read off this phone: no capture or screen share may carry it.
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            setRecentsScreenshotEnabled(false)
        }

        val deck = pairingDeck(intent::getStringExtra)
        if (deck == null) {
            fail(EnrollmentFailure.BAD_REQUEST.code)
            return
        }
        val token = intent.getStringExtra("token").orEmpty()
        setContentView(buildContent())

        // The first use generates the key, which is too slow for the UI thread.
        thread(name = "parastates-pairing") {
            val fingerprint = try {
                CompanionIdentity.fingerprint()
            } catch (e: GeneralSecurityException) {
                Log.w("parastates", "companion device key unreadable", e)
                null
            }
            runOnUiThread {
                if (closing) return@runOnUiThread
                if (fingerprint == null) {
                    fail(EnrollmentFailure.IDENTITY.code)
                    return@runOnUiThread
                }
                show(fingerprint)
                propose(CompanionEnrollment(deck, CompanionAdmissionStore.of(this)), token, fingerprint)
            }
        }
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    private fun propose(enrollment: CompanionEnrollment, token: String, fingerprint: String) {
        status.text = "Asking the Deck..."
        enrollment.propose(token) { outcome ->
            if (closing) return@propose
            when (outcome) {
                is ProposeOutcome.Failed -> fail(outcome.reason.code)
                is ProposeOutcome.Proposed -> {
                    proposedAtMs = SystemClock.elapsedRealtime()
                    showCode(companionDeviceCode(fingerprint, outcome.ref.candidateId))
                    status.text = "Waiting for the Deck to confirm."
                    pollLater(enrollment, outcome.ref)
                }
            }
        }
    }

    private fun pollLater(enrollment: CompanionEnrollment, ref: CompanionRef) {
        handler.postDelayed({
            enrollment.status(ref) { outcome ->
                if (closing) return@status
                val cut = outcome is StatusOutcome.Failed && outcome.reason == EnrollmentFailure.NETWORK
                networkFailures = if (cut) networkFailures + 1 else 0
                val elapsedMs = SystemClock.elapsedRealtime() - proposedAtMs
                when (val step = pairingStep(outcome, elapsedMs, networkFailures)) {
                    PairingStep.Poll -> pollLater(enrollment, ref)
                    is PairingStep.Admitted -> admit(closing, step, ::deliver) { fail(EnrollmentFailure.UNEXPECTED.code) }
                    is PairingStep.Failed -> fail(step.code)
                }
            }
        }, POLL_MS)
    }

    private fun deliver(evictedDeckId: String?) {
        setResult(RESULT_OK, Intent().putExtra(EXTRA_EVICTED, evictedDeckId))
        finish()
    }

    private fun fail(code: String) {
        setResult(RESULT_FIRST_USER, Intent().putExtra(EXTRA_CODE, code))
        finish()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun text(content: String, size: Float): TextView = TextView(this).apply {
        text = content
        textSize = size
        gravity = Gravity.CENTER
        setPadding(dp(8), dp(8), dp(8), dp(8))
    }

    private fun buildContent(): View {
        codeView = text("", 40f).apply { typeface = Typeface.MONOSPACE }
        grid = GridLayout(this).apply { columnCount = 4 }
        status = text("Reading this phone's key...", 14f)
        // Back and Cancel both finish without a result, which reads as cancelled.
        val cancel = Button(this).apply {
            text = "Cancel"
            setOnClickListener { finish() }
        }
        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            fitsSystemWindows = true
            setPadding(dp(16), dp(16), dp(16), dp(16))
            addView(text("Compare the groups with the Deck's, then type this number there. If the groups differ or the number is not accepted, reject on the Deck.", 16f))
            addView(codeView)
            addView(grid, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
            addView(status)
            addView(cancel, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
        }
    }

    private fun show(fingerprint: String) {
        for (group in CompanionIdentity.groups(fingerprint)) {
            grid.addView(text(group, 20f).apply { typeface = Typeface.MONOSPACE })
        }
    }

    private fun showCode(code: String) {
        codeView.text = codeShown(code)
        codeView.contentDescription = codeSpoken(code)
    }
}
