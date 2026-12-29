package app.hirz.vault

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Test

/** The computer has no Android library, so here it is always missing. */
class VaultCoreMissingTest {
    @Test fun aMissingLibraryIsAnOrdinaryFailureEveryTime() {
        VaultCore.closeAll()
        repeat(3) {
            assertFalse(VaultCore.usable())
            for (unlock in listOf<(ByteArray) -> Unit>(
                { VaultCore.unlockWithDevice(it, "{}", "{}") }, { VaultCore.unlockWithPassword(it, "{}") })) {
                val secret = ByteArray(32) { 7 }
                val error = assertThrows(VaultCoreException::class.java) { unlock(secret) }
                assertEquals("the vault core is missing", error.message)
                assertArrayEquals(ByteArray(32), secret)
            }
            assertThrows(VaultCoreException::class.java) { VaultCore.newRecordId() }
            VaultCore.closeAll()
        }
    }
}
