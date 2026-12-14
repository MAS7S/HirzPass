package app.hirz.vault

import android.content.Intent
import android.graphics.drawable.Icon
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

class HirzQuickFillTile : TileService() {
    override fun onStartListening() {
        super.onStartListening()
        val configured = ComponentExposure.isQuickFillConfigured(this)
        qsTile?.apply {
            state = if (configured) Tile.STATE_ACTIVE else Tile.STATE_UNAVAILABLE
            label = getString(R.string.quick_fill_tile)
            icon = Icon.createWithResource(this@HirzQuickFillTile, R.drawable.ic_quick_fill)
            updateTile()
        }
    }

    override fun onClick() {
        super.onClick()
        if (!ComponentExposure.isQuickFillConfigured(this)) {
            qsTile?.apply {
                state = Tile.STATE_UNAVAILABLE
                updateTile()
            }
            return
        }
        val profile = NativeVault.activeProfile(this) ?: return
        val intent = Intent(this, AutofillAuthActivity::class.java).apply {
            action = "app.hirz.vault.QUICK_FILL"
            putExtra("quick", true)
            putExtra("profile", profile)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        if (android.os.Build.VERSION.SDK_INT >= 34) {
            startActivityAndCollapse(android.app.PendingIntent.getActivity(
                this, 0, intent,
                android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE,
            ))
        } else startActivityAndCollapse(intent)
    }
}
