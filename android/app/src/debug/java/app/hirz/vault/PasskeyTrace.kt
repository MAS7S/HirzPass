package app.hirz.vault

internal fun passkeyTrace(step: String, reason: String) {
    android.util.Log.d("HirzPasskey", "$step $reason")
}
