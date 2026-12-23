package ci.openlab.nexusrh.finance.infrastructure.persistence;

import ci.openlab.nexusrh.finance.application.fne.port.Alerts;
import org.springframework.jdbc.core.simple.JdbcClient;

import java.util.Locale;

/** Seule écriture de ce service hors de son schéma : les alertes de facturation du super_admin. */
public final class JdbcAlerts implements Alerts {
    private final JdbcClient jdbc;

    public JdbcAlerts(JdbcClient jdbc) { this.jdbc = jdbc; }

    @Override
    public void raise(Kind kind, String message) {
        jdbc.sql("""
                INSERT INTO platform.billing_alerts (kind, message)
                SELECT :kind::varchar, :message::text WHERE NOT EXISTS (
                  SELECT 1 FROM platform.billing_alerts WHERE kind = :kind AND message = :message AND resolved_at IS NULL)""")
                .param("kind", kind.name().toLowerCase(Locale.ROOT)).param("message", message).update();
    }
}
