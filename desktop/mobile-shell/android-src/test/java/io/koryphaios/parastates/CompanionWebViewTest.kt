package io.koryphaios.parastates

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.w3c.dom.Element

private val PIN = "b".repeat(64)
private val CREDENTIAL = "k".repeat(32)

/** Unit tests run from the generated app module; the tracked sources sit beside `android/`. */
private val ANDROID_SRC = File("../../android-src")

private fun source(name: String): String =
    File(ANDROID_SRC, "java/io/koryphaios/parastates/$name.kt").readText(Charsets.UTF_8)

private fun deckAt(origin: String): CompanionDeck = CompanionDeck.of("deck1", "epoch1", origin, PIN)!!

class CompanionWebViewTest {

    private val deck = deckAt("https://192.168.1.20:8443")

    @Test fun theDeviceKeyIsPresentedOnlyToTheDecksHostAndPort() {
        assertTrue(presentsDeviceKey("192.168.1.20", 8443, deck))
        assertFalse(presentsDeviceKey("192.168.1.20", 8444, deck))
        assertFalse(presentsDeviceKey("192.168.1.21", 8443, deck))
        assertFalse(presentsDeviceKey(null, 8443, deck))
        assertTrue(presentsDeviceKey("192.168.1.20", 443, deckAt("https://192.168.1.20")))
        assertTrue(presentsDeviceKey("fe80::1", 8443, deckAt("https://[FE80::1]:8443")))
    }

    @Test fun aServerCertificateIsAcceptedOnlyForTheDeckUrlAndItsPin() {
        assertTrue(acceptsServerCert("https://192.168.1.20:8443/assets/a.js", PIN, deck))
        assertFalse(acceptsServerCert("https://192.168.1.20:8443/", "c".repeat(64), deck))
        assertFalse(acceptsServerCert("https://192.168.1.20:8443/", "", deck))
        assertFalse(acceptsServerCert("https://192.168.1.20:9443/", PIN, deck))
        assertFalse(acceptsServerCert("http://192.168.1.20:8443/", PIN, deck))
        assertFalse(acceptsServerCert(null, PIN, deck))
    }

    @Test fun theCredentialIsSeededUnderTheExactOriginOfTheDeck() {
        val seed = seedOf(Admission(deck, CREDENTIAL))
        assertEquals(setOf("https://192.168.1.20:8443"), seed.originRules)
        assertEquals("""sessionStorage.setItem("companion-cred","$CREDENTIAL")""", seed.script)
        assertEquals(
            setOf("https://192.168.1.20:443"),
            seedOf(Admission(deckAt("https://192.168.1.20"), CREDENTIAL)).originRules
        )
    }

    @Test fun anApprovalIdOutsideItsPatternIsDroppedFromTheDeckUrl() {
        assertEquals("https://192.168.1.20:8443/#a=ap-1", deckUrl(deck, "ap-1"))
        assertEquals("https://192.168.1.20:8443/", deckUrl(deck, ""))
        assertEquals("https://192.168.1.20:8443/", deckUrl(deck, "x&t=1"))
        assertEquals("https://192.168.1.20:8443/", deckUrl(deck, "a".repeat(65)))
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

    private fun gate() = ViewerGate(deck, { events += "seed" }, { events += "refuse" })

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

    @Test fun aPageArrivingWithoutAVerifiedPinClosesTheViewerWithNothingSeeded() {
        gate().onDocumentArrived()
        assertEquals(listOf("refuse"), events)
    }

    @Test fun aCertificateOutsideThePinIsCancelledAndNothingIsSeeded() {
        val gate = gate()
        gate.onServerCertificate("https://192.168.1.20:8443/", "c".repeat(64), calls)
        assertEquals(listOf("cancel"), calls.made)
        assertEquals(listOf("refuse"), events)
        assertFalse(gate.pinVerified)
    }

    @Test fun theGatePresentsTheDeviceKeyOnlyToTheDeck() {
        gate().onClientCertificateRequest("192.168.1.20", 8443, calls)
        gate().onClientCertificateRequest("192.168.1.20", 8444, calls)
        assertEquals(listOf("present", "ignore"), calls.made)
    }

    // SslErrorHandler cannot be built on the JVM: what the overrides hand the gate is read as text.
    @Test fun theWebViewReachesItsCertificateChoicesThroughTheGate() {
        val viewer = source("CompanionWebView")
        fun linesWith(needle: String) = viewer.lines().filter { needle in it }.map { it.trim() }
        assertEquals(
            listOf("val served = error.certificate?.x509Certificate?.let { sha256Hex(it.encoded) }.orEmpty()"),
            linesWith("val served")
        )
        assertEquals(
            listOf("gate.onServerCertificate(error.url, served, object : ServerTrust {"),
            linesWith("gate.onServerCertificate(")
        )
        assertEquals(listOf("override fun proceed() = handler.proceed()"), linesWith("handler.proceed("))
        assertEquals(listOf("override fun cancel() = handler.cancel()"), linesWith("handler.cancel("))
        assertEquals(
            listOf("gate.onClientCertificateRequest(request.host, request.port, object : ClientKeyChoice {"),
            linesWith("gate.onClientCertificateRequest(")
        )
        assertEquals(
            listOf("request.proceed(CompanionIdentity.privateKey(), CompanionIdentity.certificateChain())"),
            linesWith("request.proceed(")
        )
        assertEquals(listOf("gate.onDocumentArrived()"), linesWith("gate.onDocumentArrived("))
    }

    // Registration and teardown are WebView calls: where they sit is read as text.
    @Test fun onlyTheGateSeedsThePageAndItsRefusalClosesTheViewer() {
        val viewer = source("CompanionWebView")
        fun linesWith(needle: String) = viewer.lines().filter { needle in it }.map { it.trim() }
        assertEquals(
            listOf("WebViewCompat.addDocumentStartJavaScript(view, seed.script, seed.originRules)"),
            linesWith("addDocumentStartJavaScript(")
        )
        assertEquals(
            listOf(
                "val gate = ViewerGate(admission.deck, { seedAndRestart(view, seedOf(admission), url) }, ::refuse)",
                "private fun seedAndRestart(view: WebView, seed: Seed, url: String) {"
            ),
            linesWith("seedAndRestart(")
        )
        val refusal = viewer.substringAfter("private fun refuse() {").substringBefore("\n    }")
        assertTrue("a refusal must stop the load", "it.stopLoading()" in refusal)
        assertTrue("a refusal must close the viewer", "finish()" in refusal)
        val cleared = refusal.substringAfter("if (documentStarted) {").substringBefore("\n            }")
        assertTrue("a started document may have been cached", "it.clearCache(true)" in cleared)
        assertTrue("a started document may have stored data", "WebStorage.getInstance().deleteAllData()" in cleared)
        assertEquals(listOf("documentStarted = true"), linesWith("documentStarted = true"))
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
        val pinned = viewer.substringAfter("private fun seedAndRestart(").substringBefore("\n    }")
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
