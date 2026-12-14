package io.koryphaios.parastates

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.security.KeyStoreException

private val CREDENTIAL = "k".repeat(32)
private val PIN = "b".repeat(64)
private val OTHER_PIN = "d".repeat(64)
private val VPN = CompanionEndpoint("https://100.64.0.7:9443", PIN)

private fun endpoint(origin: String = "https://10.0.0.2:8443", pin: String = PIN) = CompanionEndpoint(origin, pin)

private fun deck(deckId: String = "deck1", armEpoch: String = "epoch1", vararg endpoints: CompanionEndpoint) =
    CompanionDeck.of(deckId, armEpoch, if (endpoints.isEmpty()) listOf(endpoint()) else endpoints.toList())!!

/** An entry as the previous format wrote it. */
private fun legacy(deckId: String, extra: String = "") =
    """"$deckId":{"armEpoch":"epoch1","origin":"https://10.0.0.2:8443",""" +
        """"serverCertFingerprint":"$PIN","credential":"$CREDENTIAL","lastUsedEpochMs":7$extra}"""

private fun versioned(deckId: String, version: String, endpoints: String, rest: String = ""","lastUsedEpochMs":7""") =
    """"$deckId":{"version":$version,"armEpoch":"epoch1","endpoints":[$endpoints],"credential":"$CREDENTIAL"$rest}"""

private fun endpointText(origin: String = "https://10.0.0.2:8443", pin: String = PIN) =
    """{"origin":"$origin","serverCertFingerprint":"$pin"}"""

class CompanionAdmissionStoreTest {

    @get:Rule val tmp = TemporaryFolder()

    private val logged = mutableListOf<String>()

    private fun file() = File(tmp.root, "admissions.json")

    private fun store() = CompanionAdmissionStore(file()) { logged.add(it) }

    @Test fun anAdmissionOfAnOlderArmEpochIsNotReturned() {
        val store = store()
        store.save(deck(), CREDENTIAL)
        val admission = store.get("deck1", "epoch1")!!
        assertEquals(CREDENTIAL, admission.credential)
        assertEquals(listOf(endpoint()), admission.deck.endpoints)
        assertNull(store.get("deck1", "epoch2"))
    }

    @Test fun everyEndpointIsKeptInItsOrder() {
        store().save(deck("deck1", "epoch1", endpoint(), VPN), CREDENTIAL)
        assertEquals(listOf(endpoint(), VPN), store().get("deck1", "epoch1")!!.deck.endpoints)
    }

    @Test fun aNewArmEpochReplacesTheEndpointsWholesale() {
        val moved = endpoint("https://10.0.0.3:8443")
        store().save(deck("deck1", "epoch1", endpoint(), VPN), CREDENTIAL)
        store().save(deck("deck1", "epoch2", moved), CREDENTIAL)
        assertEquals(listOf(moved), store().get("deck1", "epoch2")!!.deck.endpoints)
        assertNull(store().get("deck1", "epoch1"))
    }

    @Test fun twoDecksAtOneOriginAreTwoAdmissions() {
        store().save(deck("deck1"), "1".repeat(32))
        store().save(deck("deck2"), "2".repeat(32))
        assertEquals("1".repeat(32), store().get("deck1", "epoch1")!!.credential)
        assertEquals("2".repeat(32), store().get("deck2", "epoch1")!!.credential)
    }

    @Test fun anUnversionedEntryReadsAsOneEndpointWithoutBeingRewritten() {
        val content = "{${legacy("deck1")}}"
        file().writeText(content)
        val admission = store().get("deck1", "epoch1")!!
        assertEquals(listOf(endpoint()), admission.deck.endpoints)
        assertEquals(CREDENTIAL, admission.credential)
        assertEquals(content, file().readText())
    }

    @Test fun theNextWriteUpgradesAnUnversionedEntryAndKeepsWhatItHeld() {
        file().writeText("{${legacy("deck1")}}")
        store().save(deck("deck2"), CREDENTIAL)
        val upgraded = JSONObject(file().readText()).getJSONObject("deck1")
        assertEquals(2, upgraded.getInt("version"))
        assertEquals(setOf("version", "armEpoch", "endpoints", "credential", "lastUsedEpochMs"), upgraded.keys().asSequence().toSet())
        assertEquals(7L, upgraded.getLong("lastUsedEpochMs"))
        assertEquals(1, upgraded.getJSONArray("endpoints").length())
        assertEquals(listOf(endpoint()), store().get("deck1", "epoch1")!!.deck.endpoints)
    }

    @Test fun anEntryOfAnotherShapeOrVersionIsRefusedAsAWholeAndKeptAsItIs() {
        val bad = endpointText("https://8.8.8.8:443")
        val refused = mapOf(
            "third" to versioned("third", "3", endpointText()),
            "text" to versioned("text", "\"2\"", endpointText()),
            "oneBad" to versioned("oneBad", "2", "${endpointText()},$bad"),
            "twice" to versioned("twice", "2", "${endpointText()},${endpointText()}"),
            "pins" to versioned("pins", "2", "${endpointText()},${endpointText("https://100.64.0.7:9443", OTHER_PIN)}"),
            "none" to versioned("none", "2", ""),
            "mixed" to legacy("mixed", ""","endpoints":[${endpointText("https://100.64.0.7:9443")}]""")
        )
        assertRefusedAndKept(refused)
    }

    @Test fun aCurrentEntryNeedsItsFiveFieldsAndAPositiveDate() {
        file().writeText("{${versioned("valid", "2", endpointText())}}")
        assertEquals(CREDENTIAL, store().get("valid", "epoch1")!!.credential)
        assertRefusedAndKept(
            mapOf(
                "extra" to versioned("extra", "2", endpointText(), ""","lastUsedEpochMs":7,"origin":"x""""),
                "undated" to versioned("undated", "2", endpointText(), ""),
                "zero" to versioned("zero", "2", endpointText(), ""","lastUsedEpochMs":0"""),
                "negative" to versioned("negative", "2", endpointText(), ""","lastUsedEpochMs":-7"""),
                "fraction" to versioned("fraction", "2", endpointText(), ""","lastUsedEpochMs":7.5"""),
                "spelled" to versioned("spelled", "2", endpointText(), ""","lastUsedEpochMs":"7"""")
            )
        )
    }

    /** Each entry reads as no admission, and a later write leaves it as it is. */
    private fun assertRefusedAndKept(refused: Map<String, String>) {
        file().writeText(refused.values.joinToString(",", "{", "}"))
        for (deckId in refused.keys) assertNull(deckId, store().get(deckId, "epoch1"))
        val before = JSONObject(file().readText())
        store().save(deck("deck1"), CREDENTIAL)
        val after = JSONObject(file().readText())
        for (deckId in refused.keys) {
            assertEquals(deckId, before.getJSONObject(deckId).toString(), after.getJSONObject(deckId).toString())
        }
    }

    @Test fun anUndatedEntryIsStillReadableOnceUpgraded() {
        file().writeText("""{"deck1":{"armEpoch":"epoch1","origin":"https://10.0.0.2:8443",""" +
            """"serverCertFingerprint":"$PIN","credential":"$CREDENTIAL"}}""")
        store().save(deck("deck2"), CREDENTIAL)
        assertEquals(1L, JSONObject(file().readText()).getJSONObject("deck1").getLong("lastUsedEpochMs"))
        assertEquals(listOf(endpoint()), store().get("deck1", "epoch1")!!.deck.endpoints)
    }

    private fun assertSaveRefusedWithNothingTouched(content: String) {
        file().writeText(content)
        leftover().writeText("left by an interrupted write")
        assertThrows(IOException::class.java) { store().save(deck("deck1"), CREDENTIAL) }
        assertEquals(content, file().readText())
        assertEquals("left by an interrupted write", leftover().readText())
    }

    @Test fun savingOverAnUnreadableStoreFailsAndTouchesNothing() {
        assertSaveRefusedWithNothingTouched("{not json")
    }

    @Test fun savingOverAStoreOverTheSizeBoundFailsAndTouchesNothing() {
        assertSaveRefusedWithNothingTouched("""{"pad":"${"x".repeat(CompanionAdmissionStore.MAX_FILE_BYTES)}"}""")
    }

    @Test fun aWriteThatCouldNotBeReadBackLeavesTheStoreAsItWas() {
        // An entry kept verbatim that leaves no room for another one.
        val content = """{"pad":{"x":"${"x".repeat(CompanionAdmissionStore.MAX_FILE_BYTES - 100)}"}}"""
        file().writeText(content)
        assertThrows(IOException::class.java) { store().save(deck("deck1"), CREDENTIAL) }
        assertEquals(content, file().readText())
        assertFalse(leftover().exists())
    }

    @Test fun theLeastRecentlyUsedDeckMakesRoomForTheThirteenth() {
        var now = 1_000L
        val store = CompanionAdmissionStore(file(), { ++now }) { logged.add(it) }
        (1..12).forEach { assertNull(store.save(deck("d$it"), CREDENTIAL)) }
        store.markUsed("d1")
        assertNull(store.save(deck("d5"), CREDENTIAL))
        assertEquals("d2", store.save(deck("d13"), CREDENTIAL))
        assertNull(store.get("d2", "epoch1"))
        assertEquals(CREDENTIAL, store.get("d1", "epoch1")!!.credential)
        // A wall clock set back must not evict the admission being granted.
        now = 0L
        assertEquals("d3", store.save(deck("d14"), CREDENTIAL))
        assertEquals(CREDENTIAL, store.get("d14", "epoch1")!!.credential)
    }

    // The activity and the plugin cannot be built on the JVM: how they hand the eviction on is read as text.
    @Test fun theShellHearsOfAnEvictionAndEveryOpeningCounts() {
        val sources = File("../../android-src/java/io/koryphaios/parastates")
        val plugin = File(sources, "ParastatesShellPlugin.kt").readText()
        val screen = File(sources, "CompanionPairingActivity.kt").readText()
        assertTrue("setResult(RESULT_OK, Intent().putExtra(EXTRA_EVICTED, evictedDeckId))" in screen)
        assertTrue("val evicted = result.data?.getStringExtra(CompanionPairingActivity.EXTRA_EVICTED)" in plugin)
        assertTrue("call.getString(\"armEpoch\").orEmpty(), evicted)" in plugin)
        val opening = plugin.substringAfter("fun openHost(call: PluginCall) {").substringBefore("@PluginMethod")
        assertTrue("an opening must count as a use", "markUsed(deckId)" in opening)
    }

    @Test fun clearingForgetsEveryDeck() {
        val store = store()
        store.save(deck("deck1"), CREDENTIAL)
        store.save(deck("deck2"), CREDENTIAL)
        store.clear()
        assertNull(store.get("deck1", "epoch1"))
        assertNull(store.get("deck2", "epoch1"))
        assertFalse(file().exists())
    }

    @Test fun aStoreThatCannotBeErasedSaysSo() {
        // A non-empty directory in the file's place is what no delete can remove.
        file().mkdir()
        File(file(), "held").writeText("x")
        assertThrows(IOException::class.java) { store().clear() }
    }

    private fun leftover() = File(tmp.root, "admissions.json.tmp")

    @Test fun clearingErasesWhatAnInterruptedWriteLeft() {
        leftover().writeText(CREDENTIAL)
        store().clear()
        assertFalse(leftover().exists())
    }

    @Test fun aLeftoverThatCannotBeErasedFailsTheReset() {
        store().save(deck(), CREDENTIAL)
        leftover().mkdir()
        File(leftover(), "held").writeText("x")
        assertEquals("unexpected", resetFailure({ store().clear() }) {})
    }

    @Test fun forgettingADeckLeavesNoInterruptedWriteBehind() {
        val store = store()
        store.save(deck("deck1"), CREDENTIAL)
        // deck2 reached the temporary file only: the store itself has nothing to rewrite.
        leftover().writeText(CREDENTIAL)
        store.forget("deck2")
        assertFalse(leftover().exists())
        assertEquals(CREDENTIAL, store.get("deck1", "epoch1")!!.credential)
    }

    @Test fun forgettingRefusesAStoreItCannotParse() {
        val sentinel = "sentinel-7f3a9c"
        val content = """{"$sentinel":1,"$sentinel":2}"""
        file().writeText(content)
        leftover().writeText(CREDENTIAL)
        val refused = assertThrows(IOException::class.java) { store().forget("deck1") }
        assertEquals(content, file().readText())
        assertFalse(leftover().exists())
        // The plugin logs this exception with its causes.
        assertNull(refused.cause)
        assertFalse(logged.toString(), (logged + refused.message.orEmpty()).any { sentinel in it })
    }

    @Test fun forgettingRefusesAStoreOverTheSizeBound() {
        val content = """{"pad":"${"x".repeat(CompanionAdmissionStore.MAX_FILE_BYTES)}"}"""
        file().writeText(content)
        assertThrows(IOException::class.java) { store().forget("deck1") }
        assertEquals(content, file().readText())
    }

    @Test fun forgettingWithNothingStoredSucceeds() {
        store().forget("deck1")
        assertFalse(file().exists())
    }

    @Test fun aResetThatCannotEraseTheAdmissionsLeavesTheKeyAlone() {
        var keyDeleted = false
        assertEquals("unexpected", resetFailure({ throw IOException("held") }) { keyDeleted = true })
        assertFalse(keyDeleted)
    }

    @Test fun aResetErasesTheAdmissionsBeforeTheKeyAndReportsAKeyItCannotDelete() {
        val done = mutableListOf<String>()
        assertNull(resetFailure({ done.add("admissions") }) { done.add("key") })
        assertEquals(listOf("admissions", "key"), done)
        assertEquals("identity", resetFailure({}) { throw KeyStoreException("held") })
    }

    // The plugin cannot be built on the JVM: that it rejects with what the reset reports is read as text.
    @Test fun thePluginRejectsAResetThatFailed() {
        val plugin = File("../../android-src/java/io/koryphaios/parastates/ParastatesShellPlugin.kt").readText()
        val reset = plugin.substringAfter("fun resetDeviceKey(call: PluginCall) {").substringBefore("private fun refuse")
        val lines = reset.lines().map { it.trim() }
        val asked = "val code = resetFailure({ CompanionAdmissionStore.of(context).clear() }, CompanionIdentity::reset)"
        assertEquals(asked, lines.first { it.isNotEmpty() })
        assertTrue("a reported failure must reject", "refuse(call, code)" in lines)
        assertTrue(lines.indexOf("refuse(call, code)") < lines.indexOfFirst { "call.resolve()" in it })
        assertEquals("the key is deleted through the reset only", 1, plugin.split("CompanionIdentity::reset").size - 1)
        assertFalse("CompanionIdentity.reset()" in plugin)
    }

    @Test fun anUnreadableFileIsReportedWithoutAnyOfItsContent() {
        // This JSON library quotes a duplicated key in its exception, as Android's quotes the whole input.
        val sentinel = "sentinel-7f3a9c"
        file().writeText("""{"$sentinel":1,"$sentinel":2}""")
        assertNull(store().get("deck1", "epoch1"))
        assertEquals(1, logged.size)
        assertFalse(logged.single(), logged.single().contains(sentinel))
    }

    @Test fun aFileOverTheSizeBoundIsRefusedWithoutLoggingIt() {
        val entry = """"deck1":{"armEpoch":"epoch1","origin":"https://10.0.0.2:8443",""" +
            """"serverCertFingerprint":"$PIN","credential":"$CREDENTIAL"}"""
        file().writeText("""{$entry,"pad":"${"x".repeat(CompanionAdmissionStore.MAX_FILE_BYTES)}"}""")
        assertNull(store().get("deck1", "epoch1"))
        assertEquals(1, logged.size)
        assertFalse(logged.single(), logged.single().contains(CREDENTIAL))
    }

    @Test fun aFullStoreOfLongestEntriesStaysReadable() {
        val store = CompanionAdmissionStore(file(), { Long.MAX_VALUE }) { logged.add(it) }
        // Four origins at the length limit, the port padded with zeros to reach it.
        val longest = (0..3).map {
            val host = "https://[fdff:ffff:ffff:ffff:ffff:ffff:ffff:fff$it]:"
            endpoint(host + "65535".padStart(267 - host.length, '0'))
        }
        val decks = (1..12).map { deck("d$it".padEnd(64, 'a'), "e".repeat(64), *longest.toTypedArray()) }
        val credential = "k".repeat(128)
        decks.forEach { store.save(it, credential) }
        decks.forEach { assertEquals(longest, store.get(it.deckId, it.armEpoch)!!.deck.endpoints) }
        assertTrue(logged.toString(), logged.isEmpty())
        // Android's JSON writer escapes each of the two slashes of an origin, which this one does not.
        assertTrue(file().length() + 2 * 4 * 12 <= CompanionAdmissionStore.MAX_FILE_BYTES)
    }
}
