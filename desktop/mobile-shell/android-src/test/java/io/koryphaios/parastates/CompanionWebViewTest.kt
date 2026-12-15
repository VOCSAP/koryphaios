package io.koryphaios.parastates

import android.webkit.WebViewClient
import androidx.core.view.WindowInsetsCompat
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.w3c.dom.Element

private val PIN = "b".repeat(64)
private val OTHER_PIN = "d".repeat(64)
private val CREDENTIAL = "k".repeat(32)

private const val LAN_PAGE = "https://192.168.1.20:8443/#a=ap-1"
private const val VPN_PAGE = "https://100.64.0.7:9443/#a=ap-1"

private val LAN = CompanionEndpoint("https://192.168.1.20:8443", PIN)
private val VPN = CompanionEndpoint("https://100.64.0.7:9443", PIN)

/** Unit tests run from the generated app module; the tracked sources sit beside `android/`. */
private val ANDROID_SRC = File("../../android-src")

private fun source(name: String): String =
    File(ANDROID_SRC, "java/io/koryphaios/parastates/$name.kt").readText(Charsets.UTF_8)

private fun endpointAt(origin: String) = CompanionEndpoint(origin, PIN)

private fun admissionOf(vararg endpoints: CompanionEndpoint) =
    Admission(CompanionDeck.of("deck1", "epoch1", endpoints.toList())!!, CREDENTIAL)

class CompanionWebViewTest {

    private val endpoint = endpointAt("https://192.168.1.20:8443")

    @Test fun theDeviceKeyIsPresentedOnlyToTheEndpointsHostAndPort() {
        assertTrue(presentsDeviceKey("192.168.1.20", 8443, endpoint))
        assertFalse(presentsDeviceKey("192.168.1.20", 8444, endpoint))
        assertFalse(presentsDeviceKey("192.168.1.21", 8443, endpoint))
        assertFalse(presentsDeviceKey(null, 8443, endpoint))
        assertTrue(presentsDeviceKey("192.168.1.20", 443, endpointAt("https://192.168.1.20")))
        assertTrue(presentsDeviceKey("fe80::1", 8443, endpointAt("https://[FE80::1]:8443")))
    }

    @Test fun aServerCertificateIsAcceptedOnlyForTheEndpointUrlAndItsPin() {
        assertTrue(acceptsServerCert("https://192.168.1.20:8443/assets/a.js", PIN, endpoint))
        assertFalse(acceptsServerCert("https://192.168.1.20:8443/", "c".repeat(64), endpoint))
        assertFalse(acceptsServerCert("https://192.168.1.20:8443/", "", endpoint))
        assertFalse(acceptsServerCert("https://192.168.1.20:9443/", PIN, endpoint))
        assertFalse(acceptsServerCert("http://192.168.1.20:8443/", PIN, endpoint))
        assertFalse(acceptsServerCert(null, PIN, endpoint))
    }

    @Test fun theCredentialIsSeededUnderTheExactOriginOfTheEndpoint() {
        val seed = seedOf(admissionOf(endpoint), endpoint)
        assertEquals(setOf("https://192.168.1.20:8443"), seed.originRules)
        assertEquals("""sessionStorage.setItem("companion-cred","$CREDENTIAL")""", seed.script)
        val bare = endpointAt("https://192.168.1.20")
        assertEquals(setOf("https://192.168.1.20:443"), seedOf(admissionOf(bare), bare).originRules)
    }

    @Test fun anApprovalIdOutsideItsPatternIsDroppedFromTheDeckUrl() {
        assertEquals("https://192.168.1.20:8443/#a=ap-1", deckUrl(endpoint, "ap-1"))
        assertEquals("https://192.168.1.20:8443/", deckUrl(endpoint, ""))
        assertEquals("https://192.168.1.20:8443/", deckUrl(endpoint, "x&t=1"))
        assertEquals("https://192.168.1.20:8443/", deckUrl(endpoint, "a".repeat(65)))
    }

    private val calls = Calls()
    private val events = mutableListOf<String>()

    private class Calls : ServerTrust, ClientKeyChoice {
        val made = mutableListOf<String>()
        override fun proceed() { made += "proceed" }
        override fun cancel() { made += "cancel" }
        override fun present() { made += "present" }
        override fun ignore() { made += "ignore" }
    }

    private fun gate() = ViewerGate(endpoint, { events += "seed" }, { events += "refuse" })

    @Test fun theSeedFollowsTheFirstVerifiedPinAndOnlyThatOne() {
        val gate = gate()
        assertFalse(gate.pinVerified)
        assertEquals(emptyList<String>(), events)
        gate.onServerCertificate("https://192.168.1.20:8443/", PIN, calls)
        gate.onServerCertificate("https://192.168.1.20:8443/a.js", PIN, calls)
        gate.onDocumentArrived()
        assertEquals(listOf("proceed", "proceed"), calls.made)
        assertEquals(listOf("seed"), events)
    }

    @Test fun aPinShownAfterAnUnpinnedDocumentSeedsNothing() {
        val gate = gate()
        gate.onDocumentArrived()
        assertTrue(gate.unpinnedDocument)
        assertEquals(emptyList<String>(), events)
        gate.onServerCertificate("https://192.168.1.20:8443/a.css", PIN, calls)
        assertEquals(listOf("cancel"), calls.made)
        assertEquals(listOf("refuse"), events)
        assertFalse(gate.pinVerified)
    }

    @Test fun aCertificateOutsideThePinIsCancelledAndNothingIsSeeded() {
        val gate = gate()
        gate.onServerCertificate("https://192.168.1.20:8443/", "c".repeat(64), calls)
        assertEquals(listOf("cancel"), calls.made)
        assertEquals(listOf("refuse"), events)
        assertFalse(gate.pinVerified)
    }

    @Test fun theGatePresentsTheDeviceKeyOnlyToTheEndpoint() {
        gate().onClientCertificateRequest("192.168.1.20", 8443, calls)
        gate().onClientCertificateRequest("192.168.1.20", 8444, calls)
        assertEquals(listOf("present", "ignore"), calls.made)
    }

    private class FakeView(val attempt: EndpointAttempts.Attempt) : AttemptView {
        val loaded = mutableListOf<String>()
        val seeds = mutableListOf<Seed>()
        val discards = mutableListOf<Boolean>()
        override fun load(url: String) { loaded += url }
        override fun seed(seed: Seed, url: String) { seeds += seed }
        override fun discard(wipe: Boolean) { discards += wipe }
    }

    /** A viewer over fake views and timers; a timer's task can be run even once cancelled, as a queued one does. */
    private class Viewer(vararg endpoints: CompanionEndpoint) {
        val views = mutableListOf<FakeView>()
        val failures = mutableListOf<ViewerFailure>()
        val closed = mutableListOf<ViewerFailure>()
        val phases = mutableListOf<Pair<ViewerPhase, ViewerFailure?>>()
        val delays = mutableListOf<Long>()
        val cancelled = mutableSetOf<Int>()
        private val tasks = mutableListOf<() -> Unit>()
        private val screen = ViewerScreen({ phase, failure -> phases += phase to failure }, { closed += it })

        val attempts = EndpointAttempts(
            admissionOf(*endpoints),
            "ap-1",
            { attempt -> FakeView(attempt).also { views += it } },
            { delay, task ->
                val index = tasks.size
                delays += delay
                tasks += task
                val cancel: () -> Unit = { cancelled += index }
                cancel
            },
            { failures += it; screen.onFailure(it) },
            screen::onShown
        )

        fun elapse(timer: Int) = tasks[timer]()
    }

    private fun twoEndpoints() = Viewer(LAN, VPN)

    private fun Viewer.pin(view: Int, url: String, pin: String) = views[view].attempt.onServerCertificate(url, pin, Calls())

    @Test fun anEndpointNotReachedInTimeGivesWayToTheNextOneInItsOwnView() {
        val viewer = twoEndpoints()
        assertEquals(listOf(LAN_PAGE), viewer.views.single().loaded)
        assertEquals(listOf(3_000L), viewer.delays)
        viewer.elapse(0)
        assertEquals(listOf(false), viewer.views[0].discards)
        assertEquals(listOf(VPN_PAGE), viewer.views[1].loaded)
        assertEquals(emptyList<ViewerFailure>(), viewer.failures)
    }

    @Test fun whenNoEndpointIsReachedTheViewerSaysSo() {
        val viewer = twoEndpoints()
        viewer.views[0].attempt.onLoadError(true, WebViewClient.ERROR_CONNECT)
        viewer.views[1].attempt.onLoadError(true, WebViewClient.ERROR_TIMEOUT)
        assertEquals(2, viewer.views.size)
        assertEquals(listOf(ViewerFailure.UNREACHABLE), viewer.failures)
        assertEquals(listOf(false), viewer.views[1].discards)
    }

    @Test fun theIndicatorStaysOnWhileEveryEndpointIsTried() {
        val viewer = twoEndpoints()
        assertEquals(listOf<Pair<ViewerPhase, ViewerFailure?>>(ViewerPhase.CONNECTING to null), viewer.phases)
        viewer.elapse(0)
        assertEquals(1, viewer.phases.size)
    }

    @Test fun whenNoEndpointIsReachedTheErrorStaysOnScreenInsteadOfClosingTheViewer() {
        val viewer = twoEndpoints()
        viewer.elapse(0)
        viewer.elapse(1)
        assertEquals(
            listOf<Pair<ViewerPhase, ViewerFailure?>>(
                ViewerPhase.CONNECTING to null,
                ViewerPhase.FAILED to ViewerFailure.UNREACHABLE
            ),
            viewer.phases
        )
        assertEquals(emptyList<ViewerFailure>(), viewer.closed)
    }

    @Test fun theUnreachableErrorSaysWhatToDoAndNoOtherFailureStaysOpen() {
        assertEquals("This Deck could not be reached.", ViewerFailure.UNREACHABLE.message)
        assertTrue(ViewerFailure.UNREACHABLE.hint.isNotBlank())
        assertEquals(listOf(ViewerFailure.UNREACHABLE), ViewerFailure.values().filter { it.staysOpen })
    }

    @Test fun everyOtherFailureStillClosesTheViewerAndLeavesTheIndicator() {
        for (failure in ViewerFailure.values().filter { !it.staysOpen }) {
            val closed = mutableListOf<ViewerFailure>()
            val screen = ViewerScreen({ _, _ -> }, { closed += it })
            screen.onFailure(failure)
            assertEquals(failure.name, listOf(failure), closed)
            assertEquals(failure.name, ViewerPhase.CONNECTING, screen.phase)
        }
    }

    @Test fun aDeckAlreadyShownIsNeverReplacedByTheError() {
        val closed = mutableListOf<ViewerFailure>()
        val screen = ViewerScreen({ _, _ -> }, { closed += it })
        screen.onShown()
        screen.onFailure(ViewerFailure.UNREACHABLE)
        assertEquals(listOf(ViewerFailure.UNREACHABLE), closed)
        assertEquals(ViewerPhase.SHOWING, screen.phase)
    }

    @Test fun theIndicatorLeavesOnTheFirstDocumentOfAVerifiedEndpointAndNotBefore() {
        val viewer = twoEndpoints()
        viewer.pin(0, LAN_PAGE, PIN)
        assertEquals(1, viewer.phases.size)
        viewer.views[0].attempt.onDocumentArrived()
        assertEquals(listOf(ViewerPhase.CONNECTING, ViewerPhase.SHOWING), viewer.phases.map { it.first })
    }

    @Test fun aDocumentWithNoVerifiedPinNeverLeavesTheIndicator() {
        val viewer = twoEndpoints()
        viewer.views[0].attempt.onDocumentArrived()
        assertEquals(1, viewer.phases.size)
    }

    @Test fun aClosedViewerShowsNothingMore() {
        val viewer = twoEndpoints()
        viewer.pin(0, LAN_PAGE, PIN)
        viewer.attempts.close()
        viewer.views[0].attempt.onDocumentArrived()
        assertEquals(1, viewer.phases.size)
    }

    // No Android runtime is available to instantiate this Activity in the JVM test.
    @Test fun theActivityRoutesFailuresAndShownDocumentsThroughTheScreenAndOffersTheWayBack() {
        val viewer = source("CompanionWebView")
        fun linesWith(needle: String) = viewer.lines().filter { needle in it }.map { it.trim() }
        assertEquals(listOf("setContentView(buildContent())"), linesWith("setContentView("))
        assertEquals(
            listOf("content.addView(view, 0, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))"),
            linesWith("content.addView(view")
        )
        assertEquals(
            listOf("progress.visibility = if (phase == ViewerPhase.CONNECTING) View.VISIBLE else View.GONE"),
            linesWith("progress.visibility")
        )
        assertEquals(
            listOf("errorPanel.visibility = if (phase == ViewerPhase.FAILED) View.VISIBLE else View.GONE"),
            linesWith("errorPanel.visibility")
        )
        assertEquals(
            listOf("Log.w(\"parastates\", \"companion viewer failed: \${failure.name.lowercase()}\")"),
            linesWith("companion viewer failed")
        )
        assertEquals(listOf("val screen = ViewerScreen(::render, ::failed)"), linesWith("= ViewerScreen("))
        assertEquals(listOf("screen::onFailure,", "screen::onShown"), linesWith("screen::"))
        assertEquals(listOf("setOnClickListener { finish() }"), linesWith("setOnClickListener"))
        assertEquals(listOf("private const val BACK_TO_LIST = \"Back to list\"", "text = BACK_TO_LIST"), linesWith("BACK_TO_LIST"))
    }

    @Test fun theViewerClearsTheBarsTheCutoutAndTheKeyboard() {
        val types = viewerInsetTypes()
        val cleared = mapOf(
            "status bar" to WindowInsetsCompat.Type.statusBars(),
            "navigation bar" to WindowInsetsCompat.Type.navigationBars(),
            "display cutout" to WindowInsetsCompat.Type.displayCutout(),
            "keyboard" to WindowInsetsCompat.Type.ime()
        )
        for ((name, bit) in cleared) assertEquals("the viewer clears the $name", bit, types and bit)
    }

    @Test fun theBandBehindTheBarsIsDarkEnoughForTheLightIconsItIsGiven() {
        val red = (VIEWER_BACKGROUND shr 16) and 0xFF
        val green = (VIEWER_BACKGROUND shr 8) and 0xFF
        val blue = VIEWER_BACKGROUND and 0xFF
        assertTrue("light bar icons need a dark band", (red * 299 + green * 587 + blue * 114) / 1000 < 64)
    }

    // The Activity cannot be instantiated in the JVM: the wiring of the insets is read as text, in buildContent.
    @Test fun theViewerPadsItsContentByTheInsetsItHandlesAndZeroesThemForTheWebView() {
        val viewer = source("CompanionWebView")
        val built = viewer.substringAfter("private fun buildContent(): FrameLayout {").substringBefore("\n    }")
        fun linesWith(needle: String) = built.lines().filter { needle in it }.map { it.trim() }
        assertEquals(
            listOf("ViewCompat.setOnApplyWindowInsetsListener(content) { view, windowInsets ->"),
            linesWith("setOnApplyWindowInsetsListener")
        )
        assertEquals(listOf("val types = viewerInsetTypes()"), linesWith("viewerInsetTypes()"))
        assertEquals(listOf("val clear = windowInsets.getInsets(types)"), linesWith("windowInsets.getInsets"))
        assertEquals(listOf("view.setPadding(clear.left, clear.top, clear.right, clear.bottom)"), linesWith("view.setPadding"))
        assertEquals(
            listOf("WindowInsetsCompat.Builder(windowInsets).setInsets(types, Insets.NONE).build()"),
            linesWith("WindowInsetsCompat.Builder")
        )
        assertFalse("a consumed dispatch stops reaching the WebView, which keeps the last insets it saw", "CONSUMED" in viewer)
        assertEquals(listOf("content.setBackgroundColor(VIEWER_BACKGROUND)"), linesWith("content.setBackgroundColor"))
        fun linesOfTheViewer(needle: String) = viewer.lines().filter { needle in it }.map { it.trim() }
        assertEquals(
            listOf("isAppearanceLightStatusBars = false", "isAppearanceLightNavigationBars = false"),
            linesOfTheViewer("isAppearanceLight")
        )
    }

    @Test fun onlyAMainDocumentThatWasNotReachedMovesOn() {
        val viewer = twoEndpoints()
        viewer.views[0].attempt.onLoadError(false, WebViewClient.ERROR_CONNECT)
        viewer.views[0].attempt.onHttpError(false)
        assertEquals(1, viewer.views.size)
        viewer.views[0].attempt.onLoadError(true, WebViewClient.ERROR_HOST_LOOKUP)
        assertEquals(2, viewer.views.size)
        assertEquals(emptyList<ViewerFailure>(), viewer.failures)
    }

    @Test fun aTlsOrUnclassifiedErrorStopsInsteadOfTryingTheNextEndpoint() {
        for (error in listOf(WebViewClient.ERROR_FAILED_SSL_HANDSHAKE, WebViewClient.ERROR_UNKNOWN, WebViewClient.ERROR_IO)) {
            val viewer = twoEndpoints()
            viewer.views[0].attempt.onLoadError(true, error)
            assertEquals("error $error", 1, viewer.views.size)
            assertEquals("error $error", listOf(ViewerFailure.UNVERIFIED), viewer.failures)
        }
    }

    @Test fun aPinOtherThanTheAttemptsOwnStopsAsUnverified() {
        val viewer = twoEndpoints()
        val trust = Calls()
        viewer.views[0].attempt.onServerCertificate(LAN_PAGE, OTHER_PIN, trust)
        assertEquals(listOf("cancel"), trust.made)
        assertEquals(listOf(ViewerFailure.UNVERIFIED), viewer.failures)
        assertEquals(1, viewer.views.size)
        assertEquals(listOf(true), viewer.views[0].discards)
    }

    @Test fun eachAttemptChecksItsOwnEndpointAndSeedsThatExactOrigin() {
        val viewer = twoEndpoints()
        viewer.elapse(0)
        val key = Calls()
        viewer.views[1].attempt.onClientCertificateRequest("192.168.1.20", 8443, key)
        viewer.views[1].attempt.onClientCertificateRequest("100.64.0.7", 9443, key)
        assertEquals(listOf("ignore", "present"), key.made)
        viewer.pin(1, VPN_PAGE, PIN)
        assertEquals(setOf("https://100.64.0.7:9443"), viewer.views[1].seeds.single().originRules)
        assertEquals(emptyList<Seed>(), viewer.views[0].seeds)
        assertTrue(1 in viewer.cancelled)
    }

    @Test fun theSecondAttemptDoesNotAcceptTheFirstEndpointsOrigin() {
        val viewer = twoEndpoints()
        viewer.elapse(0)
        viewer.pin(1, LAN_PAGE, PIN)
        assertEquals(listOf(ViewerFailure.UNVERIFIED), viewer.failures)
        assertEquals(emptyList<Seed>(), viewer.views[1].seeds)
    }

    @Test fun aDocumentCommittedBeforeTheTransportErrorStillGivesWayToTheNextEndpoint() {
        val viewer = twoEndpoints()
        viewer.views[0].attempt.onDocumentArrived()
        viewer.views[0].attempt.onLoadError(true, WebViewClient.ERROR_CONNECT)
        assertEquals(2, viewer.views.size)
        viewer.views[1].attempt.onDocumentArrived()
        viewer.views[1].attempt.onLoadError(true, WebViewClient.ERROR_TIMEOUT)
        assertEquals(listOf(ViewerFailure.UNREACHABLE), viewer.failures)
    }

    @Test fun aDocumentCommittedAfterTheTransportErrorChangesNothing() {
        val viewer = twoEndpoints()
        viewer.views[0].attempt.onLoadError(true, WebViewClient.ERROR_CONNECT)
        viewer.views[0].attempt.onDocumentArrived()
        assertEquals(2, viewer.views.size)
        assertEquals(emptyList<ViewerFailure>(), viewer.failures)
    }

    @Test fun aNavigationFromADiscardedAttemptStartsNothing() {
        val viewer = twoEndpoints()
        viewer.elapse(0)
        val outside = mutableListOf<String>()
        fun navigate(view: Int, url: String) = viewer.views[view].attempt.onNavigation(url) { outside += url }
        assertTrue(navigate(0, "https://example.com/redirected"))
        assertTrue(navigate(0, LAN_PAGE))
        assertEquals(emptyList<String>(), outside)
        assertFalse(navigate(1, VPN_PAGE))
        assertTrue(navigate(1, "https://example.com/linked"))
        assertEquals(listOf("https://example.com/linked"), outside)
    }

    @Test fun onceAPinIsVerifiedNoEndpointIsChangedAndNothingIsLoadedAgain() {
        val viewer = twoEndpoints()
        viewer.pin(0, LAN_PAGE, PIN)
        assertEquals(setOf(0), viewer.cancelled)
        viewer.elapse(0)
        viewer.views[0].attempt.onLoadError(true, WebViewClient.ERROR_CONNECT)
        viewer.views[0].attempt.onLoadError(true, WebViewClient.ERROR_UNKNOWN)
        assertEquals(1, viewer.views.size)
        assertEquals(1, viewer.views[0].seeds.size)
        assertEquals(1, viewer.views[0].loaded.size)
        assertEquals(emptyList<ViewerFailure>(), viewer.failures)
        assertEquals(emptyList<Boolean>(), viewer.views[0].discards)
    }

    @Test fun aHandshakeFailureAfterTheSeedStillStops() {
        val viewer = twoEndpoints()
        viewer.pin(0, LAN_PAGE, PIN)
        viewer.views[0].attempt.onLoadError(true, WebViewClient.ERROR_FAILED_SSL_HANDSHAKE)
        assertEquals(listOf(ViewerFailure.UNVERIFIED), viewer.failures)
        assertEquals(1, viewer.views.size)
    }

    @Test fun whatADiscardedAttemptStillReportsIsIgnored() {
        val viewer = twoEndpoints()
        viewer.elapse(0)
        val stale = viewer.views[0].attempt
        val late = Calls()
        stale.onServerCertificate(LAN_PAGE, PIN, late)
        stale.onClientCertificateRequest("192.168.1.20", 8443, late)
        stale.onDocumentArrived()
        stale.onLoadError(true, WebViewClient.ERROR_CONNECT)
        stale.onHttpError(true)
        stale.onKeyUnusable()
        viewer.elapse(0)
        assertEquals(listOf("cancel", "ignore"), late.made)
        assertEquals(2, viewer.views.size)
        assertEquals(emptyList<ViewerFailure>(), viewer.failures)
        assertEquals(emptyList<Seed>(), viewer.views[0].seeds)
        assertEquals(emptyList<Seed>(), viewer.views[1].seeds)
        assertEquals(emptyList<Boolean>(), viewer.views[1].discards)
    }

    @Test fun anUnpinnedDocumentARefusalOrAnUnusableKeyStopsTheOpening() {
        // No transport error follows: the deadline judges the document that arrived.
        val unpinned = twoEndpoints()
        unpinned.views[0].attempt.onDocumentArrived()
        unpinned.elapse(0)
        assertEquals(listOf(ViewerFailure.UNVERIFIED), unpinned.failures)
        assertEquals(listOf(true), unpinned.views[0].discards)
        assertEquals(1, unpinned.views.size)

        val refused = twoEndpoints()
        refused.pin(0, LAN_PAGE, PIN)
        refused.views[0].attempt.onHttpError(true)
        assertEquals(listOf(ViewerFailure.REFUSED), refused.failures)
        assertEquals(listOf(false), refused.views[0].discards)

        val unusable = twoEndpoints()
        unusable.views[0].attempt.onKeyUnusable()
        assertEquals(listOf(ViewerFailure.IDENTITY), unusable.failures)
        assertEquals(1, unusable.views.size)
    }

    @Test fun closingTheViewerDiscardsTheAttemptAndItsDeadline() {
        val viewer = twoEndpoints()
        viewer.attempts.close()
        viewer.elapse(0)
        assertEquals(listOf(false), viewer.views.single().discards)
        assertEquals(setOf(0), viewer.cancelled)
        assertEquals(emptyList<ViewerFailure>(), viewer.failures)
    }

    // SslErrorHandler cannot be built on the JVM: what the overrides hand the attempt is read as text.
    @Test fun theWebViewReachesItsChoicesThroughTheAttempt() {
        val viewer = source("CompanionWebView")
        fun linesWith(needle: String) = viewer.lines().filter { needle in it }.map { it.trim() }
        assertEquals(
            listOf("val served = error.certificate?.x509Certificate?.let { sha256Hex(it.encoded) }.orEmpty()"),
            linesWith("val served")
        )
        assertEquals(
            listOf("attempt.onServerCertificate(error.url, served, object : ServerTrust {"),
            linesWith("attempt.onServerCertificate(")
        )
        assertEquals(listOf("override fun proceed() = handler.proceed()"), linesWith("handler.proceed("))
        assertEquals(listOf("override fun cancel() = handler.cancel()"), linesWith("handler.cancel("))
        assertEquals(
            listOf("attempt.onClientCertificateRequest(request.host, request.port, object : ClientKeyChoice {"),
            linesWith("attempt.onClientCertificateRequest(")
        )
        assertEquals(
            listOf("request.proceed(CompanionIdentity.privateKey(), CompanionIdentity.certificateChain())"),
            linesWith("request.proceed(")
        )
        assertEquals(listOf("attempt.onDocumentArrived()"), linesWith("attempt.onDocumentArrived("))
        assertEquals(
            listOf("attempt.onLoadError(request.isForMainFrame, error.errorCode)"),
            linesWith("attempt.onLoadError(")
        )
        assertEquals(listOf("attempt.onHttpError(request.isForMainFrame)"), linesWith("attempt.onHttpError("))
        assertEquals(listOf("attempt.onKeyUnusable()"), linesWith("attempt.onKeyUnusable("))
        assertEquals(listOf("attempt.onNavigation(request.url.toString()) {"), linesWith("attempt.onNavigation("))
        // A WebView is a stub on the JVM: that the overrides are attached to it cannot be run.
        assertEquals(listOf("view.webViewClient = client()"), linesWith("view.webViewClient"))
    }

    // Registration and teardown are WebView calls: where they sit is read as text.
    @Test fun aDiscardedViewIsDestroyedAndNeverLoadsAgain() {
        val viewer = source("CompanionWebView")
        fun linesWith(needle: String) = viewer.lines().filter { needle in it }.map { it.trim() }
        assertEquals(
            listOf("WebViewCompat.addDocumentStartJavaScript(view, seed.script, seed.originRules)"),
            linesWith("addDocumentStartJavaScript(")
        )
        assertEquals(
            listOf(
                "WebView.clearClientCertPreferences { if (!discarded) view.loadUrl(url) }",
                "view.post { if (!discarded) view.loadUrl(url) }"
            ),
            linesWith("loadUrl(")
        )
        val discard = viewer.substringAfter("override fun discard(wipe: Boolean) {").substringBefore("\n        }")
        for (step in listOf("discarded = true", "view.stopLoading()", "removeView(view)", "view.destroy()")) {
            assertTrue("a discarded view needs $step", step in discard)
        }
        val started = discard.substringAfter("if (documentStarted) {").substringBefore("\n            }")
        assertTrue("a started document may have been cached", "view.clearCache(true)" in started)
        assertTrue("an unverified server may have stored data", "if (wipe) WebStorage.getInstance().deleteAllData()" in started)
        assertEquals(listOf("documentStarted = true"), linesWith("documentStarted = true"))
        val failed = viewer.substringAfter("private fun failed(failure: ViewerFailure) {").substringBefore("\n    }")
        assertTrue("a failure must be shown", "Toast.makeText(applicationContext, failure.message" in failed)
        assertTrue("a failure must close the viewer", "finish()" in failed)
    }

    // The settings live on a WebView: they are read as text, in the construction of each attempt's view.
    @Test fun theViewerWebViewAcceptsPinchZoomWithoutOnScreenControls() {
        val viewer = source("CompanionWebView")
        fun linesWith(needle: String) = viewer.lines().filter { needle in it }.map { it.trim() }
        assertEquals(listOf("view.settings.builtInZoomControls = true"), linesWith("builtInZoomControls"))
        assertEquals(listOf("view.settings.displayZoomControls = false"), linesWith("displayZoomControls"))
        val built = viewer.substringAfter("private inner class WebAttempt").substringBefore("override fun load(url: String)")
        for (setting in listOf("builtInZoomControls = true", "displayZoomControls = false")) {
            assertTrue("$setting belongs to the construction of the attempt's view", setting in built)
        }
    }

    // The settings live on a WebView: which path turns them on is read as text.
    @Test fun thePageIsInertUntilThePinWasSeen() {
        val viewer = source("CompanionWebView")
        fun linesWith(needle: String) = viewer.lines().filter { needle in it }.map { it.trim() }
        assertEquals(
            listOf("view.settings.javaScriptEnabled = false", "view.settings.javaScriptEnabled = true"),
            linesWith("javaScriptEnabled")
        )
        assertEquals(
            listOf("view.settings.domStorageEnabled = false", "view.settings.domStorageEnabled = true"),
            linesWith("domStorageEnabled")
        )
        assertEquals(
            listOf(
                "view.settings.cacheMode = WebSettings.LOAD_NO_CACHE",
                "view.settings.cacheMode = WebSettings.LOAD_DEFAULT"
            ),
            linesWith("cacheMode")
        )
        val pinned = viewer.substringAfter("override fun seed(seed: Seed, url: String) {").substringBefore("\n        }")
        val stopped = pinned.indexOf("view.stopLoading()")
        assertTrue("the unpinned load must be stopped before anything is enabled", stopped >= 0)
        for (enabled in listOf("javaScriptEnabled = true", "domStorageEnabled = true", "WebSettings.LOAD_DEFAULT")) {
            assertTrue("$enabled belongs to the pinned path, after the stop", pinned.indexOf(enabled) > stopped)
        }
    }

    private fun kotlinSources(): List<File> =
        File(ANDROID_SRC, "java").walk().filter { it.extension == "kt" }.toList()

    private fun File.isPlugin(): Boolean = "@CapacitorPlugin" in readText(Charsets.UTF_8)

    // An absence has nothing to execute: these are the other ways a value could reach a page or the shell's storage.
    @Test fun noCompanionOrPluginSourcePushesIntoAPageOrTheShellStorage() {
        val sources = kotlinSources().filter { it.name.startsWith("Companion") || it.isPlugin() }
        assertTrue(sources.size >= 6)
        val doors = listOf(
            "seedScript", "harvest", "lastcred", "lastpin",
            "evaluateJavascript", "addJavascriptInterface", "CapacitorStorage"
        )
        for (file in sources) {
            val text = file.readText(Charsets.UTF_8)
            for (door in doors) assertFalse("${file.name} holds $door", door in text)
        }
    }

    // A PluginCall needs a live Capacitor bridge: what a plugin could hand it is read as text.
    @Test fun noPluginClassNorThePairingScreenReadsACredential() {
        val plugins = kotlinSources().filter { it.isPlugin() }
        assertTrue(plugins.isNotEmpty())
        for (file in plugins + kotlinSources().single { it.name == "CompanionPairingActivity.kt" }) {
            assertFalse("${file.name} reads a credential", ".credential" in file.readText(Charsets.UTF_8))
        }
    }

    @Test fun onlyTheViewerNamesWhatCarriesTheCredentialIntoAPage() {
        val doors = Regex("\\bAdmission\\b|\\bseedOf\\b|\\bCRED_KEY\\b|sessionStorage")
        for (file in kotlinSources().filter { it.name != "CompanionWebView.kt" }) {
            val named = doors.findAll(file.readText(Charsets.UTF_8)).map { it.value }.toSet()
            // The store defines the type it hands out.
            val own = if (file.name == "CompanionAdmissionStore.kt") setOf("Admission") else emptySet()
            assertEquals(file.name, emptySet<String>(), named - own)
        }
    }

    @Test fun theCompanionActivitiesAreNotExported() {
        val manifest = DocumentBuilderFactory.newInstance().newDocumentBuilder()
            .parse(File(ANDROID_SRC, "AndroidManifest-additions.xml"))
        val nodes = manifest.getElementsByTagName("activity")
        val exported = (0 until nodes.length).map { nodes.item(it) as Element }
            .associate { it.getAttribute("android:name") to it.getAttribute("android:exported") }
        assertEquals("false", exported[".CompanionWebView"])
        assertEquals("false", exported[".CompanionPairingActivity"])
    }
}
