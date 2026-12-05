package app.hirz.vault

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import java.security.KeyPairGenerator
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** Replace the snapshot atomically. The public wrapping key allows updates while the device key is locked. */
internal class NativeVault(private val context: Context) {
    private val prefs = context.getSharedPreferences("autofill-v1", Context.MODE_PRIVATE)
    private val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    private val indexAlias = "hirz.fill.index.v1"
    private val wrapAlias = "hirz.fill.unwrap.v1"
    private fun encode(data: ByteArray) = Base64.encodeToString(data, Base64.NO_WRAP)
    private fun decode(data: String) = Base64.decode(data, Base64.NO_WRAP)
    private fun seal(key: SecretKey, rows: JSONArray): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        return encode(cipher.iv + cipher.doFinal(rows.toString().toByteArray()))
    }
    private fun open(key: SecretKey, data: String): JSONArray {
        val bytes = decode(data)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, 12))
        return JSONArray(String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8))
    }
    fun clear() = synchronized(queueLock) {
        FillMemory.clear()
        val edit = prefs.edit()
        for (name in prefs.all.keys) if (!name.startsWith("passkey.") && !name.startsWith("passkey-index.")) edit.remove(name)
        check(edit.commit())
    }
    fun replace(profile: String, index: JSONArray, records: JSONArray) = synchronized(queueLock) {
        val generation = FillMemory.beginSnapshot(context)
        if (!store.containsAlias(indexAlias)) {
            KeyGenerator.getInstance("AES", "AndroidKeyStore").apply {
                init(KeyGenParameterSpec.Builder(indexAlias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT).setKeySize(256)
                    .setBlockModes("GCM").setEncryptionPaddings("NoPadding").build())
            }.generateKey()
        }
        if (!store.containsAlias(wrapAlias)) {
            KeyPairGenerator.getInstance("RSA", "AndroidKeyStore").apply {
                initialize(KeyGenParameterSpec.Builder(wrapAlias, KeyProperties.PURPOSE_DECRYPT)
                    .setKeySize(2048).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_RSA_OAEP)
                    .setDigests("SHA-256", "SHA-1").setUserAuthenticationRequired(true)
                    .apply {
                        if (android.os.Build.VERSION.SDK_INT >= 30) setUserAuthenticationParameters(60,
                            KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL)
                        else setUserAuthenticationValidityDurationSeconds(60)
                    }.build())
            }.generateKeyPair()
        }
        val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        val wrap = Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding")
        wrap.init(Cipher.ENCRYPT_MODE, java.security.KeyFactory.getInstance("RSA").generatePublic(java.security.spec.X509EncodedKeySpec(store.getCertificate(wrapAlias).publicKey.encoded)), oaep)
        val encryptedIndex = seal(store.getKey(indexAlias, null) as SecretKey, index)
        check(prefs.edit().putString("profile", profile).putString("keys", encryptedIndex).putString("records", seal(key, records))
            .putString("wrapped", encode(wrap.doFinal(key.encoded))).commit())
        val edit = prefs.edit()
        for (record in records.objects()) {
            val name = "passkey." + record.optString("id")
            val pending = prefs.getString(name, null) ?: continue
            val old = org.json.JSONObject(pending)
            if (old.optString("profile") == profile && record.optJSONObject("siteKey") != null)
                edit.remove(name).remove("passkey-index." + record.getString("id"))
        }
        check(edit.commit())
        FillMemory.put(context, profile, records, generation)
    }
    val profile: String? get() = prefs.getString("profile", null)
    fun stage(expectedProfile: String, change: org.json.JSONObject) {
        synchronized(queueLock) {
            check(expectedProfile == profile)
            val id = java.util.UUID.randomUUID().toString()
            val data = seal(store.getKey(indexAlias, null) as SecretKey, JSONArray().put(expectedProfile).put(change))
            check(prefs.edit().putString("pending.$id", data).commit())
        }
    }
    fun pending(expectedProfile: String): JSONArray = synchronized(queueLock) {
        val changes = JSONArray()
        if (profile == expectedProfile) for ((key, value) in prefs.all) {
            if (!key.startsWith("pending.")) continue
            val data = open(store.getKey(indexAlias, null) as SecretKey, value as String)
            if (data.getString(0) == expectedProfile) changes.put(data.getJSONObject(1).put("token", key))
        }
        for (row in nativePasskeys().objects()) changes.put(row)
        changes
    }
    // Native-created passkeys remain durable until the normal vault bridge commits them.
    fun savePasskey(expectedProfile: String, account: org.json.JSONObject): String = synchronized(queueLock) {
        check(profile == expectedProfile)
        val id = java.util.UUID.randomUUID().toString().replace("-", "")
        val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        val wrap = Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding")
        wrap.init(Cipher.ENCRYPT_MODE, java.security.KeyFactory.getInstance("RSA").generatePublic(
            java.security.spec.X509EncodedKeySpec(store.getCertificate(wrapAlias).publicKey.encoded)), oaep)
        val data = org.json.JSONObject().put("profile", expectedProfile).put("id", id)
            .put("wrapped", encode(wrap.doFinal(key.encoded))).put("data", seal(key, JSONArray().put(account)))
        val publicRow = org.json.JSONObject().put("id", id).put("title", account.getString("title"))
            .put("siteKey", org.json.JSONObject().put("rp", account.getJSONObject("siteKey").getString("rp"))
                .put("id", account.getJSONObject("siteKey").getString("id")))
        check(prefs.edit().putString("passkey.$id", data.toString())
            .putString("passkey-index.$id", seal(store.getKey(indexAlias, null) as SecretKey, JSONArray().put(expectedProfile).put(publicRow))).commit())
        id
    }
    fun nativePasskeys(): JSONArray {
        val result = JSONArray()
        for ((name, value) in prefs.all) {
            if (!name.startsWith("passkey.")) continue
            val data = org.json.JSONObject(value as String)
            if (data.getString("profile") != profile) continue
            val cipher = Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding")
            cipher.init(Cipher.DECRYPT_MODE, store.getKey(wrapAlias, null), oaep)
            val key = cipher.doFinal(decode(data.getString("wrapped")))
            try {
                result.put(org.json.JSONObject().put("token", name).put("recordId", data.getString("id"))
                    .put("account", open(SecretKeySpec(key, "AES"), data.getString("data")).getJSONObject(0)))
            } finally { key.fill(0) }
        }
        return result
    }
    fun passkey(id: String, expectedProfile: String): org.json.JSONObject {
        require(profile == expectedProfile)
        nativePasskeys().objects().firstOrNull { it.getString("recordId") == id }?.let {
            return it.getJSONObject("account").getJSONObject("siteKey")
        }
        return records().objects().single { it.getString("id") == id }.getJSONObject("siteKey")
    }
    fun acknowledge(token: String) {
        require(token.startsWith("pending.") || token.startsWith("passkey."))
        // Keep native passkeys until the replacement snapshot contains the committed key.
        if (token.startsWith("pending.")) check(prefs.edit().remove(token).commit())
    }
    fun index(): JSONArray {
        val rows = prefs.getString("keys", null)?.let { open(store.getKey(indexAlias, null) as SecretKey, it) } ?: JSONArray()
        val ids = rows.objects().map { it.getString("id") }.toSet()
        for ((name, value) in prefs.all) if (name.startsWith("passkey-index.")) {
            val row = open(store.getKey(indexAlias, null) as SecretKey, value as String)
            if (row.getString(0) == profile && row.getJSONObject(1).getString("id") !in ids) rows.put(row.getJSONObject(1))
        }
        return rows
    }
    fun selectedCredential(profile: String, id: String, authorized: (org.json.JSONObject) -> Boolean): org.json.JSONObject {
        val snapshot = prefs.all
        require(snapshot["profile"] == profile)
        val index = open(store.getKey(indexAlias, null) as SecretKey, snapshot["keys"] as String)
        require(authorized(index.objects().single { it.getString("id") == id }))
        return records(snapshot).objects().single { it.getString("id") == id }
    }
    fun records(): JSONArray {
        FillMemory.read(profile)?.let { return it }
        val generation = FillMemory.requireAuthorization()
        val snapshot = prefs.all
        return records(snapshot).also {
            check(FillMemory.put(context, snapshot["profile"] as? String, it, generation))
        }
    }
    private fun records(snapshot: Map<String, *>): JSONArray {
        val wrapped = snapshot["wrapped"] as? String ?: return JSONArray()
        val cipher = Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding")
        cipher.init(Cipher.DECRYPT_MODE, store.getKey(wrapAlias, null), oaep)
        val key = cipher.doFinal(decode(wrapped))
        return try { open(SecretKeySpec(key, "AES"), snapshot["records"] as String) } finally { key.fill(0) }
    }
    companion object {
        private val queueLock = Any()
        fun invalidateSnapshot(context: Context, profile: String) {
            val prefs = context.getSharedPreferences("autofill-v1", Context.MODE_PRIVATE)
            synchronized(queueLock) {
                if (profile != prefs.getString("profile", null)) return
                FillMemory.clear()
                check(prefs.edit().remove("profile").remove("keys").remove("records").remove("wrapped").commit())
            }
        }
        private val oaep = javax.crypto.spec.OAEPParameterSpec("SHA-256", "MGF1",
            java.security.spec.MGF1ParameterSpec.SHA1, javax.crypto.spec.PSource.PSpecified.DEFAULT)
    }
}
