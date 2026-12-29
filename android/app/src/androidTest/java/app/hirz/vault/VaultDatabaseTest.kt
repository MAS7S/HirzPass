package app.hirz.vault

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class VaultDatabaseTest : VaultDatabaseChecks() {
    override val context = InstrumentationRegistry.getInstrumentation().targetContext
}
