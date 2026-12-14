package io.koryphaios.parastates

import android.app.Activity
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

private val PENDING = StatusOutcome.Pending(1L)

private fun cut() = StatusOutcome.Failed(EnrollmentFailure.NETWORK)

class CompanionPairingActivityTest {

    @get:Rule val tmp = TemporaryFolder()

    @Test fun theSixteenGroupsAreTheKeyInTheDecksOrder() {
        val groups = CompanionIdentity.groups("0123456789abcdef".repeat(4))
        assertEquals(16, groups.size)
        assertEquals("0123", groups[0])
        assertEquals("4567", groups[5])
        assertEquals("cdef", groups[15])
    }

    // The Deck's tests read these lines and hold the same list: each side must give these numbers.
    private val deviceCodeVectors = listOf(
        Triple("0000000000000000000000000000000000000000000000000000000000000000", "AAAAAAAAAAAAAAAA", "315604"),
        Triple("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", "AAAAAAAAAAAAAAAA", "566879"),
        Triple("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", "AAAAAAAAAAAAAAAA", "435209"),
        Triple("a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1", "AAAAAAAAAAAAAAAA", "367105"),
        Triple("a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1", "candidate-3", "079383"),
    )

    @Test fun theDeviceCodeIsTheOneTheDeckComputes() {
        for ((fingerprint, candidateId, code) in deviceCodeVectors) {
            assertEquals(code, companionDeviceCode(fingerprint, candidateId))
        }
    }

    @Test fun theCodeIsShownInTwoBlocksAndSpokenDigitByDigit() {
        assertEquals("079 383", codeShown("079383"))
        assertEquals("0 7 9 3 8 3", codeSpoken("079383"))
    }

    /** The activity's statements, trimmed, without blank lines and line comments. */
    private fun screenStatements(): List<String> =
        File("../../android-src/java/io/koryphaios/parastates/CompanionPairingActivity.kt").readLines()
            .map { it.trim() }
            .filter { it.isNotEmpty() && !it.startsWith("//") }

    /** One unbroken run: a condition or another value slipped between these lines breaks it. */
    private fun assertRun(screen: List<String>, vararg lines: String) {
        assertTrue(lines.joinToString("\n"), screen.joinToString("\n").contains(lines.joinToString("\n")))
    }

    @Test fun theScreenRefusesCapturesOnEveryAndroidVersion() {
        val screen = screenStatements()
        assertRun(screen, "super.onCreate(savedInstanceState)", "window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)")
        assertEquals(1, screen.count { "FLAG_SECURE" in it })
        assertEquals(listOf("setRecentsScreenshotEnabled(false)"), screen.filter { "setRecentsScreenshotEnabled(" in it })
    }

    // The activity cannot be built on the JVM: what it puts on screen is read as text.
    @Test fun theScreenShowsThisPhonesCodeAndNoGroupNumber() {
        val screen = screenStatements()
        assertRun(
            screen,
            "is ProposeOutcome.Proposed -> {",
            "proposedAtMs = SystemClock.elapsedRealtime()",
            "showCode(companionDeviceCode(fingerprint, outcome.ref.candidateId))",
            "status.text = \"Waiting for the Deck to confirm.\""
        )
        assertRun(
            screen,
            "private fun showCode(code: String) {",
            "codeView.text = codeShown(code)",
            "codeView.contentDescription = codeSpoken(code)",
            "}"
        )
        assertEquals(
            listOf("showCode(companionDeviceCode(fingerprint, outcome.ref.candidateId))", "private fun showCode(code: String) {"),
            screen.filter { "showCode(" in it }
        )
        assertEquals(
            listOf("codeView.text = codeShown(code)", "codeView.contentDescription = codeSpoken(code)"),
            screen.filter { it.startsWith("codeView.") }
        )
        assertEquals(listOf("addView(codeView)"), screen.filter { it == "addView(codeView)" })
        assertEquals(
            listOf("grid.addView(text(group, 20f).apply { typeface = Typeface.MONOSPACE })"),
            screen.filter { "grid.addView(" in it }
        )
    }

    @Test fun aPendingAnswerKeepsPollingUntilThePhoneGivesUp() {
        assertEquals(PairingStep.Poll, pairingStep(PENDING, 149_999, 0))
        assertEquals(PairingStep.Failed("expired"), pairingStep(PENDING, 150_000, 0))
    }

    @Test fun anAdmissionWinsHoweverLateItArrives() {
        val step = pairingStep(StatusOutcome.Admitted { "old" }, 600_000, 0) as PairingStep.Admitted
        assertEquals("old", step.commit())
    }

    private val deck = CompanionDeck.of(
        "deck1", "epoch1", listOf(CompanionEndpoint("https://10.0.0.2:8443", "b".repeat(64)))
    )!!
    private val key = "a1".repeat(32)

    private val both = CompanionDeck.of(
        "deck1", "epoch1",
        listOf(
            CompanionEndpoint("https://10.0.0.2:8443", "b".repeat(64)),
            CompanionEndpoint("https://100.64.0.7:9443", "b".repeat(64))
        )
    )!!

    @Test fun aPairDeckCallCarriesEveryEndpointToTheNativeDeck() {
        val endpoints = JSArray()
        for (endpoint in both.endpoints) {
            endpoints.put(JSObject().put("origin", endpoint.origin).put("serverCertFingerprint", endpoint.serverCertFingerprint))
        }
        val data = JSObject().put("deckId", "deck1").put("armEpoch", "epoch1").put("endpoints", endpoints)
        val deck = deckOfCall(PluginCall(null, "ParastatesShell", "1", "pairDeck", data))!!
        assertEquals("deck1", deck.deckId)
        assertEquals("epoch1", deck.armEpoch)
        assertEquals(both.endpoints, deck.endpoints)
        assertNull(deckOfCall(PluginCall(null, "ParastatesShell", "2", "pairDeck", JSObject().put("deckId", "deck1"))))
    }

    @Test fun thePairingScreenReceivesEveryEndpointInOrder() {
        val extras = pairingExtras(both)
        val received = pairingDeck { extras[it] }!!
        assertEquals("deck1", received.deckId)
        assertEquals("epoch1", received.armEpoch)
        assertEquals(both.endpoints, received.endpoints)
        assertNull(pairingDeck { if (it == "endpoints") null else extras[it] })
        assertNull(pairingDeck { if (it == "endpoints") "{}" else extras[it] })
    }

    private fun fullStore(): CompanionAdmissionStore {
        var now = 0L
        val store = CompanionAdmissionStore(File(tmp.root, "full.json"), { ++now })
        (1..12).forEach {
            store.save(CompanionDeck.of("old$it", "epoch1", deck.endpoints)!!, "k".repeat(32))
        }
        return store
    }

    /** The step the screen holds once the Deck answered `admitted`. */
    private fun admittedStep(store: CompanionAdmissionStore): PairingStep.Admitted {
        val ref = CompanionRef("deck1", "epoch1", "candidate1", key)
        val outcome = statusExchange(ref, deck, key, store) { _, _ ->
            Answer(200, """{"state":"admitted","credential":"${"n".repeat(32)}"}""")
        }
        return pairingStep(outcome, 5_000, 0) as PairingStep.Admitted
    }

    @Test fun anAdmissionHandledAfterACancelIsNeverStored() {
        val store = fullStore()
        val step = admittedStep(store)
        var reported = false
        admit(closing = true, step, { reported = true }) { reported = true }
        assertFalse(reported)
        assertNull(store.get("deck1", "epoch1"))
        assertNotNull(store.get("old1", "epoch1"))
    }

    @Test fun aDeliveredAdmissionIsStoredAndNamesTheDeckItEvicted() {
        val store = fullStore()
        var evicted: String? = null
        admit(closing = false, admittedStep(store), { evicted = it }) { fail("the write failed") }
        assertEquals("old1", evicted)
        assertNotNull(store.get("deck1", "epoch1"))
        assertNull(store.get("old1", "epoch1"))
    }

    @Test fun aStoreThatCannotBeWrittenIsReportedRatherThanThrown() {
        val step = admittedStep(CompanionAdmissionStore(File(tmp.root, "missing/admissions.json")))
        var failed = false
        admit(closing = false, step, { fail("reported as delivered") }) { failed = true }
        assertTrue(failed)
    }

    // The activity cannot be built on the JVM: where it stores an admission is read as text.
    @Test fun theScreenStoresAnAdmissionOnlyThroughTheClosingCheck() {
        val screen = File("../../android-src/java/io/koryphaios/parastates/CompanionPairingActivity.kt").readLines()
        assertEquals(listOf("step.commit()"), screen.map { it.trim() }.filter { "commit()" in it })
        assertEquals(
            listOf("is PairingStep.Admitted -> admit(closing, step, ::deliver) { fail(EnrollmentFailure.UNEXPECTED.code) }"),
            screen.map { it.trim() }.filter { "admit(closing, " in it }
        )
    }

    @Test fun thePairingAnswerNamesAnEvictedDeckOnlyWhenThereIsOne() {
        assertEquals(mapOf("deckId" to "d", "armEpoch" to "e"), pairingAnswer("d", "e", null))
        assertEquals(mapOf("deckId" to "d", "armEpoch" to "e", "evictedDeckId" to "old"), pairingAnswer("d", "e", "old"))
    }

    @Test fun aGoneCandidateReadsAsRejectedUntilItsLifetimeHasRunOut() {
        assertEquals(PairingStep.Failed("rejected"), pairingStep(StatusOutcome.Gone, 5_000, 0))
        assertEquals(PairingStep.Failed("expired"), pairingStep(StatusOutcome.Gone, 115_000, 0))
    }

    @Test fun aCutConnectionIsRetriedAFewTimesBeforeItIsFinal() {
        assertEquals(PairingStep.Poll, pairingStep(cut(), 5_000, 1))
        assertEquals(PairingStep.Poll, pairingStep(cut(), 5_000, 4))
        assertEquals(PairingStep.Failed("network"), pairingStep(cut(), 5_000, 5))
        assertEquals(PairingStep.Failed("expired"), pairingStep(cut(), 150_000, 1))
    }

    @Test fun anyOtherRefusalEndsThePairingWithItsCode() {
        val refused = StatusOutcome.Failed(EnrollmentFailure.FORBIDDEN_ADDRESS)
        assertEquals(PairingStep.Failed("forbidden-address"), pairingStep(refused, 5_000, 0))
    }

    @Test fun failureCodesAreSpelledAsTheWireContractSpellsThem() {
        assertEquals("bad-token", EnrollmentFailure.BAD_TOKEN.code)
        assertEquals("not-armed", EnrollmentFailure.NOT_ARMED.code)
        assertEquals("no-client-certificate", EnrollmentFailure.NO_CLIENT_CERTIFICATE.code)
        assertEquals("server-pin", EnrollmentFailure.SERVER_PIN.code)
        assertEquals("identity", EnrollmentFailure.IDENTITY.code)
    }

    @Test fun onlyAConfirmedPairingResolvesTheShellsCall() {
        assertNull(pairingRejection(Activity.RESULT_OK, null))
        assertEquals("cancelled", pairingRejection(Activity.RESULT_CANCELED, null))
        assertEquals("bad-token", pairingRejection(Activity.RESULT_FIRST_USER, "bad-token"))
        assertEquals("unexpected", pairingRejection(Activity.RESULT_FIRST_USER, null))
    }
}
