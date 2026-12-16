package io.koryphaios.parastates

// Native capabilities a WebView cannot have; the shell degrades to a no-op when this plugin is absent.

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import androidx.webkit.WebViewFeature
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.IOException
import java.security.GeneralSecurityException

/**
 * The code `resetDeviceKey` rejects with, or null. Admissions go first: when they
 * cannot be erased nothing has changed, while a key deleted first would strand
 * admissions that the next key, a new one, cannot use.
 */
internal fun resetFailure(clearAdmissions: () -> Unit, deleteKey: () -> Unit): String? {
    try {
        clearAdmissions()
    } catch (e: IOException) {
        Log.w("parastates", "companion admissions could not be erased", e)
        return EnrollmentFailure.UNEXPECTED.code
    }
    try {
        deleteKey()
    } catch (e: GeneralSecurityException) {
        Log.w("parastates", "companion device key could not be deleted", e)
        return EnrollmentFailure.IDENTITY.code
    }
    return null
}

/** The Deck a `pairDeck` call describes, every endpoint included. */
internal fun deckOfCall(call: PluginCall): CompanionDeck? = CompanionDeck.of(
    call.getString("deckId").orEmpty(),
    call.getString("armEpoch").orEmpty(),
    call.getArray("endpoints")
)

@CapacitorPlugin(name = "ParastatesShell")
class ParastatesShellPlugin : Plugin() {

    override fun load() {
        ApprovalService.onForegroundRefused = { bridge.triggerWindowJSEvent("parastatesServiceRefused") }
    }

    override fun handleOnDestroy() {
        ApprovalService.onForegroundRefused = null
    }

    @PluginMethod
    fun startApprovalService(call: PluginCall) {
        val server = call.getString("server").orEmpty()
        val topic = call.getString("topic").orEmpty()
        val token = call.getString("token").orEmpty()
        if (server.isEmpty() || topic.isEmpty()) {
            call.reject("server and topic are required")
            return
        }
        (activity as? MainActivity)?.ensureNotificationPermission()
        requestBatteryExemption()
        ApprovalService.start(context, server, topic, token)
        call.resolve()
    }

    @PluginMethod
    fun stopApprovalService(call: PluginCall) {
        ApprovalService.stop(context)
        call.resolve()
    }

    /**
     * Enrol this phone at the Deck a QR describes. Resolves `{deckId, armEpoch}`
     * once the operator confirmed it there; what the Deck granted stays native.
     */
    @PluginMethod
    fun pairDeck(call: PluginCall) {
        val deck = deckOfCall(call)
        val token = call.getString("token").orEmpty()
        if (deck == null || !TOKEN_PATTERN.matches(token)) {
            refuse(call, EnrollmentFailure.BAD_REQUEST.code)
            return
        }
        startActivityForResult(call, CompanionPairingActivity.intent(context, deck, token), "onPairingResult")
    }

    @ActivityCallback
    private fun onPairingResult(call: PluginCall?, result: ActivityResult) {
        if (call == null) {
            Log.w("parastates", "a pairing result has no call left to answer")
            return
        }
        val code = pairingRejection(result.resultCode, result.data?.getStringExtra(CompanionPairingActivity.EXTRA_CODE))
        if (code != null) {
            refuse(call, code)
            return
        }
        val answer = JSObject()
        val evicted = result.data?.getStringExtra(CompanionPairingActivity.EXTRA_EVICTED)
        pairingAnswer(call.getString("deckId").orEmpty(), call.getString("armEpoch").orEmpty(), evicted)
            .forEach { (key, value) -> answer.put(key, value) }
        call.resolve(answer)
    }

    /** Show an admitted Deck. Where it is and how to trust it come from the native store alone. */
    @PluginMethod
    fun openHost(call: PluginCall) {
        val deckId = call.getString("deckId").orEmpty()
        val armEpoch = call.getString("armEpoch").orEmpty()
        val approvalId = call.getString("approvalId").orEmpty()
        if (CompanionAdmissionStore.of(context).get(deckId, armEpoch) == null) {
            refuse(call, "not-admitted")
            return
        }
        try {
            CompanionIdentity.fingerprint()
        } catch (e: GeneralSecurityException) {
            Log.w("parastates", "companion device key unreadable", e)
            refuse(call, EnrollmentFailure.IDENTITY.code)
            return
        }
        activity.runOnUiThread {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                refuse(call, "unsupported-webview")
            } else {
                markUsed(deckId)
                CompanionWebView.open(activity, deckId, armEpoch, approvalId)
                call.resolve()
            }
        }
    }

    /** What an admitted Deck says of itself. Where to ask and how to trust it come from the native store alone. */
    @PluginMethod
    fun deckSummary(call: PluginCall) {
        val deckId = call.getString("deckId").orEmpty()
        val armEpoch = call.getString("armEpoch").orEmpty()
        val admission = CompanionAdmissionStore.of(context).get(deckId, armEpoch)
        val resolve = { outcome: SummaryOutcome ->
            val answer = JSObject()
            summaryAnswerOf(outcome).forEach { (key, value) -> answer.put(key, value) }
            call.resolve(answer)
        }
        if (admission == null) resolve(SummaryOutcome.NotPaired)
        else SUMMARY_GATE.ask("$deckId:$armEpoch", { summaryOf(admission.deck) }, resolve)
    }

    @PluginMethod
    fun forgetDeck(call: PluginCall) {
        try {
            CompanionAdmissionStore.of(context).forget(call.getString("deckId").orEmpty())
        } catch (e: IOException) {
            Log.w("parastates", "a companion admission could not be forgotten", e)
            refuse(call, EnrollmentFailure.UNEXPECTED.code)
            return
        }
        call.resolve()
    }

    /** Delete a device key the Decks cannot use: every Deck then has to be paired again. */
    @PluginMethod
    fun resetDeviceKey(call: PluginCall) {
        val code = resetFailure({ CompanionAdmissionStore.of(context).clear() }, CompanionIdentity::reset)
        if (code != null) {
            refuse(call, code)
            return
        }
        activity.runOnUiThread { WebView.clearClientCertPreferences { call.resolve() } }
    }

    private fun refuse(call: PluginCall, code: String) = call.reject("companion: $code", code)

    /** A Deck that was opened must not be the next one evicted; failing to note it does not stop the opening. */
    private fun markUsed(deckId: String) {
        try {
            CompanionAdmissionStore.of(context).markUsed(deckId)
        } catch (e: IOException) {
            Log.w("parastates", "the use of a companion admission was not recorded", e)
        }
    }

    @PluginMethod
    fun deviceName(call: PluginCall) {
        // MODEL rather than a user-set device name: it needs no permission and
        // it is only ever a label in the Deck's paired-devices list.
        call.resolve(JSObject().put("name", "${Build.MANUFACTURER} ${Build.MODEL}".trim()))
    }

    @PluginMethod
    fun takeApprovalId(call: PluginCall) {
        // The activity's lock state and pending id belong to the UI thread.
        activity.runOnUiThread {
            val approvalId = (activity as? MainActivity)?.takeApprovalId().orEmpty()
            call.resolve(JSObject().put("approvalId", approvalId))
        }
    }

    /**
     * Ask to be exempted from battery optimisation.
     *
     * AOSP Doze is survivable with a foreground service; several OEM skins are
     * not, and kill beyond the documented rules (dontkillmyapp.com). This is a
     * request, not a guarantee — the operator can refuse, and the channel then
     * behaves like any other app on that phone.
     */
    private fun requestBatteryExemption() {
        val power = context.getSystemService(PowerManager::class.java)
        if (power.isIgnoringBatteryOptimizations(context.packageName)) return
        try {
            activity.startActivity(
                Intent(
                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:${context.packageName}")
                )
            )
        } catch (e: Exception) {
            // Some builds hide the intent; the service still runs, it is just
            // more killable. Traced rather than swallowed.
            android.util.Log.w("parastates", "battery exemption prompt unavailable", e)
        }
    }
}
