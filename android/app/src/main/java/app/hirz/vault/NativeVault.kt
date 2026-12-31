package app.hirz.vault

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.security.keystore.UserNotAuthenticatedException
import android.util.Base64
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.security.GeneralSecurityException
import java.security.Key
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PublicKey
import java.security.spec.X509EncodedKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** Replace the snapshot atomically. The public wrapping key allows updates while the device key is locked. */
internal class NativeVault(private val context: Context) {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val store = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }

    private fun ensureIndexKey() {
        if (!store.containsAlias(INDEX_ALIAS)) {
            KeyGenerator.getInstance("AES", KEYSTORE_PROVIDER).apply {
                init(
                    KeyGenParameterSpec.Builder(
                        INDEX_ALIAS,
                        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                    )
                        .setKeySize(256)
                        .setBlockModes("GCM")
                        .setEncryptionPaddings("NoPadding")
                        .build()
                )
            }.generateKey()
        }
    }

    private fun ensureWrapKey() {
        if (!store.containsAlias(WRAP_ALIAS)) {
            KeyPairGenerator.getInstance("RSA", KEYSTORE_PROVIDER).apply {
                initialize(
                    KeyGenParameterSpec.Builder(WRAP_ALIAS, KeyProperties.PURPOSE_DECRYPT)
                        .setKeySize(2048)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_RSA_OAEP)
                        .setDigests("SHA-256", "SHA-1")
                        .setUserAuthenticationRequired(true)
                        .apply {
                            if (android.os.Build.VERSION.SDK_INT >= 30) {
                                setUserAuthenticationParameters(
                                    60,
                                    KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL,
                                )
                            } else {
                                @Suppress("DEPRECATION")
                                setUserAuthenticationValidityDurationSeconds(60)
                            }
                        }
                        .build()
                )
            }.generateKeyPair()
        }
    }

    private fun wrapPublicKey(): PublicKey =
        KeyFactory.getInstance("RSA").generatePublic(
            X509EncodedKeySpec(store.getCertificate(WRAP_ALIAS).publicKey.encoded)
        )

    @JvmOverloads
    fun replace(
        profile: String,
        index: JSONArray,
        records: JSONArray,
        account: String = "",
    ) = synchronized(queueLock) {
        FillMemory.beginSnapshot(context)
        ensureIndexKey()
        ensureWrapKey()
        val (wrapped, sealedRecords) = wrapAndSealWithPublicKey(wrapPublicKey(), records)
        val encryptedIndex = sealWithKey(store.getKey(INDEX_ALIAS, null) as SecretKey, index)
        check(
            prefs.edit()
                .putString("profile", profile)
                .putString("account", account)
                .putString("keys", encryptedIndex)
                .putString("records", sealedRecords)
                .putString("wrapped", wrapped)
                .commit()
        )
        val edit = prefs.edit()
        for (record in records.objects()) {
            val name = "passkey." + record.optString("id")
            val pending = prefs.getString(name, null) ?: continue
            val old = JSONObject(pending)
            if (old.optString("profile") == profile && record.optJSONObject("siteKey") != null) {
                edit.remove(name).remove("passkey-index." + record.getString("id"))
            }
        }
        check(edit.commit())
        // Do not cache plaintext records in FillMemory on WebView unlock without biometric authorization.
        FillMemory.clear()
        ComponentExposure.syncQuickFillTile(context)
    }

    val profile: String? get() = prefs.getString("profile", null)

    /** Returns the token of the change, for [acknowledge]. */
    fun stage(expectedProfile: String, change: JSONObject): String {
        synchronized(queueLock) {
            check(expectedProfile.isNotEmpty() && expectedProfile == profile)
            ensureWrapKey()
            val id = java.util.UUID.randomUUID().toString()
            val envelope = buildPendingEnvelope(wrapPublicKey(), expectedProfile, change)
            check(prefs.edit().putString("pending.$id", envelope.toString()).commit())
            return "pending.$id"
        }
    }

    @Throws(UserNotAuthenticatedException::class)
    fun pending(expectedProfile: String): JSONArray = synchronized(queueLock) {
        val changes = mutableListOf<JSONObject>()
        // The snapshot may be gone or belong to another vault. What waits names its own vault, so it does not depend on that.
        if (!isWaiting(context, expectedProfile)) return@synchronized JSONArray()
        val snapshot = prefs.all
        // PasskeySave put these into the vault already. Only the next snapshot takes their copies away, and nobody has to ask for them.
        val stored = snapshot.keys.filter { it.startsWith("passkey.") && owner(snapshot[it]) == expectedProfile }.filter {
            runCatching { VaultDatabase.of(context).saved("records", expectedProfile, it.removePrefix("passkey.")) }.getOrNull() != null
        }.toSet()
        if (!waits(snapshot - stored, expectedProfile)) return@synchronized JSONArray()
        FillMemory.requireAuthorization(expectedProfile)
        val privateKey = store.getKey(WRAP_ALIAS, null)
            ?: throw UserNotAuthenticatedException()
        for ((key, value) in snapshot) {
            if (!key.startsWith("pending.")) continue
            val raw = value as? String ?: continue
            val envelope = try {
                JSONObject(raw)
            } catch (_: JSONException) {
                // Reject legacy unauthenticated indexAlias-encrypted pending items instead of falling back.
                prefs.edit().remove(key).commit()
                continue
            }
            if (!isAuthenticatedPendingEnvelope(envelope, expectedProfile)) continue
            val data = try {
                unwrapAndOpenWithPrivateKey(
                    privateKey,
                    envelope.getString("wrapped"),
                    envelope.getString("data"),
                )
            } catch (error: UserNotAuthenticatedException) {
                throw error
            } catch (_: JSONException) {
                continue
            } catch (_: IllegalArgumentException) {
                continue
            } catch (_: GeneralSecurityException) {
                continue
            }
            if (data.optString(0) == expectedProfile) {
                changes += data.getJSONObject(1).put("token", key)
            }
        }
        JSONArray(changes.sortedBy { it.optLong("time") } + nativePasskeys(expectedProfile, stored).objects())
    }

    /** Whether the change of [stage] still waits. The app may have taken it over meanwhile. */
    fun waits(token: String): Boolean = prefs.contains(token)

    /** Lets autofill know a login that went into the vault without the app. The next snapshot replaces the whole index. */
    fun addToIndex(expectedProfile: String, id: String, login: JSONObject) = synchronized(queueLock) {
        val keys = prefs.getString("keys", null)
        if (profile != expectedProfile || keys == null) return@synchronized
        val key = store.getKey(INDEX_ALIAS, null) as SecretKey
        val rows = openWithKey(key, keys).objects()
        fun text(name: String) = login.opt(name) as? String ?: ""
        val row = rows.firstOrNull { it.optString("id") == id } ?: JSONObject().put("id", id)
            .put("hosts", JSONArray(listOf(text("url").removePrefix("https://")).filter { it.isNotEmpty() }))
        row.put("title", text("title")).put("login", text("username").ifEmpty { null })
        login.optJSONArray("androidApps")?.let { apps ->
            row.put("apps", JSONArray(apps.objects().map { JSONObject().put("pkg", it.opt("pkg")).put("signature", it.opt("signature")) }))
                .put("pkg", login.opt("androidPackage")).put("signature", login.opt("androidSigner"))
        }
        check(prefs.edit().putString("keys", sealWithKey(key, JSONArray(rows.filter { it !== row } + row))).commit())
    }

    // Native-created passkeys remain durable until the normal vault bridge commits them. [id] is also the id of the record.
    fun savePasskey(expectedProfile: String, account: JSONObject, id: String = newId()): String = synchronized(queueLock) {
        check(profile == expectedProfile)
        ensureIndexKey()
        ensureWrapKey()
        val (wrapped, sealed) = wrapAndSealWithPublicKey(wrapPublicKey(), JSONArray().put(account))
        val data = JSONObject()
            .put("profile", expectedProfile)
            .put("id", id)
            .put("wrapped", wrapped)
            .put("data", sealed)
        val publicRow = JSONObject()
            .put("id", id)
            .put("title", account.getString("title"))
            .put(
                "siteKey",
                JSONObject()
                    .put("rp", account.getJSONObject("siteKey").getString("rp"))
                    .put("id", account.getJSONObject("siteKey").getString("id"))
                    .put("createdAt", account.getJSONObject("siteKey").optLong("createdAt"))
            )
        check(
            prefs.edit()
                .putString("passkey.$id", data.toString())
                .putString(
                    "passkey-index.$id",
                    sealWithKey(
                        store.getKey(INDEX_ALIAS, null) as SecretKey,
                        JSONArray().put(expectedProfile).put(publicRow),
                    )
                )
                .commit()
        )
        id
    }

    /** The secure hardware opens this key only within a minute after a strong fingerprint or the screen lock. */
    fun ownerConfirmed(): Boolean = runCatching {
        Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding").init(Cipher.DECRYPT_MODE, store.getKey(WRAP_ALIAS, null), oaep)
    }.isSuccess

    /** Saves a new passkey and proves that it can be read again. If not, nothing stays behind. */
    fun keepPasskey(expectedProfile: String, account: JSONObject, id: String = newId()): String = synchronized(queueLock) {
        savePasskey(expectedProfile, account, id)
        try {
            check(passkey(id, expectedProfile).getString("id") == account.getJSONObject("siteKey").getString("id"))
        } catch (error: Exception) {
            prefs.edit().remove("passkey.$id").remove("passkey-index.$id").commit()
            throw error
        }
        id
    }

    @Throws(UserNotAuthenticatedException::class)
    fun nativePasskeys(expectedProfile: String, except: Set<String> = emptySet()): JSONArray = synchronized(queueLock) {
        val snapshot = prefs.all - except
        if (snapshot.none { (name, value) -> name.startsWith("passkey.") && owner(value) == expectedProfile }) return@synchronized JSONArray()
        FillMemory.requireAuthorization(expectedProfile)
        val result = JSONArray()
        val privateKey = store.getKey(WRAP_ALIAS, null) ?: throw UserNotAuthenticatedException()
        for ((name, value) in snapshot) {
            if (!name.startsWith("passkey.")) continue
            if (owner(value) != expectedProfile) continue
            // One that cannot be read stays where it is and does not keep the others from the vault.
            val row = try {
                val data = JSONObject(value as String)
                val rows = unwrapAndOpenWithPrivateKey(privateKey, data.getString("wrapped"), data.getString("data"))
                JSONObject().put("token", name).put("recordId", data.getString("id")).put("account", rows.getJSONObject(0))
            } catch (error: UserNotAuthenticatedException) {
                throw error
            } catch (_: JSONException) {
                continue
            } catch (_: IllegalArgumentException) {
                continue
            } catch (_: GeneralSecurityException) {
                continue
            }
            result.put(row)
        }
        result
    }

    @Throws(UserNotAuthenticatedException::class)
    fun passkey(id: String, expectedProfile: String): JSONObject = synchronized(queueLock) {
        require(profile == expectedProfile)
        FillMemory.requireAuthorization(expectedProfile)
        nativePasskeys(expectedProfile).objects().firstOrNull { it.getString("recordId") == id }?.let {
            return@synchronized it.getJSONObject("account").getJSONObject("siteKey")
        }
        records().objects().single { it.getString("id") == id }.getJSONObject("siteKey")
    }

    fun acknowledge(token: String) = synchronized(queueLock) {
        require(token.startsWith("pending.") || token.startsWith("passkey."))
        // Keep native passkeys until the replacement snapshot contains the committed key.
        if (token.startsWith("pending.")) check(prefs.edit().remove(token).commit())
    }

    /** Names and sites of the logins, and with [waiting] also the passkeys that the vault has not taken over yet. */
    @JvmOverloads fun index(waiting: Boolean = true): JSONArray {
        val rows = prefs.getString("keys", null)?.let {
            openWithKey(store.getKey(INDEX_ALIAS, null) as SecretKey, it)
        } ?: JSONArray()
        if (!waiting) return rows
        val ids = rows.objects().map { it.getString("id") }.toSet()
        for ((name, value) in prefs.all) if (name.startsWith("passkey-index.")) {
            val row = openWithKey(store.getKey(INDEX_ALIAS, null) as SecretKey, value as String)
            if (row.getString(0) == profile && row.getJSONObject(1).getString("id") !in ids) {
                rows.put(row.getJSONObject(1))
            }
        }
        return rows
    }

    @Throws(UserNotAuthenticatedException::class)
    fun selectedCredential(
        profile: String,
        id: String,
        authorized: (JSONObject) -> Boolean,
    ): JSONObject = synchronized(queueLock) {
        val snapshot = prefs.all
        require(snapshot["profile"] == profile)
        FillMemory.requireAuthorization(profile)
        val index = openWithKey(store.getKey(INDEX_ALIAS, null) as SecretKey, snapshot["keys"] as String)
        require(authorized(index.objects().single { it.getString("id") == id }))
        records(snapshot).objects().single { it.getString("id") == id }
    }

    @Throws(UserNotAuthenticatedException::class)
    fun records(): JSONArray {
        val active = profile
        val generation = FillMemory.requireAuthorization(active)
        FillMemory.read(active)?.let { return it }
        val snapshot = prefs.all
        return records(snapshot).also {
            check(FillMemory.put(context, snapshot["profile"] as? String, it, generation))
        }
    }

    private fun records(snapshot: Map<String, *>): JSONArray {
        val wrapped = snapshot["wrapped"] as? String ?: return JSONArray()
        val privateKey = store.getKey(WRAP_ALIAS, null) ?: throw UserNotAuthenticatedException()
        return unwrapAndOpenWithPrivateKey(privateKey, wrapped, snapshot["records"] as String)
    }

    companion object {
        internal const val PREFS_NAME = "autofill-v1"
        private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val INDEX_ALIAS = "hirz.fill.index.v1"
        private const val WRAP_ALIAS = "hirz.fill.unwrap.v1"
        private val queueLock = Any()

        fun newId() = java.util.UUID.randomUUID().toString().replace("-", "")
        private val oaep = javax.crypto.spec.OAEPParameterSpec(
            "SHA-256",
            "MGF1",
            java.security.spec.MGF1ParameterSpec.SHA1,
            javax.crypto.spec.PSource.PSpecified.DEFAULT,
        )

        private fun encode(data: ByteArray): String = Base64.encodeToString(data, Base64.NO_WRAP)
        private fun decode(data: String): ByteArray = Base64.decode(data, Base64.NO_WRAP)

        private fun sealWithKey(key: SecretKey, rows: JSONArray): String {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key)
            return encode(cipher.iv + cipher.doFinal(rows.toString().toByteArray(Charsets.UTF_8)))
        }

        private fun openWithKey(key: SecretKey, data: String): JSONArray {
            val bytes = decode(data)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, 12))
            return JSONArray(String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8))
        }

        internal fun wrapAndSealWithPublicKey(publicKey: PublicKey, rows: JSONArray): Pair<String, String> {
            val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
            val rawKey = key.encoded
            return try {
                val wrap = Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding")
                wrap.init(Cipher.ENCRYPT_MODE, publicKey, oaep)
                val wrapped = encode(wrap.doFinal(rawKey))
                val sealed = sealWithKey(key, rows)
                wrapped to sealed
            } finally {
                rawKey?.fill(0)
                runCatching { key.destroy() }
            }
        }

        internal fun unwrapAndOpenWithPrivateKey(
            privateKey: Key,
            wrappedB64: String,
            dataB64: String,
        ): JSONArray {
            val cipher = Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding")
            cipher.init(Cipher.DECRYPT_MODE, privateKey, oaep)
            val key = cipher.doFinal(decode(wrappedB64))
            return try {
                openWithKey(SecretKeySpec(key, "AES"), dataB64)
            } finally {
                key.fill(0)
            }
        }

        internal fun buildPendingEnvelope(
            publicKey: PublicKey,
            expectedProfile: String,
            change: JSONObject,
        ): JSONObject {
            val (wrapped, sealed) = wrapAndSealWithPublicKey(
                publicKey,
                JSONArray().put(expectedProfile).put(change),
            )
            return JSONObject()
                .put("profile", expectedProfile)
                .put("wrapped", wrapped)
                .put("data", sealed)
        }

        internal fun isAuthenticatedPendingEnvelope(envelope: JSONObject, expectedProfile: String): Boolean =
            envelope.optString("profile") == expectedProfile &&
                envelope.optString("wrapped").isNotEmpty() &&
                envelope.optString("data").isNotEmpty()

        /** The vault that a waiting login or passkey belongs to. Its secrets stay sealed. */
        private fun owner(value: Any?): String? =
            (value as? String)?.let { runCatching { JSONObject(it) }.getOrNull() }?.optString("profile")

        /** Whether logins or passkeys saved outside the app still wait for this vault to be unlocked. */
        fun isWaiting(context: Context, profile: String): Boolean =
            profile.isNotEmpty() && waits(context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).all, profile)

        private fun waits(saved: Map<String, *>, profile: String) = saved.any { (name, value) ->
            (name.startsWith("pending.") || name.startsWith("passkey.")) && owner(value) == profile
        }

        /**
         * Forget the snapshot, so autofill offers nothing. Logins and passkeys that still wait for a vault stay:
         * they are sealed and exist nowhere else. Only [invalidateSnapshot] with `forget` deletes them.
         */
        fun clear(context: Context) = clearUnless(context) { false }

        /** Forget the snapshot unless it belongs to one of these vaults. */
        fun keepSnapshotOf(context: Context, profiles: Set<String>) = clearUnless(context) { it in profiles }

        private fun clearUnless(context: Context, keeps: (String?) -> Boolean) {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            synchronized(queueLock) {
                if (keeps(prefs.getString("profile", null))) return
                FillMemory.clear()
                val edit = prefs.edit()
                for (name in prefs.all.keys) {
                    if (listOf("pending.", "passkey.", "passkey-index.").none { name.startsWith(it) }) edit.remove(name)
                }
                check(edit.commit())
            }
            ComponentExposure.syncQuickFillTile(context)
        }

        fun activeProfile(context: Context): String? =
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getString("profile", null)

        /** Whose vault the snapshot holds. Empty for the account that was on this device first. */
        fun activeAccount(context: Context): String =
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getString("account", null).orEmpty()

        @JvmOverloads
        fun invalidateSnapshot(context: Context, profile: String, forget: Boolean = false) {
            if (profile.isEmpty()) return
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            synchronized(queueLock) {
                val active = prefs.getString("profile", null)
                val edit = prefs.edit()
                var changed = false
                if (active == profile) {
                    FillMemory.clear()
                    edit.remove("profile").remove("account").remove("keys").remove("records").remove("wrapped")
                    changed = true
                }
                if (forget) {
                    val snapshot = prefs.all
                    val indexKey by lazy {
                        runCatching {
                            val store = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
                            if (store.containsAlias(INDEX_ALIAS)) store.getKey(INDEX_ALIAS, null) as? SecretKey else null
                        }.getOrNull()
                    }
                    for ((name, value) in snapshot) {
                        val raw = value as? String ?: continue
                        when {
                            name.startsWith("passkey.") -> {
                                val parsed = runCatching { JSONObject(raw) }.getOrNull()
                                if (parsed?.optString("profile") == profile) {
                                    edit.remove(name)
                                    edit.remove("passkey-index." + name.removePrefix("passkey."))
                                    changed = true
                                }
                            }
                            name.startsWith("passkey-index.") -> {
                                val key = indexKey ?: continue
                                val row = runCatching { openWithKey(key, raw) }.getOrNull()
                                if (row?.optString(0) == profile) {
                                    edit.remove(name)
                                    changed = true
                                }
                            }
                            name.startsWith("pending.") -> {
                                val parsed = runCatching { JSONObject(raw) }.getOrNull()
                                val matches = if (parsed != null) {
                                    parsed.optString("profile") == profile
                                } else {
                                    val key = indexKey
                                    key != null && runCatching { openWithKey(key, raw).optString(0) == profile }.getOrDefault(false)
                                }
                                if (matches) {
                                    edit.remove(name)
                                    changed = true
                                }
                            }
                        }
                    }
                }
                if (changed) check(edit.commit())
            }
            ComponentExposure.syncQuickFillTile(context)
        }
    }
}
