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

    override fun openPicker() {
        val vault = NativeVault(this)
        if (vault.profile != intent.getStringExtra("profile")) { FillVault.lock(); finish(); return }
        val records = runCatching { FillVault.rows(this, vault) }.getOrElse { return unlockFirst() }
        val pkg = intent.getStringExtra("pkg").orEmpty()
        val host = intent.getStringExtra("host")
        val name = runCatching { packageManager.getApplicationLabel(packageManager.getApplicationInfo(pkg, 0)).toString() }.getOrDefault(pkg)
        val destination = listOfNotNull(name, pkg, host).distinct().joinToString(" · ")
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
        val selectedId = intent.getStringExtra("recordId")
        val all = (0 until records.length()).map { records.getJSONObject(it) }.filter { selectedId == null || it.optString("id") == selectedId }
        val index = runCatching { vault.index() }.getOrElse { org.json.JSONArray() }
        val subdomainDomains = AutofillDomains.subdomainDomains(this)
        val exactOnly = host?.let(::registrableAutofillDomain)?.let { it !in subdomainDomains } == true
        val matches = (0 until index.length()).map { index.getJSONObject(it) }.associate { row ->
            val hosts = row.optJSONArray("hosts")
            val bound = pkg.isNotEmpty() && row.optString("pkg") == pkg &&
                intent.getStringExtra("signature") == row.optString("signature") && row.optString("signature").isNotEmpty()
            val apps = row.optJSONArray("apps")
            val signature = intent.getStringExtra("signature")
            val extraBinding = signature != null && apps != null && (0 until apps.length()).any { position ->
                val app = apps.optJSONObject(position)
                app?.optString("pkg") == pkg && app?.optString("signature") == signature
            }
            val domain = host != null && hosts != null && (0 until hosts.length()).any {
                matchesAutofillHost(hosts.optString(it), host, subdomainDomains)
            }
            row.getString("id") to if (bound || extraBinding) 0 else if (domain) 1 else 2
        }
        fun render() {
            val query = search.text.toString().trim()
            val visible = all.filter { record ->
                val suggested = (matches[record.getString("id")] ?: 2) < 2
                (!exactOnly || suggested || (selectedId == null && query.isNotEmpty())) &&
                    (record.optString("title").contains(query, true) || record.optString("username").contains(query, true))
            }.sortedBy { matches[it.getString("id")] ?: 2 }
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
                val dialog = AlertDialog.Builder(this).setTitle(destination).setMessage(record.optString("title"))
                    .setNegativeButton(android.R.string.cancel, null)
                if (intent.hasExtra("unknownId")) {
                    val fields = listOf("username", "password", "otp")
                    dialog.setMessage(null).setItems(fields.toTypedArray()) { _, n -> deliver(record, fields[n]) }
                } else dialog.setPositiveButton(android.R.string.ok) { _, _ -> deliver(record, "") }
                dialog.show()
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

    private fun deliver(row: JSONObject, unknown: String) {
        val vault = NativeVault(this)
        val profile = intent.getStringExtra("profile")
        val authorized = FillVault.isOpen(profile) || FillMemory.isAuthorized(profile)
        if (profile == null || vault.profile != profile || !authorized) { finish(); return }
        val record = FillVault.complete(this, profile, row) ?: return unlockFirst()
        val dataset = Dataset.Builder(presentation())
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
        if (count > 0 && intent.getBooleanExtra("nativeApp", false) && intent.getStringExtra("signature") != null) {
            vault.stage(profile, JSONObject().put("recordId", record.getString("id")).put("pkg", intent.getStringExtra("pkg"))
                .put("signature", intent.getStringExtra("signature")))
        }
        if (count > 0) {
            val finalDataset = dataset.build()
            val result: android.os.Parcelable = if (intent.getBooleanExtra("responseAuthentication", false))
                android.service.autofill.FillResponse.Builder().addDataset(finalDataset).build() else finalDataset
            setResult(Activity.RESULT_OK, Intent().putExtra(AutofillManager.EXTRA_AUTHENTICATION_RESULT, result))
        }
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
