package app.hirz.vault

import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [27, 34, 35])
class VaultDatabaseTest : VaultDatabaseChecks() {
    override val context = RuntimeEnvironment.getApplication()
}
