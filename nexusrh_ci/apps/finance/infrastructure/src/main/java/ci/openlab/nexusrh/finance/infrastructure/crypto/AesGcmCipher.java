package ci.openlab.nexusrh.finance.infrastructure.crypto;

import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;

/**
 * Même format que packages/shared/src/crypto.ts (AES-256-GCM, « iv:tag:données »
 * en hexadécimal), pour que la rotation des clés traite aussi ce service.
 * La clé précédente sert seulement à relire.
 */
public final class AesGcmCipher {
    private static final HexFormat HEX = HexFormat.of();
    private static final int TAG_BYTES = 16;

    private final SecureRandom random = new SecureRandom();
    /** Clé courante d'abord, puis la précédente si elle existe. */
    private final List<byte[]> keys = new ArrayList<>();

    public AesGcmCipher(String currentHex, String previousHex) {
        keys.add(parse(currentHex));
        if (previousHex != null && !previousHex.isBlank()) keys.add(parse(previousHex));
    }

    private static byte[] parse(String hex) {
        if (hex == null || !hex.strip().matches("[0-9a-fA-F]{64}")) {
            throw new IllegalStateException("ENCRYPTION_KEY absente ou invalide (64 caractères hexadécimaux attendus)");
        }
        return HEX.parseHex(hex.strip());
    }

    public String encrypt(String clear) {
        byte[] iv = new byte[12];
        random.nextBytes(iv);
        try {
            byte[] out = cipher(Cipher.ENCRYPT_MODE, keys.getFirst(), iv).doFinal(clear.getBytes(StandardCharsets.UTF_8));
            int split = out.length - TAG_BYTES;
            return HEX.formatHex(iv) + ":" + HEX.formatHex(out, split, out.length) + ":" + HEX.formatHex(out, 0, split);
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("chiffrement impossible", e);
        }
    }

    public String decrypt(String stored) {
        String[] parts = stored.split(":", -1);
        if (parts.length != 3) throw new IllegalStateException("valeur chiffrée illisible");
        byte[] iv = HEX.parseHex(parts[0]);
        byte[] data = HEX.parseHex(parts[2] + parts[1]);
        GeneralSecurityException last = null;
        for (byte[] key : keys) {
            try {
                return new String(cipher(Cipher.DECRYPT_MODE, key, iv).doFinal(data), StandardCharsets.UTF_8);
            } catch (GeneralSecurityException e) {
                last = e;
            }
        }
        throw new IllegalStateException("déchiffrement impossible avec les clés connues", last);
    }

    /** Jetons internes acceptés, dérivés des clés : l'API et le worker calculent le même, sans secret de plus. */
    public List<String> derivedTokens(String purpose) {
        return keys.stream().map(key -> {
            try {
                Mac mac = Mac.getInstance("HmacSHA256");
                mac.init(new SecretKeySpec(key, "HmacSHA256"));
                return HEX.formatHex(mac.doFinal(purpose.getBytes(StandardCharsets.UTF_8)));
            } catch (GeneralSecurityException e) {
                throw new IllegalStateException(e);
            }
        }).toList();
    }

    private static Cipher cipher(int mode, byte[] key, byte[] iv) throws GeneralSecurityException {
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(mode, new SecretKeySpec(key, "AES"), new GCMParameterSpec(TAG_BYTES * 8, iv));
        return c;
    }
}
