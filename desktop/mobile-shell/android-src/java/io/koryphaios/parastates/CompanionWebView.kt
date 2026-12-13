package io.koryphaios.parastates

// The WebView that shows an admitted Deck (PLAN N5, companion mode). A separate
// activity from the shell's own UI: the shell picks a Deck, this displays it,
// and backing out returns to the picker.
//
// Everything that decides anything comes from the native admission store, never
// from the intent: the origin, the pin and the credential.
//  - The Deck's self-signed certificate is accepted only when it matches the pin;
//    `onReceivedSslError` is the only hook a WebView gives for it.
//  - That hook is not called for a certificate the system trust store accepts, so
//    the credential is seeded only after the pin was compared there, and a page
//    arriving without that comparison closes the viewer.
//  - The device key is presented only to the Deck's own host and port.
//  - The seed is a document-start script whose only rule is the Deck's exact
//    origin, so no other page receives it.

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.ClientCertRequest
import android.webkit.SslErrorHandler
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.net.URI
import java.net.URISyntaxException
import java.security.GeneralSecurityException
import java.security.MessageDigest

/** Mirrors the desktop's COMPANION_CRED_STORAGE_KEY. */
private const val CRED_KEY = "companion-cred"

private fun portOf(uri: URI): Int = if (uri.port == -1) 443 else uri.port

private fun bare(host: String): String = host.removeSurrounding("[", "]").lowercase()

/** Host and port of an https URL, or null for anything else. */
private fun addressOf(url: String): Pair<String, Int>? = try {
    val uri = URI(url)
    val host = uri.host
    if (uri.scheme != "https" || host == null) null else bare(host) to portOf(uri)
} catch (_: URISyntaxException) {
    null
}

internal fun isDeckUrl(url: String, deck: CompanionDeck): Boolean {
    val address = addressOf(url) ?: return false
    return address == addressOf(deck.origin)
}

internal fun presentsDeviceKey(host: String?, port: Int, deck: CompanionDeck): Boolean =
    host != null && addressOf(deck.origin) == bare(host) to port

internal fun acceptsServerCert(url: String?, servedFingerprint: String, deck: CompanionDeck): Boolean =
    url != null && isDeckUrl(url, deck) &&
        MessageDigest.isEqual(servedFingerprint.toByteArray(), deck.serverCertFingerprint.toByteArray())

/** What the pinned page runs before its own script, and the only origin that runs it. */
internal class Seed(val script: String, val originRules: Set<String>)

internal fun seedOf(admission: Admission): Seed {
    val uri = URI(admission.deck.origin)
    return Seed(
        "sessionStorage.setItem(\"$CRED_KEY\",${JSONObject.quote(admission.credential)})",
        // The port is always written: a rule without one only matches 443.
        setOf("https://${uri.host}:${portOf(uri)}")
    )
}

/** [approvalId] comes from an Intent any app can send; one outside the id pattern is dropped. */
internal fun deckUrl(deck: CompanionDeck, approvalId: String): String =
    if (ID_PATTERN.matches(approvalId)) "${deck.origin}/#a=$approvalId" else "${deck.origin}/"

internal interface ServerTrust {
    fun proceed()
    fun cancel()
}

internal interface ClientKeyChoice {
    fun present()
    fun ignore()
}

/** The viewer's trust decisions, apart from the WebView so that they run in a unit test. */
internal class ViewerGate(
    private val deck: CompanionDeck,
    private val onPinned: () -> Unit,
    private val refuse: () -> Unit
) {
    var pinVerified = false
        private set

    fun onServerCertificate(url: String?, servedFingerprint: String, trust: ServerTrust) {
        if (!acceptsServerCert(url, servedFingerprint, deck)) {
            trust.cancel()
            refuse()
            return
        }
        trust.proceed()
        if (pinVerified) return
        pinVerified = true
        onPinned()
    }

    fun onClientCertificateRequest(host: String?, port: Int, choice: ClientKeyChoice) {
        if (presentsDeviceKey(host, port, deck)) choice.present() else choice.ignore()
    }

    /** A main document arrived: unpinned, it came over a certificate the platform trusted on its own. */
    fun onDocumentArrived() {
        if (!pinVerified) refuse()
    }
}

class CompanionWebView : Activity() {

    companion object {
        fun open(ctx: Context, deckId: String, armEpoch: String, approvalId: String) {
            ctx.startActivity(
                Intent(ctx, CompanionWebView::class.java)
                    .putExtra("deckId", deckId)
                    .putExtra("armEpoch", armEpoch)
                    .putExtra("approvalId", approvalId)
            )
        }
    }

    private var web: WebView? = null
    private var documentStarted = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // A terminal is on the other side of this: no recents thumbnail. Below
        // API 33 only FLAG_SECURE hides it, at the price of blocking screenshots.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            setRecentsScreenshotEnabled(false)
        } else {
            window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }

        val admission = CompanionAdmissionStore.of(this).get(
            intent.getStringExtra("deckId").orEmpty(),
            intent.getStringExtra("armEpoch").orEmpty()
        )
        if (admission == null || !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            Log.w("parastates", "no admitted Deck can be shown")
            finish()
            return
        }

        val view = WebView(this)
        web = view
        // Inert until the pin is seen: a certificate the platform trusts on its
        // own delivers its page before anything here can refuse it.
        view.settings.javaScriptEnabled = false
        view.settings.domStorageEnabled = false
        view.settings.cacheMode = WebSettings.LOAD_NO_CACHE
        val url = deckUrl(admission.deck, intent.getStringExtra("approvalId").orEmpty())
        val gate = ViewerGate(admission.deck, { seedAndRestart(view, seedOf(admission), url) }, ::refuse)
        view.webViewClient = clientFor(admission.deck, gate)
        setContentView(view)

        // The WebView remembers certificate decisions per host and port for the
        // life of the app, which would outlive a new pin or a new device key.
        view.clearSslPreferences()
        WebView.clearClientCertPreferences { web?.loadUrl(url) }
    }

    override fun onDestroy() {
        // Destroying the view is what closes the page's sockets.
        web?.let {
            (it.parent as? ViewGroup)?.removeView(it)
            it.destroy()
        }
        web = null
        super.onDestroy()
    }

    /**
     * The load in flight is restarted once, from the start: whether a script
     * registered during it still runs in its document is not guaranteed.
     */
    private fun seedAndRestart(view: WebView, seed: Seed, url: String) {
        WebViewCompat.addDocumentStartJavaScript(view, seed.script, seed.originRules)
        view.stopLoading()
        view.settings.javaScriptEnabled = true
        view.settings.domStorageEnabled = true
        view.settings.cacheMode = WebSettings.LOAD_DEFAULT
        view.post { web?.loadUrl(url) }
    }

    private fun refuse() {
        Log.w("parastates", "companion Deck not verified against its pin, viewer closed")
        web?.let {
            it.stopLoading()
            if (documentStarted) {
                // Both are per application: WebView has no narrower way to drop web storage.
                it.clearCache(true)
                WebStorage.getInstance().deleteAllData()
            }
        }
        finish()
    }

    private fun clientFor(deck: CompanionDeck, gate: ViewerGate) = object : WebViewClient() {

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            // A control channel for one Deck, not a browser: anything else
            // leaves for the system browser.
            if (isDeckUrl(request.url.toString(), deck)) return false
            try {
                startActivity(Intent(Intent.ACTION_VIEW, request.url))
            } catch (e: Exception) {
                Log.w("parastates", "no handler for an off-host link", e)
            }
            return true
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
            documentStarted = true
            Log.i("parastates", "viewer page started, pinned=${gate.pinVerified}")
        }

        override fun onPageCommitVisible(view: WebView, url: String?) {
            Log.i("parastates", "viewer page committed, pinned=${gate.pinVerified}")
            gate.onDocumentArrived()
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            Log.i("parastates", "viewer certificate error ${error.primaryError}, pinned before=${gate.pinVerified}")
            val served = error.certificate?.x509Certificate?.let { sha256Hex(it.encoded) }.orEmpty()
            gate.onServerCertificate(error.url, served, object : ServerTrust {
                override fun proceed() = handler.proceed()
                override fun cancel() = handler.cancel()
            })
        }

        override fun onReceivedClientCertRequest(view: WebView, request: ClientCertRequest) {
            gate.onClientCertificateRequest(request.host, request.port, object : ClientKeyChoice {
                override fun present() {
                    try {
                        request.proceed(CompanionIdentity.privateKey(), CompanionIdentity.certificateChain())
                    } catch (e: GeneralSecurityException) {
                        Log.w("parastates", "companion device key unusable", e)
                        request.ignore()
                        finish()
                    }
                }

                // ignore() rather than cancel(): a cancel is remembered for this host and port.
                override fun ignore() = request.ignore()
            })
        }
    }
}
