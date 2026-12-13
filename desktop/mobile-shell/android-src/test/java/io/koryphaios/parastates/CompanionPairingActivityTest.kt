package io.koryphaios.parastates

import android.app.Activity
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

    @Test fun theSixteenGroupsAreNumberedFromOneInTheDecksOrder() {
        val fingerprint = "0123456789abcdef".repeat(4)
        val cells = numberedGroups(fingerprint)
        assertEquals(16, cells.size)
        assertEquals(1 to "0123", cells[0])
        assertEquals(6 to "4567", cells[5])
        assertEquals(16 to "cdef", cells[15])
    }

    @Test fun aPendingAnswerKeepsPollingUntilThePhoneGivesUp() {
        assertEquals(PairingStep.Poll, pairingStep(PENDING, 149_999, 0))
        assertEquals(PairingStep.Failed("expired"), pairingStep(PENDING, 150_000, 0))
    }

    @Test fun anAdmissionWinsHoweverLateItArrives() {
        val step = pairingStep(StatusOutcome.Admitted { "old" }, 600_000, 0) as PairingStep.Admitted
        assertEquals("old", step.commit())
    }

    private val deck = CompanionDeck.of("deck1", "epoch1", "https://10.0.0.2:8443", "b".repeat(64))!!
    private val key = "a1".repeat(32)

    private fun fullStore(): CompanionAdmissionStore {
        var now = 0L
        val store = CompanionAdmissionStore(File(tmp.root, "full.json"), { ++now })
        (1..12).forEach {
            store.save(CompanionDeck.of("old$it", "epoch1", deck.origin, deck.serverCertFingerprint)!!, "k".repeat(32))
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
