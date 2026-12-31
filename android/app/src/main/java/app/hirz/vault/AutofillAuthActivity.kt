package app.hirz.vault

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.os.Bundle
import android.service.autofill.Dataset
import android.text.Editable
import android.text.TextWatcher
import android.view.WindowManager
import android.view.autofill.AutofillId
import android.view.autofill.AutofillManager
import android.view.autofill.AutofillValue
import android.widget.*
import org.json.JSONObject

class AutofillAuthActivity : FillAuthentication() {
    private fun unlockFirst() {
        Toast.makeText(this, R.string.fill_unlock_first, Toast.LENGTH_LONG).show()
        finish()
    }

    private var matches = emptyMap<String, Boolean>()
    /** What the owner chose just when the vault was locked again: the account, and the value for an unknown field. */
    private var chosen: Pair<String, String>? = null

    /** The quick tile copies a password for any app, so it always asks. */
    override fun isConfirmed(profile: String?) = !intent.getBooleanExtra("quick", false) &&
        NativeVault.activeProfile(this) == profile && FillVault.ready(this, profile)

    override fun openPicker() {
        val vault = NativeVault(this)
        if (vault.profile != intent.getStringExtra("profile")) { FillVault.lock(); finish(); return }
        val records = runCatching { FillVault.rows(this, vault) }.getOrElse { return unlockFirst() }
        val pkg = intent.getStringExtra("pkg").orEmpty()
        val host = intent.getStringExtra("host")
        val page = intent.getStringExtra("page")
        val subdomainDomains = AutofillDomains.subdomainDomains(this)
        matches = matchingLogins(runCatching { vault.index() }.getOrElse { org.json.JSONArray() }, !intent.getBooleanExtra("nativeApp", false),
            pkg, intent.getStringExtra("signature"), host, subdomainDomains, page)
        val all = (0 until records.length()).map { records.getJSONObject(it) }
        val before = chosen
        chosen = null
        val selectedId = before?.first ?: intent.getStringExtra("recordId")
        val name = runCatching { packageManager.getApplicationLabel(packageManager.getApplicationInfo(pkg, 0)).toString() }.getOrDefault(pkg)
        // The website of someone else comes first, by the part that says whose it is. A long address could hide that at its end.
        val site = page?.takeIf { host == null }?.let { registrableAutofillDomain(it) ?: it }
        val destination = listOfNotNull(site, name, pkg, host, page).distinct().joinToString(" · ")
        if (selectedId != null) {
            val record = all.firstOrNull { it.optString("id") == selectedId } ?: return unlockFirst()
            return if (before != null) deliver(record, before.second) else choose(record, destination) { finish() }
        }
        val primary = getColor(R.color.fill_primary)
        val secondary = getColor(R.color.fill_secondary)
        val padding = (16 * resources.displayMetrics.density).toInt()
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(padding, padding, padding, padding)
            isFocusableInTouchMode = true
        }
        layout.addView(TextView(this).apply {
            setText(R.string.autofill_search)
            setTextColor(primary)
            textSize = 20f
        })
        if (destination.isNotBlank()) layout.addView(TextView(this).apply {
            text = destination
            setTextColor(secondary)
        })
        val search = EditText(this).apply {
            setHint(R.string.autofill_search)
            isSingleLine = true
            setTextColor(primary)
            setHintTextColor(secondary)
        }
        layout.addView(search)
        val list = ListView(this)
        layout.addView(list)
        val exactOnly = host?.let(::registrableAutofillDomain)?.let { it !in subdomainDomains } == true
        fun rank(record: JSONObject) = when (matches[record.getString("id")]) { true -> 0; false -> 1; null -> 2 }
        fun render() {
            val query = search.text.toString().trim()
            val visible = all.filter { record ->
                (!exactOnly || rank(record) < 2 || query.isNotEmpty()) &&
                    (record.optString("title").contains(query, true) || record.optString("username").contains(query, true))
            }.sortedBy(::rank)
            list.adapter = object : ArrayAdapter<JSONObject>(this, android.R.layout.simple_list_item_2, visible) {
                override fun getView(position: Int, recycled: android.view.View?, parent: android.view.ViewGroup): android.view.View {
                    val record = requireNotNull(getItem(position))
                    val row = recycled ?: withBadge(layoutInflater.inflate(android.R.layout.simple_list_item_2, parent, false), record.badge())
                    ((row as LinearLayout).getChildAt(0) as android.widget.ImageView).setImageResource(record.badge())
                    row.findViewById<TextView>(android.R.id.text1).apply {
                        text = record.optString("title")
                        setTextColor(primary)
                    }
                    row.findViewById<TextView>(android.R.id.text2).apply {
                        text = record.optString("username")
                        setTextColor(secondary)
                        visibility = if (text.isBlank()) android.view.View.GONE else android.view.View.VISIBLE
                    }
                    return row
                }
            }
            list.setOnItemClickListener { _, _, position, _ ->
                val record = visible[position]
                if (intent.getBooleanExtra("quick", false)) {
                    AlertDialog.Builder(this).setTitle(record.optString("title"))
                        .setItems(arrayOf(getString(android.R.string.copy) + " · Username", getString(android.R.string.copy) + " · Password")) { _, choice ->
                            val chosen = FillVault.complete(this, vault.profile, record) ?: return@setItems unlockFirst()
                            val value = chosen.optString(if (choice == 0) "username" else "password")
                            if (choice == 1) {
                                runCatching { SensitiveClipboard.copy(this, value, 15_000L) }
                            } else {
                                val clip = android.content.ClipData.newPlainText("HirzPass", value)
                                clip.description.extras = android.os.PersistableBundle().apply { putBoolean("android.content.extra.IS_SENSITIVE", true) }
                                getSystemService(android.content.ClipboardManager::class.java)?.setPrimaryClip(clip)
                            }
                            finish()
                        }.show()
                    return@setOnItemClickListener
                }
                choose(record, destination) {}
            }
        }
        search.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) { render() }
            override fun afterTextChanged(s: Editable?) {}
        })
        render()
        if (all.isEmpty()) layout.addView(TextView(this).apply { setText(R.string.fill_unlock_first); setTextColor(secondary) })
        setContentView(layout)
        layout.requestFocus()
    }

    /** An app that HirzPass knows only by its package name, before the owner confirmed it. */
    private fun isNewApp() = intent.getBooleanExtra("nativeApp", false) && intent.getStringExtra("host") != null &&
        !AutofillDomains.isConfirmedApp(this, intent.getStringExtra("profile").orEmpty(), intent.getStringExtra("pkg").orEmpty(),
            intent.getStringExtra("signature"))

    /**
     * Fills [record], after a question only where one is needed: for an unknown field, for an account of something else, or once
     * for an app that is known only by its package name. An account that is linked to the signature of the app needs none.
     */
    private fun choose(record: JSONObject, destination: String, cancelled: () -> Unit) {
        val unknown = intent.hasExtra("unknownId")
        val match = matches[record.getString("id")]
        if (match != true && isNewApp()) {
            AlertDialog.Builder(this).setTitle(destination)
                .setMessage(getString(R.string.fill_new_app, record.optString("title")))
                .setNegativeButton(android.R.string.cancel) { _, _ -> cancelled() }
                .setOnCancelListener { cancelled() }
                .setPositiveButton(android.R.string.ok) { _, _ ->
                    AutofillDomains.confirmApp(this, intent.getStringExtra("profile").orEmpty(), intent.getStringExtra("pkg").orEmpty(),
                        intent.getStringExtra("signature"))
                    if (unknown) ask(record, destination, cancelled) else deliver(record, "")
                }.show()
            return
        }
        if (!unknown && match != null) return deliver(record, "")
        ask(record, destination, cancelled)
    }

    private fun ask(record: JSONObject, destination: String, cancelled: () -> Unit) {
        val unknown = intent.hasExtra("unknownId")
        val dialog = AlertDialog.Builder(this).setTitle(destination)
            .setNegativeButton(android.R.string.cancel) { _, _ -> cancelled() }
            .setOnCancelListener { cancelled() }
        if (unknown) {
            val fields = listOf("username", "password", "otp")
            dialog.setItems(arrayOf(getString(R.string.fill_username), getString(R.string.fill_password), getString(R.string.fill_code))) { _, n -> deliver(record, fields[n]) }
        } else dialog.setMessage(record.optString("title")).setPositiveButton(android.R.string.ok) { _, _ -> deliver(record, "") }
        dialog.show()
    }

    private fun deliver(row: JSONObject, unknown: String) {
        if (chosen != null) return // A second tap while the first one already asks to unlock.
        val vault = NativeVault(this)
        val profile = intent.getStringExtra("profile")
        if (profile == null || vault.profile != profile) { finish(); return }
        if (!FillVault.isOpen(profile) && !FillMemory.isAuthorized(profile)) {
            chosen = row.getString("id") to unknown
            return confirm(null)
        }
        val record = FillVault.complete(this, profile, row) ?: return unlockFirst()
        val dataset = Dataset.Builder(presentation(record.badge()).apply { setTextViewText(android.R.id.text1, record.optString("title")) })
        var count = 0
        for ((extra, field) in listOf("usernameId" to "username", "passwordId" to "password", "otpId" to "otp", "unknownId" to unknown)) {
            val id = intent.getParcelableExtra<AutofillId>(extra) ?: continue
            val value = if (field == "otp") {
                totp(record.optString("totp"))?.also { code ->
                    runCatching { SensitiveClipboard.copy(this, code, 15_000L) }
                }
            } else record.optString(field)
            if (!value.isNullOrEmpty()) { dataset.setValue(id, AutofillValue.forText(value)); count++ }
        }
        // A login for another website inside an app must not be offered in the app itself later.
        val ofTheApp = intent.getStringExtra("page") == null || intent.getStringExtra("host") != null
        if (count > 0 && ofTheApp && matches[record.getString("id")] != true && intent.getBooleanExtra("nativeApp", false) && intent.getStringExtra("signature") != null) {
            vault.stage(profile, JSONObject().put("recordId", record.getString("id")).put("pkg", intent.getStringExtra("pkg"))
                .put("signature", intent.getStringExtra("signature")))
        }
        if (count > 0) {
            val result = Intent().putExtra(AutofillManager.EXTRA_AUTHENTICATION_RESULT, dataset.build())
            // Android must not keep the login for a second tap.
            if (android.os.Build.VERSION.SDK_INT >= 31) result.putExtra(AutofillManager.EXTRA_AUTHENTICATION_RESULT_EPHEMERAL_DATASET, true)
            setResult(Activity.RESULT_OK, result)
        } else Toast.makeText(this, R.string.fill_nothing, Toast.LENGTH_LONG).show()
        finish()
    }
}

class AutofillTestActivity : Activity() {
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        val layout = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        for ((hint, type) in listOf("emailAddress" to 33, "password" to 129)) layout.addView(EditText(this).apply {
            id = android.view.View.generateViewId(); this.hint = hint; inputType = type; setAutofillHints(hint)
        })
        setContentView(layout)
    }
}
