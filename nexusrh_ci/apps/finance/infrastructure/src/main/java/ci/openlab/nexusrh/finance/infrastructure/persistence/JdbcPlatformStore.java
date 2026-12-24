package ci.openlab.nexusrh.finance.infrastructure.persistence;

import ci.openlab.nexusrh.finance.application.fne.ApiKey;
import ci.openlab.nexusrh.finance.application.fne.Platform;
import ci.openlab.nexusrh.finance.application.fne.port.PlatformStore;
import ci.openlab.nexusrh.finance.domain.fne.Environment;
import ci.openlab.nexusrh.finance.domain.fne.PaymentMethod;
import ci.openlab.nexusrh.finance.infrastructure.crypto.AesGcmCipher;
import org.springframework.jdbc.core.simple.JdbcClient;

import java.sql.Types;
import java.util.Optional;

public final class JdbcPlatformStore implements PlatformStore {
    private final JdbcClient jdbc;
    private final AesGcmCipher cipher;

    public JdbcPlatformStore(JdbcClient jdbc, AesGcmCipher cipher) {
        this.jdbc = jdbc;
        this.cipher = cipher;
    }

    @Override
    public Optional<Platform> find(Environment env) {
        return jdbc.sql("SELECT * FROM finance.fne_platform WHERE environment = :env").param("env", env.name())
                .query((rs, n) -> {
                    String key = rs.getString("api_key_enc");
                    return new Platform(env, rs.getString("url"), key == null ? null : new ApiKey(cipher.decrypt(key)),
                            rs.getString("point_of_sale"), rs.getString("establishment"),
                            PaymentMethod.valueOf(rs.getString("payment_method")), rs.getBoolean("enabled"),
                            ReceiptColumns.instant(rs, "activated_at"), rs.getObject("sticker_balance", Integer.class),
                            rs.getBoolean("sticker_warning"), rs.getString("test_ncc"));
                }).optional();
    }

    @Override
    public void save(Platform p) {
        jdbc.sql("""
                INSERT INTO finance.fne_platform (environment, url, api_key_enc, point_of_sale, establishment, payment_method, enabled, activated_at, test_ncc)
                VALUES (:env, :url, :key, :pos, :establishment, :method, :enabled, :activatedAt, :testNcc)
                ON CONFLICT (environment) DO UPDATE SET url = excluded.url, api_key_enc = excluded.api_key_enc,
                  point_of_sale = excluded.point_of_sale, establishment = excluded.establishment,
                  payment_method = excluded.payment_method, enabled = excluded.enabled,
                  activated_at = excluded.activated_at, test_ncc = excluded.test_ncc, updated_at = now()
                """)
                .param("env", p.environment().name()).param("url", p.url(), Types.VARCHAR)
                .param("key", p.apiKey() == null ? null : cipher.encrypt(p.apiKey().value()), Types.VARCHAR)
                .param("pos", p.pointOfSale(), Types.VARCHAR).param("establishment", p.establishment(), Types.VARCHAR)
                .param("method", p.paymentMethod().name()).param("enabled", p.enabled())
                .param("activatedAt", ReceiptColumns.timestamp(p.activatedAt()), Types.TIMESTAMP_WITH_TIMEZONE)
                .param("testNcc", p.testNcc(), Types.VARCHAR)
                .update();
    }

    @Override
    public void recordStickers(Environment env, int balance, boolean warning) {
        jdbc.sql("UPDATE finance.fne_platform SET sticker_balance = :b, sticker_warning = :w WHERE environment = :env")
                .param("b", balance).param("w", warning).param("env", env.name()).update();
    }
}
