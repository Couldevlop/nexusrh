package ci.openlab.nexusrh.finance.application.fne;

import ci.openlab.nexusrh.finance.application.ApplicationException;
import ci.openlab.nexusrh.finance.application.fne.port.PlatformStore;
import ci.openlab.nexusrh.finance.domain.fne.Environment;
import ci.openlab.nexusrh.finance.domain.fne.PaymentMethod;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.EnumMap;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagePlatformTest {
    private final Map<Environment, Platform> saved = new EnumMap<>(Environment.class);
    private final ManagePlatform useCase = new ManagePlatform(new PlatformStore() {
        @Override public Optional<Platform> find(Environment e) { return Optional.ofNullable(saved.get(e)); }
        @Override public void save(Platform p) { saved.put(p.environment(), p); }
        @Override public void recordStickers(Environment e, int b, boolean w) { }
    }, new UrlPolicy("http://test.local/ws", Set.of("fne.example.com")), Clock.fixed(Instant.EPOCH, ZoneOffset.UTC));

    private static ManagePlatform.Update update(String url, String key, boolean enabled) {
        return new ManagePlatform.Update(url, key == null ? null : new ApiKey(key), "Siège", "OPENLAB", PaymentMethod.TRANSFER, enabled, null);
    }

    @ParameterizedTest
    @ValueSource(strings = {"http://api.dgi.gouv.ci/ws", "https://evil.com/ws", "https://dgi.gouv.ci.evil.com", "https://u:p@api.dgi.gouv.ci",
            "https://gouv.ci@evil.com/", "file:///etc/passwd", "pas une url"})
    void refuseUneAdresseDeProductionDouteuse(String url) {
        assertThatThrownBy(() -> useCase.update(Environment.PRODUCTION, update(url, "k", false))).isInstanceOf(ApplicationException.class);
    }

    @Test
    void leTestIgnoreLadresseSaisie() {
        assertThat(useCase.update(Environment.TEST, update("https://evil.com", "k", true)).url()).isEqualTo("http://test.local/ws");
    }

    @Test
    void activationExigeUnReglageCompletEtGardeSaDate() {
        assertThatThrownBy(() -> useCase.update(Environment.PRODUCTION, update("https://api.dgi.gouv.ci/ws/", null, true)))
                .hasMessage("SETTINGS_INCOMPLETE");
        Platform p = useCase.update(Environment.PRODUCTION, update("https://api.dgi.gouv.ci/ws/", "secret", true));
        assertThat(p.url()).isEqualTo("https://api.dgi.gouv.ci/ws");
        assertThat(p.activatedAt()).isEqualTo(Instant.EPOCH);
        assertThat(p.toString()).doesNotContain("secret");
        assertThat(useCase.update(Environment.PRODUCTION, update("https://api.dgi.gouv.ci/ws", null, false)).activatedAt()).isEqualTo(Instant.EPOCH);
    }

    @Test
    void uneCleNeSuitPasUnChangementDadresse() {
        useCase.update(Environment.PRODUCTION, update("https://api.dgi.gouv.ci/ws", "secret", false));
        assertThatThrownBy(() -> useCase.update(Environment.PRODUCTION, update("https://fne.example.com", null, false)))
                .hasMessage("KEY_REQUIRED_FOR_NEW_URL");
    }
}
