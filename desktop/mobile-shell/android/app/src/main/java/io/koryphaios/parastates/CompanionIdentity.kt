package io.koryphaios.parastates

// The device key every Deck enrols: one AndroidKeyStore EC P-256 key for all of
// them. The Deck reads the same fingerprint off the TLS socket, so it is always
// computed here from the key, never taken from a server answer.

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import java.math.BigInteger
import java.net.Socket
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.KeyStoreException
import java.security.MessageDigest
import java.security.Principal
import java.security.PrivateKey
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.util.Calendar
import javax.net.ssl.X509KeyManager
import javax.security.auth.x500.X500Principal

internal fun sha256Hex(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

/**
 * The number this phone shows and the operator types on the Deck. Each side
 * computes it, it is never sent. The candidate id makes it differ at every
 * pairing, and whoever proposes another key from a copy of the QR code does not
 * know this one. The prefix keeps this digest distinct from any other hash of
 * the same two values. The Deck computes it the same way in TypeScript.
 */
internal fun companionDeviceCode(fingerprint: String, candidateId: String): String {
    val input = "koryphaios-companion-code-v1\n$fingerprint\n$candidateId".toByteArray(Charsets.UTF_8)
    val digest = MessageDigest.getInstance("SHA-256").digest(input)
    val value = BigInteger(1, digest.copyOf(8)).mod(BigInteger.valueOf(1_000_000))
    return value.toString().padStart(6, '0')
}

/** A TLS client key signs both raw digests and SHA-256 ones. */
internal fun keyServesTls(digests: Array<out String>, purposes: Int): Boolean =
    KeyProperties.DIGEST_NONE in digests && KeyProperties.DIGEST_SHA256 in digests &&
        purposes and KeyProperties.PURPOSE_SIGN != 0

object CompanionIdentity {
    private const val ALIAS = "parastates-companion-device"
    private const val KEYSTORE = "AndroidKeyStore"
    private const val GROUP_LENGTH = 4

    /** Null until the key was inspected once in this process. */
    private var servesTls: Boolean? = null

    /** A key keeps the parameters it was generated with, so an existing alias is inspected, never replaced. */
    @Synchronized
    private fun store(): KeyStore {
        val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        if (!store.containsAlias(ALIAS)) generate()
        val usable = servesTls ?: inspect(store).also { servesTls = it }
        if (!usable) throw KeyStoreException("the device key cannot serve as a TLS client key")
        return store
    }

    /** Deletes the key without going through [store], which refuses an unusable one. */
    @Synchronized
    fun reset() {
        KeyStore.getInstance(KEYSTORE).apply { load(null) }.deleteEntry(ALIAS)
        servesTls = null
    }

    private fun inspect(store: KeyStore): Boolean {
        val key = store.getKey(ALIAS, null) as PrivateKey
        val info = KeyFactory.getInstance(key.algorithm, KEYSTORE).getKeySpec(key, KeyInfo::class.java)
        return keyServesTls(info.digests, info.purposes)
    }

    private fun generate() {
        val now = Calendar.getInstance()
        val end = Calendar.getInstance().apply { add(Calendar.YEAR, 30) }
        KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE).apply {
            initialize(
                KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
                    .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                    // The TLS stack hashes the handshake itself and signs with NONEwithECDSA.
                    .setDigests(KeyProperties.DIGEST_NONE, KeyProperties.DIGEST_SHA256)
                    .setCertificateSubject(X500Principal("CN=Parastates companion"))
                    .setCertificateSerialNumber(BigInteger.ONE)
                    .setCertificateNotBefore(now.time)
                    .setCertificateNotAfter(end.time)
                    .build()
            )
            generateKeyPair()
        }
    }

    fun certificateChain(): Array<X509Certificate> =
        store().getCertificateChain(ALIAS).map { it as X509Certificate }.toTypedArray()

    fun privateKey(): PrivateKey = store().getKey(ALIAS, null) as PrivateKey

    /** SHA-256 of the key's SubjectPublicKeyInfo DER, lowercase hex: what the Deck computes. */
    fun fingerprint(): String = sha256Hex(certificateChain()[0].publicKey.encoded)

    /** The 16 groups of 4 the operator compares with the Deck's. */
    fun groups(fingerprint: String = fingerprint()): List<String> = fingerprint.lowercase().chunked(GROUP_LENGTH)

    /** Presents the device key whatever the server asks for; the server is the one that decides. */
    fun keyManager(): X509KeyManager = object : X509KeyManager {
        override fun chooseClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?): String = ALIAS
        override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?): Array<String> = arrayOf(ALIAS)
        override fun getCertificateChain(alias: String?): Array<X509Certificate>? = if (alias == ALIAS) certificateChain() else null
        override fun getPrivateKey(alias: String?): PrivateKey? = if (alias == ALIAS) privateKey() else null
        override fun chooseServerAlias(keyType: String?, issuers: Array<out Principal>?, socket: Socket?): String? = null
        override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? = null
    }
}
