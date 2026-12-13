package io.koryphaios.parastates

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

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
