package app.hirz.vault

/** Runs only in the user-approved Shizuku shell process. No credentials enter it. */
class KeyboardPermissionService : IKeyboardPermission.Stub() {
    override fun grantKeyboardPermission(): Int {
        val process = ProcessBuilder("pm", "grant", "app.hirz.vault", "android.permission.WRITE_SECURE_SETTINGS")
            .redirectErrorStream(true).start()
        process.inputStream.use { val buffer = ByteArray(1024); while (it.read(buffer) != -1) { } }
        return process.waitFor()
    }
}
