package io.koryphaios.parastates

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

private fun deck(deckId: String = "deck1", armEpoch: String = "epoch1", origin: String = "https://10.0.0.2:8443") =
    CompanionDeck.of(deckId, armEpoch, origin, PIN)!!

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
        assertEquals("https://10.0.0.2:8443", admission.deck.origin)
        assertEquals(PIN, admission.deck.serverCertFingerprint)
        assertNull(store.get("deck1", "epoch2"))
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
        val content = """{"pad":"${"x".repeat(16 * 1024)}"}"""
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
        file().writeText("""{$entry,"pad":"${"x".repeat(16 * 1024)}"}""")
        assertNull(store().get("deck1", "epoch1"))
        assertEquals(1, logged.size)
        assertFalse(logged.single(), logged.single().contains(CREDENTIAL))
    }

    @Test fun aFullStoreOfLongestEntriesStaysReadable() {
        val store = store()
        val origin = "https://[fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]:65535"
        val decks = (1..12).map { deck("d$it".padEnd(64, 'a'), "e".repeat(64), origin) }
        val credential = "k".repeat(128)
        decks.forEach { store.save(it, credential) }
        decks.forEach { assertEquals(credential, store.get(it.deckId, it.armEpoch)!!.credential) }
        assertTrue(logged.toString(), logged.isEmpty())
    }
}
