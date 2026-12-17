package io.koryphaios.parastates

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.ClientCertRequest
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.net.URI
import java.net.URISyntaxException
import java.security.GeneralSecurityException
import java.security.MessageDigest

/** Mirrors the desktop's COMPANION_CRED_STORAGE_KEY. */
private const val CRED_KEY = "companion-cred"

/** How long an endpoint has to show its pinned certificate. */
internal const val ATTEMPT_DEADLINE_MS = 3_000L

private const val BACK_TO_LIST = "Back to list"
private const val MATCH_PARENT = ViewGroup.LayoutParams.MATCH_PARENT
private const val WRAP_CONTENT = ViewGroup.LayoutParams.WRAP_CONTENT

/** The Deck's dark background: from Android 15 the bands behind the system bars take it, with light bar icons. */
internal const val VIEWER_BACKGROUND = 0xFF181818.toInt()

/** Everything the viewer lays itself out clear of: the bars, the cutout and the keyboard. */
internal fun viewerInsetTypes(): Int =
    WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()

/** Main-document errors saying the endpoint was not reached. A TLS or unclassified error is not one of them. */
private val UNREACHED = setOf(
    WebViewClient.ERROR_HOST_LOOKUP,
    WebViewClient.ERROR_CONNECT,
    WebViewClient.ERROR_TIMEOUT
)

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

internal fun isDeckUrl(url: String, endpoint: CompanionEndpoint): Boolean {
    val address = addressOf(url) ?: return false
    return address == addressOf(endpoint.origin)
}

internal fun presentsDeviceKey(host: String?, port: Int, endpoint: CompanionEndpoint): Boolean =
    host != null && addressOf(endpoint.origin) == bare(host) to port

internal fun acceptsServerCert(url: String?, servedFingerprint: String, endpoint: CompanionEndpoint): Boolean =
    url != null && isDeckUrl(url, endpoint) &&
        MessageDigest.isEqual(servedFingerprint.toByteArray(), endpoint.serverCertFingerprint.toByteArray())

/** What the pinned page runs before its own script, and the only origin that runs it. */
internal class Seed(val script: String, val originRules: Set<String>)

internal fun seedOf(admission: Admission, endpoint: CompanionEndpoint): Seed {
    val uri = URI(endpoint.origin)
    return Seed(
        "sessionStorage.setItem(\"$CRED_KEY\",${JSONObject.quote(admission.credential)})",
        // The port is always written: a rule without one only matches 443.
        setOf("https://${uri.host}:${portOf(uri)}")
    )
}

/** [approvalId] comes from an Intent any app can send; one outside the id pattern is dropped. */
internal fun deckUrl(endpoint: CompanionEndpoint, approvalId: String): String =
    if (ID_PATTERN.matches(approvalId)) "${endpoint.origin}/#a=$approvalId" else "${endpoint.origin}/"

internal interface ServerTrust {
    fun proceed()
    fun cancel()
}

internal interface ClientKeyChoice {
    fun present()
    fun ignore()
}

/** The viewer's trust decisions for one endpoint, apart from the WebView so that they run in a unit test. */
internal class ViewerGate(
    private val endpoint: CompanionEndpoint,
    private val onPinned: () -> Unit,
    private val refuse: () -> Unit
) {
    var pinVerified = false
        private set

    /** A main document arrived with no pin verified: an error page, or a certificate the platform trusted on its own. */
    var unpinnedDocument = false
        private set

    fun onServerCertificate(url: String?, servedFingerprint: String, trust: ServerTrust) {
        // A pin shown after an unpinned document would seed a page it did not serve.
        if (unpinnedDocument || !acceptsServerCert(url, servedFingerprint, endpoint)) {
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
        if (presentsDeviceKey(host, port, endpoint)) choice.present() else choice.ignore()
    }

    /**
     * Refuses nothing by itself: an unreachable endpoint commits an error page
     * too, before or after its error is reported.
     */
    fun onDocumentArrived() {
        if (!pinVerified) unpinnedDocument = true
    }
}

internal enum class ViewerFailure(val message: String, val hint: String = "", val staysOpen: Boolean = false) {
    UNREACHABLE(
        "This Deck could not be reached.",
        "Check that it is running and on your network, then scan its code again.",
        staysOpen = true
    ),
    UNVERIFIED("This connection could not be verified as your Deck."),
    REFUSED("The Deck refused this request."),
    IDENTITY("This phone's key cannot be used. Reset it, then pair each Deck again.")
}

internal enum class ViewerPhase { CONNECTING, SHOWING, FAILED }

internal class ViewerScreen(
    private val render: (ViewerPhase, ViewerFailure?) -> Unit,
    private val close: (ViewerFailure) -> Unit
) {
    var phase = ViewerPhase.CONNECTING
        private set

    init {
        render(phase, null)
    }

    fun onShown() {
        if (phase != ViewerPhase.CONNECTING) return
        phase = ViewerPhase.SHOWING
        render(phase, null)
    }

    fun onFailure(failure: ViewerFailure) {
        if (!failure.staysOpen || phase != ViewerPhase.CONNECTING) {
            close(failure)
            return
        }
        phase = ViewerPhase.FAILED
        render(phase, failure)
    }
}

/** One attempt's view, as [EndpointAttempts] drives it. */
internal interface AttemptView {
    /** Loads [url] with no certificate decision remembered from before. */
    fun load(url: String)

    /** Registers the seed, turns the page on and loads [url] again. */
    fun seed(seed: Seed, url: String)

    /** Destroys the view. [wipe] drops web storage as well: the server it showed was not verified. */
    fun discard(wipe: Boolean)
}

/**
 * Tries the endpoints of an admission in order, from construction, with a new
 * view and gate for each. The next one is tried only when the current one was not
 * reached; once a pin was verified, no endpoint is changed and nothing is loaded
 * again here. A discarded attempt ignores whatever its view or timer still reports.
 */
internal class EndpointAttempts(
    private val admission: Admission,
    private val approvalId: String,
    private val newView: (Attempt) -> AttemptView,
    /** Runs a task later and returns what cancels it. */
    private val after: (Long, () -> Unit) -> () -> Unit,
    private val fail: (ViewerFailure) -> Unit,
    /** A document arrived from an endpoint whose pin was verified. */
    private val shown: () -> Unit
) {
    private var current: Attempt? = null

    init {
        attempt(0)
    }

    fun close() {
        current?.end(wipe = false)
    }

    private fun attempt(index: Int) {
        val next = Attempt(index)
        current = next
        next.begin()
    }

    inner class Attempt(private val index: Int) {
        val endpoint = admission.deck.endpoints[index]
        private val url = deckUrl(endpoint, approvalId)
        private val gate = ViewerGate(endpoint, ::pinned, { stop(ViewerFailure.UNVERIFIED) })
        private lateinit var view: AttemptView
        private var cancelDeadline: () -> Unit = {}
        private val live: Boolean get() = current === this

        val pinVerified: Boolean get() = gate.pinVerified

        fun begin() {
            view = newView(this)
            cancelDeadline = after(ATTEMPT_DEADLINE_MS, ::expired)
            view.load(url)
        }

        fun end(wipe: Boolean) {
            current = null
            cancelDeadline()
            view.discard(wipe)
        }

        fun onServerCertificate(url: String?, servedFingerprint: String, trust: ServerTrust) {
            if (live) gate.onServerCertificate(url, servedFingerprint, trust) else trust.cancel()
        }

        fun onClientCertificateRequest(host: String?, port: Int, choice: ClientKeyChoice) {
            if (live) gate.onClientCertificateRequest(host, port, choice) else choice.ignore()
        }

        fun onDocumentArrived() {
            if (!live) return
            gate.onDocumentArrived()
            if (pinVerified) shown()
        }

        fun onLoadError(mainDocument: Boolean, errorCode: Int) {
            if (!live || !mainDocument) return
            when {
                !pinVerified && errorCode in UNREACHED -> unreached()
                !pinVerified || errorCode == WebViewClient.ERROR_FAILED_SSL_HANDSHAKE -> stop(ViewerFailure.UNVERIFIED)
            }
        }

        /** True when the view must not load [url]; [openOutside] runs for a link leaving the Deck. */
        fun onNavigation(url: String, openOutside: () -> Unit): Boolean {
            if (!live) return true
            if (isDeckUrl(url, endpoint)) return false
            openOutside()
            return true
        }

        fun onHttpError(mainDocument: Boolean) {
            if (live && mainDocument) stop(ViewerFailure.REFUSED)
        }

        fun onKeyUnusable() {
            if (live) stop(ViewerFailure.IDENTITY)
        }

        private fun pinned() {
            cancelDeadline()
            view.seed(seedOf(admission, endpoint), url)
        }

        /** No transport error came: a document that did arrive is a page no pin vouches for. */
        private fun expired() {
            if (!live || pinVerified) return
            if (gate.unpinnedDocument) stop(ViewerFailure.UNVERIFIED) else unreached()
        }

        private fun unreached() {
            if (!live || pinVerified) return
            end(wipe = false)
            if (index + 1 < admission.deck.endpoints.size) attempt(index + 1) else fail(ViewerFailure.UNREACHABLE)
        }

        private fun stop(failure: ViewerFailure) {
            end(wipe = failure == ViewerFailure.UNVERIFIED)
            fail(failure)
        }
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

    private val handler = Handler(Looper.getMainLooper())
    private var attempts: EndpointAttempts? = null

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

        setContentView(buildContent())
        WindowCompat.getInsetsController(window, content).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        val screen = ViewerScreen(::render, ::failed)
        attempts = EndpointAttempts(
            admission,
            intent.getStringExtra("approvalId").orEmpty(),
            { WebAttempt(it) },
            ::after,
            screen::onFailure,
            screen::onShown
        )
    }

    private lateinit var content: FrameLayout
    private lateinit var progress: ProgressBar
    private lateinit var errorPanel: LinearLayout
    private lateinit var errorMessage: TextView
    private lateinit var errorHint: TextView

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun buildContent(): FrameLayout {
        content = FrameLayout(this)
        progress = ProgressBar(this).apply { isIndeterminate = true }
        content.addView(progress, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.CENTER))
        errorMessage = TextView(this).apply {
            textSize = 20f
            setTextColor(Color.BLACK)
        }
        errorHint = TextView(this).apply {
            textSize = 16f
            setTextColor(Color.DKGRAY)
            setPadding(0, dp(12), 0, dp(24))
        }
        errorPanel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.WHITE)
            setPadding(dp(24), dp(24), dp(24), dp(24))
            addView(errorMessage)
            addView(errorHint)
            addView(Button(this@CompanionWebView).apply {
                text = BACK_TO_LIST
                setOnClickListener { finish() }
            })
            visibility = View.GONE
        }
        content.addView(errorPanel, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        content.setBackgroundColor(VIEWER_BACKGROUND)
        // Edge-to-edge is forced from targetSdk 35. Zeroed, not consumed: a consumed dispatch stops reaching
        // the WebView, which keeps the last insets it saw.
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, windowInsets ->
            val types = viewerInsetTypes()
            val clear = windowInsets.getInsets(types)
            view.setPadding(clear.left, clear.top, clear.right, clear.bottom)
            WindowInsetsCompat.Builder(windowInsets).setInsets(types, Insets.NONE).build()
        }
        return content
    }

    private fun render(phase: ViewerPhase, failure: ViewerFailure?) {
        progress.visibility = if (phase == ViewerPhase.CONNECTING) View.VISIBLE else View.GONE
        errorPanel.visibility = if (phase == ViewerPhase.FAILED) View.VISIBLE else View.GONE
        if (failure != null) {
            Log.w("parastates", "companion viewer failed: ${failure.name.lowercase()}")
            errorMessage.text = failure.message
            errorHint.text = failure.hint
        }
    }

    override fun onDestroy() {
        attempts?.close()
        super.onDestroy()
    }

    private fun after(delayMs: Long, task: () -> Unit): () -> Unit {
        val run = Runnable { task() }
        handler.postDelayed(run, delayMs)
        return { handler.removeCallbacks(run) }
    }

    private fun failed(failure: ViewerFailure) {
        Log.w(
            "parastates",
            if (failure == ViewerFailure.UNVERIFIED) "companion Deck not verified against its pin, viewer closed"
            else "companion viewer closed: ${failure.name.lowercase()}"
        )
        Toast.makeText(applicationContext, failure.message, Toast.LENGTH_LONG).show()
        finish()
    }

    private inner class WebAttempt(private val attempt: EndpointAttempts.Attempt) : AttemptView {
        private val view = WebView(this@CompanionWebView)
        private var documentStarted = false
        private var discarded = false

        init {
            // Inert until the pin is seen: a certificate the platform trusts on
            // its own delivers its page before anything here can refuse it.
            view.settings.javaScriptEnabled = false
            view.settings.domStorageEnabled = false
            view.settings.cacheMode = WebSettings.LOAD_NO_CACHE
            view.settings.builtInZoomControls = true
            view.settings.displayZoomControls = false
            view.webViewClient = client()
            content.addView(view, 0, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        }

        override fun load(url: String) {
            // The WebView remembers certificate decisions per host and port for
            // the life of the app, which would outlive a new pin or device key.
            view.clearSslPreferences()
            WebView.clearClientCertPreferences { if (!discarded) view.loadUrl(url) }
        }

        /**
         * The load in flight is restarted once, from the start: whether a script
         * registered during it still runs in its document is not guaranteed.
         */
        override fun seed(seed: Seed, url: String) {
            WebViewCompat.addDocumentStartJavaScript(view, seed.script, seed.originRules)
            view.stopLoading()
            view.settings.javaScriptEnabled = true
            view.settings.domStorageEnabled = true
            view.settings.cacheMode = WebSettings.LOAD_DEFAULT
            view.post { if (!discarded) view.loadUrl(url) }
        }

        override fun discard(wipe: Boolean) {
            discarded = true
            view.stopLoading()
            if (documentStarted) {
                // Both are per application: WebView has no narrower way to drop web storage.
                view.clearCache(true)
                if (wipe) WebStorage.getInstance().deleteAllData()
            }
            (view.parent as? ViewGroup)?.removeView(view)
            // Destroying the view is what closes the page's sockets. Posted: this
            // can run inside one of the view's own callbacks.
            handler.post { view.destroy() }
        }

        private fun client() = object : WebViewClient() {

            // A control channel for one Deck, not a browser: anything else leaves
            // for the system browser.
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                attempt.onNavigation(request.url.toString()) {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, request.url))
                    } catch (e: Exception) {
                        Log.w("parastates", "no handler for an off-host link", e)
                    }
                }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                documentStarted = true
                Log.i("parastates", "viewer page started, pinned=${attempt.pinVerified}")
            }

            override fun onPageCommitVisible(view: WebView, url: String?) {
                Log.i("parastates", "viewer page committed, pinned=${attempt.pinVerified}")
                attempt.onDocumentArrived()
            }

            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                Log.i("parastates", "viewer certificate error ${error.primaryError}, pinned before=${attempt.pinVerified}")
                val served = error.certificate?.x509Certificate?.let { sha256Hex(it.encoded) }.orEmpty()
                attempt.onServerCertificate(error.url, served, object : ServerTrust {
                    override fun proceed() = handler.proceed()
                    override fun cancel() = handler.cancel()
                })
            }

            override fun onReceivedClientCertRequest(view: WebView, request: ClientCertRequest) {
                attempt.onClientCertificateRequest(request.host, request.port, object : ClientKeyChoice {
                    override fun present() {
                        try {
                            request.proceed(CompanionIdentity.privateKey(), CompanionIdentity.certificateChain())
                        } catch (e: GeneralSecurityException) {
                            Log.w("parastates", "companion device key unusable", e)
                            request.ignore()
                            attempt.onKeyUnusable()
                        }
                    }

                    // ignore() rather than cancel(): a cancel is remembered for this host and port.
                    override fun ignore() = request.ignore()
                })
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) {
                    Log.i("parastates", "viewer load error ${error.errorCode}, pinned=${attempt.pinVerified}")
                }
                attempt.onLoadError(request.isForMainFrame, error.errorCode)
            }

            override fun onReceivedHttpError(
                view: WebView,
                request: WebResourceRequest,
                errorResponse: WebResourceResponse
            ) {
                attempt.onHttpError(request.isForMainFrame)
            }
        }
    }
}
