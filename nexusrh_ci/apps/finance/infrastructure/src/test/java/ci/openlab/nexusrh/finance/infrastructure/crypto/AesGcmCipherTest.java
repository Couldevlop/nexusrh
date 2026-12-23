package ci.openlab.nexusrh.finance.infrastructure.crypto;

import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class AesGcmCipherTest {
    private static final String KEY = "00".repeat(31) + "01";
    private static final String OLD = "00".repeat(31) + "02";

    @Test
    void relitCeQuEllesEcritEtAccepteLanciennecle() {
        String stored = new AesGcmCipher(OLD, null).encrypt("clé DGI");
        assertThat(stored).matches("[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+");
        assertThat(new AesGcmCipher(KEY, OLD).decrypt(stored)).isEqualTo("clé DGI");
        assertThatThrownBy(() -> new AesGcmCipher(KEY, null).decrypt(stored)).isInstanceOf(IllegalStateException.class);
    }

    /** Valeurs produites par packages/shared (Node) : finance-client.test.ts vérifie les mêmes. */
    @Test
    void memeFormatEtMemeJetonQueNode() {
        AesGcmCipher c = new AesGcmCipher(KEY, null);
        assertThat(c.decrypt("0102030405060708090a0b0c:4fdf972fe66bd823fdc92ace4cb9aeb6:b5b0ba16bf085531f80ad09b41d5")).isEqualTo("vecteur-commun");
        assertThat(c.derivedTokens("nexusrh-finance-internal-v1")).containsExactly("2d73c34bc5f46096900557ac5125b628fc024879ea8862f2d533111ad27a1805");
    }

    @Test
    void refuseDeDemarrerSansCle() {
        assertThatThrownBy(() -> new AesGcmCipher("", null)).isInstanceOf(IllegalStateException.class);
    }
}
