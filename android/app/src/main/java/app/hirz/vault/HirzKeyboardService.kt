package app.hirz.vault

import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.inputmethodservice.InputMethodService
import android.os.Build
import android.os.SystemClock
import android.text.InputType
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import android.view.inputmethod.InlineSuggestionsRequest
import android.view.inputmethod.InlineSuggestionsResponse
import android.widget.inline.InlinePresentationSpec
import android.util.Size
import android.widget.HorizontalScrollView
import androidx.autofill.inline.UiVersions
import androidx.autofill.inline.v1.InlineSuggestionUi
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.TextView

// The biometric activity only signals approval. Credentials stay in the IME process.
internal object KeyboardUnlock {
    var token: String? = null
    var approved = false
    var onApproved: (() -> Unit)? = null
    /** The window that unlocks has closed, over the app of this package. */
    var onClosed: ((String?) -> Unit)? = null
    fun clear() { token = null; approved = false }
}

class KeyboardUnlockActivity : FillAuthentication() {
    private val unlockHandler = android.os.Handler(android.os.Looper.getMainLooper())

    override fun openPicker() {
        completeUnlock(android.os.SystemClock.elapsedRealtime() + 1500)
    }

    private fun completeUnlock(deadline: Long) {
        val token = intent.getStringExtra("token")
        val profile = intent.getStringExtra("profile")
        if (isFinishing || isDestroyed || token == null || token != KeyboardUnlock.token || profile == null) {
            // The HirzPass keyboard has no letters, so the owner changes the keyboard to type the master password. That ends
            // the request of ours. The vault that they just opened stays open as usual, and our keyboard finds it when it is back.
            if (isFinishing || isDestroyed || !FillVault.isOpen(profile) || NativeVault.activeProfile(this) != profile) FillVault.lock()
            finish()
            return
        }
        try {
            val vault = NativeVault(this)
            check(vault.profile == profile)
            FillVault.rows(this, vault)
            check(vault.profile == profile && FillVault.isUnlocked(this, profile))
        } catch (error: Exception) {
            // Some devices need a moment before Keystore accepts the biometric authorization.
            val waitingForKeystore = generateSequence<Throwable>(error) { it.cause }
                .any { it is android.security.keystore.UserNotAuthenticatedException }
            if (waitingForKeystore && android.os.SystemClock.elapsedRealtime() < deadline) {
                unlockHandler.postDelayed({ completeUnlock(deadline) }, 100)
                return
            }
            FillVault.lock()
            android.widget.Toast.makeText(this, R.string.fill_unlock_first, android.widget.Toast.LENGTH_SHORT).show()
            finish()
            return
        }
        KeyboardUnlock.approved = true
        KeyboardUnlock.onApproved?.invoke()
        finish()
    }

    override fun onPause() {
        super.onPause()
        if (isFinishing) KeyboardUnlock.onClosed?.invoke(intent.getStringExtra("pkg"))
    }

    override fun onDestroy() {
        unlockHandler.removeCallbacksAndMessages(null)
        if (isFinishing && !KeyboardUnlock.approved && intent.getStringExtra("token") == KeyboardUnlock.token)
            KeyboardUnlock.clear()
        super.onDestroy()
    }
}

/**
 * Android need not show the keyboard again when the owner is back in the field, so the keyboard asks for that itself. The app
 * gets the focus a moment after the window closed, and can hide the keyboard then: this asks until it stays, for 3 seconds at most.
 */
internal class KeyboardReturn(private val handler: android.os.Handler, private val shown: () -> Boolean, private val show: () -> Unit) : Runnable {
    private var left = 0
    private var steady = 0

    fun start() { stop(); left = 30; steady = 0; handler.postDelayed(this, 100) }
    fun stop() = handler.removeCallbacks(this)
    override fun run() {
        if (shown()) steady++ else { steady = 0; show() }
        if (--left > 0 && steady < 8) handler.postDelayed(this, 100)
    }
}

class HirzKeyboardService : InputMethodService() {
    private lateinit var panel: LinearLayout
    private var inlineStrip: HorizontalScrollView? = null
    private var inlineRow: LinearLayout? = null
    private var inlineGeneration = 0
    private var delayedFill: Runnable? = null
    private var arabic = false
    private var shift = false
    private var page = 0
    private val expiry = android.os.Handler(android.os.Looper.getMainLooper())
    private val deleteHandler = android.os.Handler(android.os.Looper.getMainLooper())
    private var deleteHeld = false
    private var deleteRepeated = false
    private val repeatDelete = object : Runnable {
        override fun run() {
            if (!deleteHeld) return
            deleteRepeated = true
            sendDownUpKeyEvents(KeyEvent.KEYCODE_DEL)
            deleteHandler.postDelayed(this, 50)
        }
    }
    private data class Target(val pkg: String, val uid: Int, val field: Int, val type: Int, val profile: String)
    private var target: Target? = null
    private var accounts = emptyList<org.json.JSONObject>()
    private var selected: org.json.JSONObject? = null
    private val choice = AccountChoice()
    private var accountDialogOpen = false
    private var pendingAccountId: String? = null
    private var pendingAccountTarget: Target? = null
    private var insertionGeneration = 0
    private class SearchFill(val id: String, val target: Target, val password: Boolean, val page: BrowserPage?, val deadline: Long) {
        var closed = 0L // When the search closed.
        var connection: InputConnection? = null // The field that was in use right after that.
        var web = false // On a web page inside an app: goes into the field in use, and is not kept.
        var field: String? = null // The value that the owner asked for. Null: what the field takes.
    }
    /** An account from the search, and the page that it may be filled into. */
    private class Picked(val id: String, val page: BrowserPage?)
    private var searchFill: SearchFill? = null
    private val resumeSearchFill = Runnable { completeSearchSelection() }
    private var sessionHost: String? = null
    private var sessionPage: BrowserPage? = null // Null in an app.
    private var matching = emptySet<String>() // The accounts of the website or app in use.
    private var linked = emptySet<String>() // Those of them that are linked to the signature of the app.
    private var newApp = false // Known only by its package name, and not confirmed yet.
    /** The field that is, or can be, on a web page inside an app. Android does not tell this keyboard which website that is. */
    private var webTarget: Target? = null
    private var unsure = 0 // How often in a row the detection could not see the field, for example under another window.

    private fun completeSearchSelection() {
        val pending = searchFill ?: return
        if (SystemClock.uptimeMillis() > pending.deadline) {
            searchFill = null
            fillError("Tap the website field again, then User or Pass.")
            return
        }
        if (accountDialogOpen) return
        val editor = currentInputEditorInfo
        if (editor?.packageName != pending.target.pkg || editor.fieldId != pending.target.field ||
            (currentInputBinding?.uid ?: -1) != pending.target.uid || currentInputConnection == null) {
            expiry.removeCallbacks(resumeSearchFill)
            expiry.postDelayed(resumeSearchFill, 50)
            return
        }
        if (!FillVault.isUnlocked(this, pending.target.profile) || NativeVault(this).profile != pending.target.profile) {
            searchFill = null
            fillError("Vault is locked.")
            return
        }
        refreshVaultUi()
        val password = passwordEditor(editor)
        val sameField = password == pending.password && (password || editor.inputType == pending.target.type)
        val connection = currentInputConnection
        if (pending.connection == null) pending.connection = connection
        if (sameField && blindFill(pending.page, sessionPage, SystemClock.uptimeMillis() - pending.closed)) {
            searchFill = null
            choice.clear()
            // Another connection can be another window with the same field.
            if (connection === pending.connection) fillOnce(pending.id, if (password) "password" else "username")
            else fillError("Input field changed. Tap Search again.")
            return
        }
        if (pending.web) { // The owner was asked, so this field gets it at once or never.
            searchFill = null
            if (sameField) fillOnce(pending.id, pending.field ?: if (password) "password" else "username")
            else fillError("Input field changed. Tap Search again.")
            return
        }
        if (unsure > 0) { // The detection can need a moment to see the app again. Until then this can be a page.
            expiry.removeCallbacks(resumeSearchFill)
            expiry.postDelayed(resumeSearchFill, 50)
            return
        }
        if (webTarget != null) { // The app opened a page meanwhile, and the owner was not asked about that.
            searchFill = null
            fillError("Input field changed. Tap Search again.")
            return
        }
        if (choice.id != pending.id) {
            searchFill = null
            fillError("Another page is open. Tap Search again.")
            return
        }
        // The search has just closed, or the autofill list is open: the page where the owner picked is often back in a moment.
        // Until it surely is, nothing is filled.
        if (selected?.optString("id") != pending.id) {
            expiry.removeCallbacks(resumeSearchFill)
            expiry.postDelayed(resumeSearchFill, 50)
            return
        }
        searchFill = null // consume before filling: lifecycle callbacks must not repeat insertion
        if (!sameField) {
            fillError("Input field changed. Tap User or Pass to fill it.")
            return
        }
        fill(pending.field ?: searchFillField(password, pending.id in matching), Picked(pending.id, sessionPage))
    }
    private var searching = false
    private var query = ""
    private var toolbar: LinearLayout? = null
    private val clearFill = Runnable { closePicker() }
    private var unlockedOver: String? = null
    private val comeBack = KeyboardReturn(expiry, { isInputViewShown }) {
        val editor = currentInputEditorInfo
        // The editor stays here after the owner left it, for example to the home screen. Its connection does not.
        if (editor != null && editor.packageName == unlockedOver && editor.inputType != InputType.TYPE_NULL &&
            currentInputStarted && currentInputBinding != null && currentInputConnection != null) showAgain()
    }

    private fun showAgain() {
        if (Build.VERSION.SDK_INT >= 28) requestShowSelf(0)
        else @Suppress("DEPRECATION") window?.window?.attributes?.token?.let {
            getSystemService(InputMethodManager::class.java)?.showSoftInputFromInputMethod(it, 0)
        }
    }

    private fun closePicker() {
        target = null
        accounts = emptyList()
        selected = null
        searching = false
        query = ""
        KeyboardUnlock.clear()
        expiry.removeCallbacks(clearFill)
        if (::panel.isInitialized) render()
    }

    private fun atTarget(t: Target): Boolean = currentInputEditorInfo?.let {
        it.packageName == t.pkg && it.fieldId == t.field && it.inputType == t.type && (currentInputBinding?.uid ?: -1) == t.uid
    } == true


    override fun onEvaluateFullscreenMode() = false

    override fun onCreateInputView(): View = LinearLayout(this).apply {
        panel = this

        inlineStrip = null
        inlineRow = null
        orientation = LinearLayout.VERTICAL
        layoutDirection = View.LAYOUT_DIRECTION_LTR
        background = GradientDrawable().apply {
            setColor(Color.rgb(18, 18, 18))
            cornerRadius = dp(14).toFloat()
            setStroke(dp(1), Color.rgb(64, 64, 64))
        }
        elevation = dp(4).toFloat()
        setPadding(dp(8), dp(8), dp(8), dp(48))
        androidx.core.view.ViewCompat.setOnApplyWindowInsetsListener(this) { view, insets ->
            val bottom = insets.getInsets(androidx.core.view.WindowInsetsCompat.Type.navigationBars()).bottom
            view.setPadding(dp(8), dp(8), dp(8), dp(48) + bottom)
            insets
        }
        androidx.core.view.ViewCompat.requestApplyInsets(this)
        layoutParams = android.widget.FrameLayout.LayoutParams(-1, -2, android.view.Gravity.BOTTOM)
        render()
    }

    override fun onStartInput(info: EditorInfo?, restarting: Boolean) {
        super.onStartInput(info, restarting)
        if (delayedFill != null && !keyboardPasswordField(info?.inputType ?: 0)) {
            delayedFill?.let(expiry::removeCallbacks)
            delayedFill = null
        }
        resetInlineSuggestions()
        // Browsers also restart the input of the same view for another field of a page, so [restarting] says nothing here.
        if (!accountDialogOpen && pendingAccountId == null && searchFill == null && choice.leaveField()) selected = null
        val active = target ?: return
        if (accountDialogOpen || pendingAccountId != null) {
            if (info?.packageName == active.pkg) refreshVaultUi()
            return
        }
        if (KeyboardUnlock.token != null) {
            if (info?.packageName == active.pkg) {
                refreshVaultUi()
            }
        } else if (!atTarget(active)) {
            closePicker()
        }
    }

    override fun onFinishInput() {
        super.onFinishInput()
        stopDeleteRepeat()
        resetInlineSuggestions()
    }

    override fun onWindowHidden() {
        stopDeleteRepeat()
        super.onWindowHidden()
    }

    private fun stopDeleteRepeat() {
        deleteHeld = false
        deleteHandler.removeCallbacks(repeatDelete)
    }

    private fun resetInlineSuggestions() {
        inlineGeneration++
        inlineRow?.removeAllViews()
        inlineStrip?.visibility = View.GONE
    }

    @androidx.annotation.RequiresApi(30)
    override fun onCreateInlineSuggestionsRequest(uiExtras: android.os.Bundle): InlineSuggestionsRequest {
        val style = UiVersions.newStylesBuilder()
            .addStyle(InlineSuggestionUi.newStyleBuilder().build()).build()
        val spec = InlinePresentationSpec.Builder(Size(dp(40), dp(32)), Size(dp(280), dp(44)))
            .setStyle(style).build()
        return InlineSuggestionsRequest.Builder(listOf(spec)).setMaxSuggestionCount(4).build()
    }

    @androidx.annotation.RequiresApi(30)
    override fun onInlineSuggestionsResponse(response: InlineSuggestionsResponse): Boolean {
        resetInlineSuggestions()
        val row = inlineRow ?: return false
        val strip = inlineStrip ?: return false
        val generation = inlineGeneration
        response.inlineSuggestions.forEach { suggestion ->
            // Keep the framework-provided spec and let Android attach the autofill click action.
            val maximum = suggestion.info.inlinePresentationSpec.maxSize
            suggestion.inflate(this, Size(minOf(maximum.width, dp(280)), minOf(maximum.height, dp(44))), mainExecutor) { content ->
                if (generation == inlineGeneration && inlineRow === row && content != null) {
                    row.addView(content)
                    strip.visibility = View.VISIBLE
                }
            }
        }
        return true
    }

    override fun onCreate() {
        super.onCreate()
        LoginFocusService.onPageChanged = {
            expiry.post { if (isInputViewShown) refreshVaultUi() }
        }
        KeyboardUnlock.onClosed = { pkg -> unlockedOver = pkg; comeBack.start() }
        KeyboardUnlock.onApproved = {
            refreshVaultUi()
            expiry.removeCallbacks(refreshVisibleVault)
            expiry.post(refreshVisibleVault)
        }
    }

    private val refreshVisibleVault = Runnable {
        if (isInputViewShown) refreshVaultUi()
    }

    private fun editorTarget(profile: String, editor: EditorInfo?): Target? {
        val pkg = editor?.packageName ?: return null
        val uid = currentInputBinding?.uid ?: -1
        if (pkg == packageName) return null
        return Target(pkg, uid, editor.fieldId, editor.inputType, profile)
    }

    private fun refreshVaultUi(editor: EditorInfo? = currentInputEditorInfo) {
        if (!::panel.isInitialized) return
        val vault = NativeVault(this)
        val profile = vault.profile
        val previous = target
        if (accountDialogOpen) return
        val focused = profile?.let { editorTarget(it, editor) }
        // The biometric activity can still own focus when the approval callback runs.
        val active = focused ?: previous?.takeIf {
            KeyboardUnlock.approved && it.profile == profile &&
                (editor?.packageName == null || editor.packageName == packageName || editor.packageName == it.pkg)
        }
        if (active == null) {
            accounts = emptyList()
            selected = null
        } else {
            val records = runCatching { FillVault.rows(this, vault) }.getOrNull()
            if (records != null && vault.profile == active.profile) {
                val pending = pendingAccountTarget
                val restoredId = pendingAccountId?.takeIf { pending != null && pending.pkg == active.pkg &&
                    pending.uid == active.uid && pending.profile == active.profile }
                val selectedId = restoredId ?: choice.id?.takeIf { choice.profile == active.profile } ?: selected?.optString("id")?.takeIf {
                    previous != null && previous.pkg == active.pkg && previous.uid == active.uid && previous.profile == active.profile
                }
                updateAccounts(vault, active, records, selectedId)
                pendingAccountId = null
                pendingAccountTarget = null
                if (focused != null && currentInputConnection != null && KeyboardUnlock.approved) {
                    KeyboardUnlock.clear()
                }
            } else {
                accounts = emptyList()
                selected = null
            }
        }
        render()
    }

    override fun onWindowShown() {
        super.onWindowShown()
        refreshVaultUi()
        expiry.removeCallbacks(refreshVisibleVault)
        expiry.post(refreshVisibleVault)
        expiry.post(resumeSearchFill)
    }

    override fun onStartInputView(info: EditorInfo?, restarting: Boolean) {
        super.onStartInputView(info, restarting)
        refreshVaultUi(info ?: currentInputEditorInfo)
        expiry.post(resumeSearchFill)
    }

    override fun onFinishInputView(finishingInput: Boolean) {
        if (target != null && KeyboardUnlock.token == null && !accountDialogOpen && pendingAccountId == null && searchFill == null) closePicker()
        super.onFinishInputView(finishingInput)
    }

    private fun fill(field: String, picked: Picked? = null) {
        refreshVaultUi()
        if (picked != null && (selected?.optString("id") != picked.id || sessionPage != picked.page)) {
            fillError("Another page is open. Tap Search again.")
            return
        }
        val vault = NativeVault(this)
        if (!FillVault.isUnlocked(this, vault.profile)) { fillError("Vault is locked. Tap Unlock first."); return }
        // Nothing is chosen on a web page inside an app, so each button starts with the search.
        if (webTarget != null) { showAccountPicker(field.takeIf { it != "all" }); return }
        val chosen = selected ?: run { fillError("No account selected. Tap Search."); return }
        val question = if (picked == null) question(chosen) else null // The search asks before it closes.
        if (question != null) {
            val from = target ?: return
            val password = passwordEditor(currentInputEditorInfo)
            accountDialogOpen = true
            ask(question, from) { pick(chosen, from, password); searchFill?.field = field }.setOnDismissListener { searchClosed() }
            return
        }
        val record = FillVault.complete(this, vault.profile, chosen) ?: run { fillError("This account could not be opened."); return }
        val active = vault.profile?.let { editorTarget(it, currentInputEditorInfo) }
            ?: run { fillError("No active input editor. Tap the website field again."); return }
        target = active
        val value = when (field) {
            "all", "both" -> record.optString("username")
            "otp" -> totp(record.optString("totp"))
            else -> record.optString(field)
        }
        if (!FillVault.isUnlocked(this, active.profile)) { openVault(); return }
        if (value.isNullOrEmpty()) { fillError("The selected account has no value for this field."); return }
        if (field == "username" &&
            LoginFocusService.active?.fillFocused(active.pkg, value) == true) {
            returnAfterFill()
            return
        }
        if ((field == "all" || field == "both" && record.optString("password").isNotEmpty()) &&
            LoginFocusService.active?.fillBoth(active.pkg, record.optString("username"),
                record.optString("password"), expectedHost = sessionHost) { returnAfterFill() } == true) {
            closePicker()
            return
        }
        if (field == "both") { fill("username", picked); return } // The page shows only one of them.
        if (field == "all" && keyboardPasswordField(active.type)) { fillError("Tap the username field first, or use Pass."); return }
        val password = if (field == "all") record.optString("password") else null
        val verifiedBrowser = isVerifiedBrowser(active.pkg, signer(active.pkg))
        val initialHost = sessionHost
        insertText(active, value, passwordField = field == "password") {
            if (password == null) { returnAfterFill(); return@insertText }
            if (currentInputConnection?.performEditorAction(EditorInfo.IME_ACTION_NEXT) != true)
                sendDownUpKeyEvents(KeyEvent.KEYCODE_TAB)
            delayedFill?.let(expiry::removeCallbacks)
            val fillNext = Runnable {
                delayedFill = null
                val next = currentInputEditorInfo
                val sameHost = !verifiedBrowser || (initialHost != null &&
                    LoginFocusService.active?.browserHost(active.pkg)?.equals(initialHost, ignoreCase = true) == true)
                if (next?.packageName == active.pkg &&
                    currentInputBinding?.uid == active.uid && sameHost && keyboardPasswordField(next.inputType) &&
                    (verifiedBrowser || !webInput(next.inputType) && LoginFocusService.active?.let { it.inWebPage(active.pkg) == false } != false)) {
                    val nextTarget = active.copy(field = next.fieldId, type = next.inputType)
                    insertText(nextTarget, password) { returnAfterFill() }
                }
            }
            delayedFill = fillNext
            expiry.postDelayed(fillNext, 150)
        }
    }

    /** Writes one value where the owner just picked it, and keeps nothing: nobody knows which window or website this is. */
    private fun fillOnce(id: String, field: String) {
        val vault = NativeVault(this)
        val record = accounts.firstOrNull { it.optString("id") == id }?.let { FillVault.complete(this, vault.profile, it) }
            ?: run { fillError("This account could not be opened."); return }
        val active = vault.profile?.let { editorTarget(it, currentInputEditorInfo) } ?: return
        val value = if (field == "otp") totp(record.optString("totp")) else record.optString(field)
        if (value.isNullOrEmpty()) { fillError("The selected account has no value for this field."); return }
        insertText(active, value, passwordField = field == "password") { returnAfterFill() }
    }

    private fun fillError(message: String) {
        android.widget.Toast.makeText(this, message, android.widget.Toast.LENGTH_SHORT).show()
    }

    private fun insertText(active: Target, value: String, passwordField: Boolean = false, complete: () -> Unit) {
        val generation = ++insertionGeneration
        fun valid() = generation == insertionGeneration && atTarget(active) &&
            NativeVault(this).profile == active.profile && FillVault.isUnlocked(this, active.profile) && !accountDialogOpen
        // Two windows of a browser can have the same field, so a later step looks at the page again.
        val page = sessionPage
        fun samePage() = page?.detected != true ||
            LoginFocusService.active?.pageInUse(active.pkg)?.let { it.window == page.window && it.site == page.site } == true
        if (!valid()) { fillError("Input focus changed. Tap the website field again."); return }
        val connection = currentInputConnection
        if (connection == null) {
            val deadline = SystemClock.uptimeMillis() + 600
            val retry = object : Runnable {
                override fun run() {
                    if (!valid() || !samePage()) { fillError("Input focus changed during filling."); return }
                    if (SystemClock.uptimeMillis() >= deadline) { fillError("No InputConnection. Tap the website field again."); return }
                    if (currentInputConnection != null) insertText(active, value, passwordField, complete)
                    else expiry.postDelayed(this, 30)
                }
            }
            expiry.postDelayed(retry, 30)
            return
        }
        val accepted = runCatching {
            connection.beginBatchEdit()
            try {
                connection.finishComposingText()
                connection.commitText(value, 1)
            } finally { connection.endBatchEdit() }
        }.getOrDefault(false)
        // A successful commit cannot be verified reliably on password fields. Never repeat it.
        if (accepted) { complete(); return }
        if (passwordField && valid() && LoginFocusService.active?.fillFocused(active.pkg, value, requirePassword = true) == true) {
            complete()
            return
        }
        var offset = 0
        val fallback = object : Runnable {
            override fun run() {
                if (!valid() || !samePage()) { fillError("Input focus changed during filling."); return }
                val input = currentInputConnection ?: run { fillError("No InputConnection."); return }
                if (offset >= value.length) { complete(); return }
                val end = offset + Character.charCount(value.codePointAt(offset))
                val part = value.substring(offset, end)
                val sent = runCatching {
                    input.beginBatchEdit()
                    try { input.finishComposingText(); input.commitText(part, 1) }
                    finally { input.endBatchEdit() }
                }.getOrDefault(false)
                if (!sent) {
                    // Key events are a last resort only after the editor rejects commitText.
                    val events = android.view.KeyCharacterMap.load(android.view.KeyCharacterMap.VIRTUAL_KEYBOARD)
                        .getEvents(part.toCharArray()) ?: run { fillError("Editor rejected commitText and key conversion."); return }
                    if (!events.all { input.sendKeyEvent(it) }) { fillError("Editor rejected commitText and KeyEvent."); return }
                }
                offset = end
                expiry.postDelayed(this, 8)
            }
        }
        expiry.post(fallback)
    }

    override fun onDestroy() {
        insertionGeneration++
        searchFill = null
        pendingAccountId = null
        pendingAccountTarget = null
        stopDeleteRepeat()
        expiry.removeCallbacksAndMessages(null)
        expiry.removeCallbacks(clearFill)
        expiry.removeCallbacks(refreshVisibleVault)
        KeyboardUnlock.onApproved = null
        KeyboardUnlock.onClosed = null
        LoginFocusService.onPageChanged = null
        delayedFill?.let(expiry::removeCallbacks)
        KeyboardUnlock.clear()
        super.onDestroy()
    }

    private fun passwordEditor(info: EditorInfo?): Boolean = info != null && (
        keyboardPasswordField(info.inputType, listOf(info.hintText, info.fieldName).filterNotNull().joinToString(" ")) ||
            info.packageName?.let { LoginFocusService.active?.focusedPasswordField(it) } == true)

    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()

    private fun background(color: Int) = GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(6).toFloat()
    }

    private fun keyBackground(color: Int) = android.graphics.drawable.StateListDrawable().apply {
        addState(intArrayOf(android.R.attr.state_pressed), background(Color.rgb(54, 54, 54)))
        addState(intArrayOf(), background(color))
    }

    private fun row(height: Int = ((resources.configuration.screenHeightDp - 92) / 4).coerceIn(28, 48)) = LinearLayout(this).also {
        panel.addView(it, LinearLayout.LayoutParams(-1, dp(height)))
    }

    private fun add(row: LinearLayout, view: View, weight: Float) {
        row.addView(view, LinearLayout.LayoutParams(0, -1, weight).apply {
            setMargins(dp(3), dp(5), dp(3), dp(5))
        })
    }

    private fun icon(row: LinearLayout, image: Int, label: Int, click: () -> Unit) {
        add(row, ImageButton(this).apply {
            setImageResource(image)
            contentDescription = getString(label)
            scaleType = android.widget.ImageView.ScaleType.CENTER
            setPadding(0, 0, 0, 0)
            background = keyBackground(if (row === toolbar) Color.TRANSPARENT else Color.rgb(28, 28, 28))
            setOnClickListener { click() }
        }, 1f)
    }

    private fun key(row: LinearLayout, label: String, weight: Float = 1f, function: Boolean = false, action: () -> Unit): TextView =
        TextView(this).apply {
            text = label
            textSize = if (label.length > 3) 14f else if (label.singleOrNull()?.isDigit() == true) 16f else 19f
            gravity = android.view.Gravity.CENTER
            setTextColor(Color.rgb(245, 245, 245))
            background = keyBackground(if (function) Color.rgb(28, 28, 28) else Color.rgb(38, 38, 38))
            isFocusable = false
            isFocusableInTouchMode = false
            isClickable = true
            setOnClickListener { action() }
            add(row, this, weight)
        }

    private fun returnAfterFill() {
        if (!KeyboardSwitch.returnsAfterFill(this)) return
        val editor = currentInputEditorInfo ?: return
        val connection = currentInputConnection ?: return
        val generation = insertionGeneration
        // Let the remote editor receive the commit before switching its input method.
        expiry.postDelayed({
            if (generation == insertionGeneration && editor === currentInputEditorInfo && connection === currentInputConnection) {
                leaveKeyboard(false)
            }
        }, 200)
    }

    private fun leaveKeyboard(showPicker: Boolean) {
        comeBack.stop()
        insertionGeneration++
        delayedFill?.let(expiry::removeCallbacks)
        delayedFill = null
        searchFill = null
        val pkg = currentInputEditorInfo?.packageName
        val page = pkg?.let { LoginFocusService.active?.browserPage(it) }
        if (KeyboardSwitch.leaveHirz(this, pkg, page)) return
        val switched = Build.VERSION.SDK_INT >= 28 && switchToPreviousInputMethod()
        if (!switched && showPicker) getSystemService(InputMethodManager::class.java)?.showInputMethodPicker()
    }

    private fun type(text: String) {
        if (selected != null) return
        if (searching) { query += text; render(); return }
        currentInputConnection?.commitText(text, 1)
        if (shift) { shift = false; render() }
    }

    private fun toggleLanguage() { arabic = !arabic; page = 0; shift = false; render() }

    private fun openVault(prompt: Boolean = true) {
        if (KeyboardUnlock.token != null) return
        comeBack.stop()
        val vault = NativeVault(this)
        val profile = vault.profile
        if (profile == null) {
            android.widget.Toast.makeText(this, R.string.fill_unlock_first, android.widget.Toast.LENGTH_LONG).show()
            return
        }
        val active = editorTarget(profile, currentInputEditorInfo) ?: return
        closePicker()
        target = active
        expiry.postDelayed(clearFill, 60000)
        try {
            updateAccounts(vault, active, FillVault.rows(this, vault))
            render()
        } catch (error: Exception) {
            val locked = generateSequence<Throwable>(error) { it.cause }.any { it is android.security.keystore.UserNotAuthenticatedException }
            if (!prompt || !locked) { unavailable(); return }
            val token = java.util.UUID.randomUUID().toString()
            KeyboardUnlock.token = token
            startActivity(Intent(this, KeyboardUnlockActivity::class.java).putExtra("token", token)
                .putExtra("pkg", active.pkg).putExtra("profile", active.profile).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }

    private fun updateAccounts(vault: NativeVault, active: Target, rows: org.json.JSONArray, selectedId: String? = null) {
        val records = rows.objects()
        val signature = signer(active.pkg)
        val detection = LoginFocusService.active
        val page = if (detection?.verifiedBrowserPackage(active.pkg) ?: isVerifiedBrowser(active.pkg, signature))
            detection?.readPage(active.pkg) ?: BrowserPage.OFF else null
        val pageHost = page?.host
        val onPage = if (page != null || detection == null) false else detection.inWebPage(active.pkg)
        // Without an answer it counts as a web page: better one question too many than a password for an unknown website.
        val seen = page == null && (webInput(active.type) || onPage != false)
        unsure = if (seen && onPage == null) unsure + 1 else 0
        if (unsure in 1..5) expiry.postDelayed(refreshVisibleVault, 600)
        webTarget = active.takeIf { seen }
        val host = pageHost ?: if (seen) null else packageDomain(active.pkg, resources.getStringArray(R.array.autofill_package_domains)
            .associate { it.substringBefore('=') to it.substringAfter('=') })
        val ranks = vault.index().objects().associate { row ->
            val hosts = row.optJSONArray("hosts")
            // A browser shows every website, so an account that was once saved for the browser itself must not match them all.
            val linked = page == null && !seen && signature != null && (row.optString("pkg") == active.pkg && row.optString("signature") == signature ||
                row.optJSONArray("apps")?.objects()?.any { it.optString("pkg") == active.pkg && it.optString("signature") == signature } == true)
            val matched = host != null && hosts != null && (0 until hosts.length()).any { sameSite(host, hosts.optString(it)) }
            row.getString("id") to if (linked) 0 else if (matched) 1 else 2
        }
        // A site can have both a password account and a separate passkey-only record.
        // Prefer the record that can fill a password within the same match rank.
        val withoutPassword = records.filter { row ->
            // Only a record with a passkey may have no password, and only for this site does it matter.
            val whole = if (row.has("siteKey") && (ranks[row.getString("id")] ?: 2) < 2) FillVault.complete(this, active.profile, row) else row
            whole == null || whole.has("password") && whole.optString("password").isEmpty()
        }.map { it.getString("id") }.toSet()
        accounts = rankedKeyboardAccounts(records, ranks, withoutPassword)
        matching = ranks.filterValues { it < 2 }.keys
        linked = ranks.filterValues { it == 0 }.keys
        newApp = page == null && host != null && !AutofillDomains.isConfirmedApp(this, active.profile, active.pkg, signature)
        // Another window, such as the search of this keyboard, hides the website for a moment. Then this looks once more.
        if (pageHost == null && sessionHost != null) expiry.postDelayed(refreshVisibleVault, 600)
        val preferredId = when {
            choice.id != null -> if (choice.countsOn(active.pkg, page, SystemClock.elapsedRealtime())) selectedId else null
            // In a browser without a known website, only a picked account counts.
            else -> selectedId.takeIf { pageHost == sessionHost && (page == null || pageHost != null) }
        }
        sessionHost = pageHost
        sessionPage = page
        selected = if (seen) null else accounts.firstOrNull { it.getString("id") == preferredId }
            ?: accounts.firstOrNull { (ranks[it.getString("id")] ?: 2) < 2 }
        target = active
        expiry.removeCallbacks(clearFill)
        expiry.postDelayed(clearFill, 60000)
    }

    private fun unavailable() {
        closePicker()
        android.widget.Toast.makeText(this, R.string.fill_unlock_first, android.widget.Toast.LENGTH_SHORT).show()
    }

    private fun pickerBar(row: LinearLayout) {
        val scroll = HorizontalScrollView(this)
        row.addView(scroll, LinearLayout.LayoutParams(0, -1, 1f))
        val choices = LinearLayout(this)
        scroll.addView(choices)
        fun option(label: String, badge: Int? = null, click: () -> Unit) {
            choices.addView(TextView(this).apply {
                text = label
                gravity = android.view.Gravity.CENTER
                setPadding(dp(12), 0, dp(12), 0)
                badge?.let {
                    setCompoundDrawablesRelative(requireNotNull(context.getDrawable(it)).apply { setBounds(0, 0, dp(24), dp(24)) }, null, null, null)
                    compoundDrawablePadding = dp(8)
                }
                setTextColor(Color.WHITE)
                background = keyBackground(Color.TRANSPARENT)
                setOnClickListener { click() }
            }, LinearLayout.LayoutParams(-2, dp(44)))
        }
        option("×") { closePicker() }
        val record = selected
        if (record == null) {
            option(query.ifBlank { getString(R.string.autofill_search) }) { query = ""; render() }
            accounts.filter { it.optString("title").contains(query, true) || it.optString("username").contains(query, true) }
                .forEach { account ->
                    option(listOf(account.optString("title"), account.optString("username")).filter(String::isNotBlank).joinToString(" · "), account.badge()) {
                        selected = account; searching = false; render()
                    }
                }
        } else {
            option("‹") { selected = null; searching = true; render() }
            if (record.optString("username").isNotEmpty() && record.optString("password").isNotEmpty())
                option(getString(R.string.keyboard_fill_all)) { fill("all") }
            for ((field, label) in listOf("username" to R.string.keyboard_username, "password" to R.string.keyboard_password, "totp" to R.string.keyboard_otp)) {
                if (record.optString(field).isNotEmpty()) option(getString(label)) { fill(if (field == "totp") "otp" else field) }
            }
        }
    }

    private fun compactButton(row: LinearLayout, label: String, image: Int, action: () -> Unit): TextView {
        return key(row, label, action = action).apply {
            textSize = 11f
            setSingleLine(true)
            ellipsize = android.text.TextUtils.TruncateAt.END
            setPadding(dp(2), dp(5), dp(2), dp(4))
            val glyph = getDrawable(image)?.mutate()
            glyph?.setTint(Color.rgb(245, 245, 245))
            glyph?.setBounds(0, 0, dp(20), dp(20))
            setCompoundDrawables(null, glyph, null, null)
            compoundDrawablePadding = dp(3)
        }
    }

    private fun render() {
        (inlineStrip?.parent as? android.view.ViewGroup)?.removeView(inlineStrip)
        panel.removeAllViews()
        // Without the detection the keyboard cannot know the website, and no account would match.
        if (!LoginDetectionSettings.running() && currentInputEditorInfo?.packageName?.let { it in browsers && isVerifiedBrowser(it, signer(it)) } == true)
            key(row(44), getString(R.string.keyboard_detection_off)) { LoginDetectionSettings.resume(this) }
        val top = row(66).apply { setBackgroundColor(Color.rgb(26, 26, 26)) }
        val active = target
        if (selected != null && !FillVault.isUnlocked(this, active?.profile)) {
            selected = null
            accounts = emptyList()
            choice.clear()
        }
        val record = selected
        if (record != null) {
            val name = TextView(this).apply {
                text = record.optString("title")
                setTextColor(Color.WHITE)
                gravity = android.view.Gravity.CENTER
                textSize = 11f
                setSingleLine(true)
                ellipsize = android.text.TextUtils.TruncateAt.END
            }
            name.setPadding(dp(6), 0, dp(6), 0)
            panel.addView(name, 0, LinearLayout.LayoutParams(-1, dp(24)))
        }
        for (field in listOf("all", "username", "password", "otp")) {
            val shortLabel = when (field) { "all" -> "All"; "username" -> "User"; "password" -> "Pass"; else -> "OTP" }
            val glyph = when (field) {
                "all" -> R.drawable.ic_quick_fill
                "username" -> android.R.drawable.ic_menu_myplaces
                "password" -> android.R.drawable.ic_lock_lock
                else -> android.R.drawable.ic_menu_recent_history
            }
            compactButton(top, shortLabel, glyph) { fill(field) }
        }
        val controls = row(66)
        compactButton(controls, "Keyboard", R.drawable.keyboard_switch) {
            leaveKeyboard(true)
        }
        val unlocked = FillVault.isUnlocked(this, NativeVault(this).profile)
        compactButton(controls, if (unlocked) "Search" else "Unlock",
            if (unlocked) android.R.drawable.ic_menu_search else android.R.drawable.ic_lock_lock) {
            if (!FillVault.isUnlocked(this, NativeVault(this).profile)) openVault()
            else showAccountPicker()
        }.apply {
            isLongClickable = unlocked
            if (unlocked) setOnLongClickListener {
                FillMemory.clear()
                closePicker()
                true
            }
        }
        compactButton(controls, "Delete", R.drawable.keyboard_delete) { }
            .setOnTouchListener { view, event ->
                when (event.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        stopDeleteRepeat()
                        deleteRepeated = false
                        deleteHeld = true
                        deleteHandler.postDelayed(repeatDelete, 400)
                        view.isPressed = true
                    }
                    MotionEvent.ACTION_UP -> {
                        val wasHeld = deleteHeld
                        stopDeleteRepeat()
                        view.isPressed = false
                        if (wasHeld && !deleteRepeated) sendDownUpKeyEvents(KeyEvent.KEYCODE_DEL)
                    }
                    MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_OUTSIDE -> {
                        stopDeleteRepeat()
                        view.isPressed = false
                    }
                }
                true
            }
        compactButton(controls, "Enter", R.drawable.keyboard_enter) {
            if (!sendDefaultEditorAction(true)) sendDownUpKeyEvents(KeyEvent.KEYCODE_ENTER)
        }
    }

    private fun pick(account: org.json.JSONObject, from: Target, password: Boolean) {
        val id = account.optString("id")
        searchFill = SearchFill(id, from, password, sessionPage, SystemClock.uptimeMillis() + 1800).apply { web = webTarget != null }
        if (webTarget != null) return
        pendingAccountId = id
        pendingAccountTarget = from
        selected = account
        choice.make(id, from.profile, from.pkg, sessionPage, SystemClock.elapsedRealtime())
    }

    /**
     * What the owner has to confirm before [account] is filled here: every time on a web page inside an app, and once in an app
     * that is known only by its package name. That answer is the one of autofill. A linked account needs none.
     */
    private fun question(account: org.json.JSONObject): String? = when {
        webTarget != null -> R.string.keyboard_web_page
        newApp && account.optString("id") !in linked -> R.string.fill_new_app
        else -> null
    }?.let { getString(it, account.optString("title")) }

    private fun ask(question: String, from: Target, confirmed: () -> Unit): android.app.AlertDialog {
        val name = runCatching { packageManager.getApplicationLabel(packageManager.getApplicationInfo(from.pkg, 0)).toString() }.getOrNull()
        val web = webTarget != null
        return android.app.AlertDialog.Builder(this, R.style.HirzAutofillAlert)
            .setTitle(listOfNotNull(name, from.pkg).distinct().joinToString(" · ")).setMessage(question)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(android.R.string.ok) { _, _ ->
                if (!web) AutofillDomains.confirmApp(this, from.profile, from.pkg, signer(from.pkg))
                confirmed()
            }.create().also { overKeyboard(it); it.show() }
    }

    private fun overKeyboard(dialog: android.app.AlertDialog) {
        dialog.window?.apply {
            setType(android.view.WindowManager.LayoutParams.TYPE_APPLICATION_ATTACHED_DIALOG)
            attributes = attributes.apply { token = window.window?.decorView?.windowToken }
            addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE)
        }
    }

    private fun searchClosed() {
        accountDialogOpen = false
        searchFill?.closed = SystemClock.uptimeMillis()
        // Resolve the selected ID from the vault only after the browser owns input again.
        expiry.post { refreshVaultUi(); completeSearchSelection() }
    }

    private fun showAccountPicker(field: String? = null) {
        refreshVaultUi()
        if (accounts.isEmpty()) return
        val originalTarget = target ?: return
        val originalPassword = passwordEditor(currentInputEditorInfo)
        accountDialogOpen = true
        val search = android.widget.EditText(this).apply {
            setHint(R.string.autofill_search)
            setTextColor(Color.WHITE)
            setHintTextColor(Color.LTGRAY)
            isSingleLine = true
        }
        val list = android.widget.ListView(this)
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(12), dp(12), dp(12), dp(12))
            setBackgroundColor(Color.rgb(18,18,18))
            addView(search)
            addView(list, LinearLayout.LayoutParams(-1, dp(220)))
        }
        val dialog = android.app.AlertDialog.Builder(this, R.style.HirzAutofillAlert)
            .setView(layout).setNegativeButton(android.R.string.cancel, null).create()
        fun update() {
            val visible = accounts.filter { it.optString("title").contains(search.text, true) || it.optString("username").contains(search.text, true) }
            list.adapter = object : android.widget.ArrayAdapter<String>(this, android.R.layout.simple_list_item_1,
                visible.map { it.optString("title") + " · " + it.optString("username") }) {
                override fun getView(position: Int, recycled: View?, parent: android.view.ViewGroup): View =
                    withBadge(super.getView(position, null, parent).apply { (this as TextView).setTextColor(Color.WHITE) }, visible[position].badge())
            }
            list.setOnItemClickListener { _, _, position, _ ->
                val account = visible[position]
                fun take() { pick(account, originalTarget, originalPassword); searchFill?.field = field; dialog.dismiss() }
                question(account)?.let { ask(it, originalTarget, ::take) } ?: take()
            }
        }
        search.addTextChangedListener(object : android.text.TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) { update() }
            override fun afterTextChanged(s: android.text.Editable?) {}
        })
        overKeyboard(dialog)
        dialog.setOnDismissListener { searchClosed() }
        update()
        dialog.show()
    }
}

/** A field of a web page, as a WebView gives it. Phone and number fields do not say it; for them the detection has to be on. */
internal fun webInput(inputType: Int): Boolean = inputType and InputType.TYPE_MASK_CLASS == InputType.TYPE_CLASS_TEXT &&
    inputType and InputType.TYPE_MASK_VARIATION in listOf(InputType.TYPE_TEXT_VARIATION_WEB_EDIT_TEXT,
        InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS, InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD,
        InputType.TYPE_TEXT_VARIATION_URI) // A page chooses this one with type=url. No login of an app has it.

private val keyboardPasswordLabel = Regex("""\b(?:password|passwd)\b|كلمة\s*(?:المرور|السر)""", RegexOption.IGNORE_CASE)

internal fun keyboardPasswordField(inputType: Int, label: String = ""): Boolean {
    val variation = inputType and InputType.TYPE_MASK_VARIATION
    val typed = when (inputType and InputType.TYPE_MASK_CLASS) {
        InputType.TYPE_CLASS_TEXT -> variation == InputType.TYPE_TEXT_VARIATION_PASSWORD ||
            variation == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD ||
            variation == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
        InputType.TYPE_CLASS_NUMBER -> variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD
        else -> false
    }
    return typed || keyboardPasswordLabel.containsMatchIn(label.replace('_', ' ').replace('-', ' '))
}

/**
 * What to fill after the owner picked an account in the search. Both fields only for an account of this website or app:
 * the search also lists all others, and a password must not go to another website with the same tap.
 */
internal fun searchFillField(passwordField: Boolean, matches: Boolean) =
    if (passwordField) "password" else if (matches) "both" else "username"

/**
 * True when a pick goes into the field in use although the window of the browser is unknown. The search of the keyboard lies over
 * everything, so right after it closed the owner is still in the field where they picked. [since] is the time since then, in
 * milliseconds. A page that was known gets a moment to be known again. Later the owner can be in another window.
 */
internal fun blindFill(picked: BrowserPage?, now: BrowserPage?, since: Long): Boolean {
    if (picked?.detected != true || now?.detected != true || since > 800) return false
    return if (picked.window == null) true else now.window == null && since >= 500
}

/** The account that the owner picked, and where they did: the app, the website and the window. It never counts on another website. */
internal class AccountChoice {
    var id: String? = null
        private set
    var profile: String? = null
        private set
    private var app: String? = null
    private var page: BrowserPage? = null
    private var time = 0L

    /** [page] is null in an app. */
    fun make(id: String, profile: String, app: String, page: BrowserPage?, now: Long) {
        this.id = id
        this.profile = profile
        this.app = app
        this.page = page
        time = now
    }
    fun clear() { id = null; profile = null; app = null; page = null }

    /**
     * Another website ends the choice. Where two windows show different websites, it counts only in the window where the owner
     * picked it. While nobody knows the window or its website, it waits. Two cases stay where the website is never known, each for
     * [BLIND] at most: the same window without a readable address, and a browser while the detection is off, until [leaveField].
     */
    fun countsOn(app: String, page: BrowserPage?, now: Long): Boolean {
        val picked = this.page
        if (id == null || app != this.app) return false
        if (page == null || picked == null) return page == null && picked == null
        val site = page.site
        if (site != null && site != picked.site) { clear(); return false }
        val counts = when {
            page.host != null -> true
            site != null -> page.window == picked.window
            page.detected -> page.window != null && page.window == picked.window && picked.site == null && now - time < BLIND
            else -> !picked.detected && now - time < BLIND
        }
        if (counts && site != null) this.page = page
        return counts
    }

    /** While the detection is off, the next field can be in any window and on any website. True when that ended the choice. */
    fun leaveField(): Boolean = (page?.detected == false).also { if (it) clear() }

    private companion object { const val BLIND = 60_000L }
}

internal fun rankedKeyboardAccounts(
    records: List<org.json.JSONObject>,
    ranks: Map<String, Int>,
    withoutPassword: Set<String> = records.filter { it.optString("password").isEmpty() }.map { it.getString("id") }.toSet()
): List<org.json.JSONObject> = records.sortedWith(
    compareBy<org.json.JSONObject> { ranks[it.getString("id")] ?: 2 }
        .thenBy { it.getString("id") in withoutPassword }
)
