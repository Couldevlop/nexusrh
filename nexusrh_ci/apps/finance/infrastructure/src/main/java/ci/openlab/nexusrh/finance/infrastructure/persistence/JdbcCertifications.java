package ci.openlab.nexusrh.finance.infrastructure.persistence;

import ci.openlab.nexusrh.finance.application.fne.port.Certifications;
import ci.openlab.nexusrh.finance.domain.fne.Certification;
import ci.openlab.nexusrh.finance.domain.fne.CertificationStatus;
import org.springframework.jdbc.core.simple.JdbcClient;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Types;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

public final class JdbcCertifications implements Certifications {
    private static final String SELECT = "SELECT c.*, " + JdbcBillingDocuments.COLUMNS + JdbcBillingDocuments.FROM
            + "JOIN finance.fne_certification c ON c.document_id = i.id ";

    private final JdbcClient jdbc;

    public JdbcCertifications(JdbcClient jdbc) { this.jdbc = jdbc; }

    private static Certification read(ResultSet rs, int n) throws SQLException {
        return new Certification(JdbcBillingDocuments.read(rs), CertificationStatus.valueOf(rs.getString("status")),
                rs.getInt("attempts"), ReceiptColumns.instant(rs, "next_attempt_at"), rs.getString("error_code"),
                rs.getString("error_detail"), ReceiptColumns.read(rs), ReceiptColumns.instant(rs, "updated_at"));
    }

    @Override
    public void insertIfAbsent(Certification c) {
        jdbc.sql("""
                INSERT INTO finance.fne_certification (document_id, status, attempts, next_attempt_at, updated_at)
                VALUES (:id, :status, :attempts, :next, :updated) ON CONFLICT DO NOTHING""")
                .param("id", c.document().id()).param("status", c.status().name()).param("attempts", c.attempts())
                .param("next", ReceiptColumns.timestamp(c.nextAttemptAt())).param("updated", ReceiptColumns.timestamp(c.updatedAt()))
                .update();
    }

    @Override
    public Optional<Certification> find(UUID id) {
        return jdbc.sql(SELECT + "WHERE i.id = :id").param("id", id).query(JdbcCertifications::read).optional();
    }

    @Override
    public List<Certification> due(Instant now, int limit) {
        return jdbc.sql(SELECT + """
                WHERE c.status IN ('PENDING','BLOCKED') AND c.next_attempt_at <= :now
                ORDER BY i.issued_at, i.number LIMIT :limit""")
                .param("now", ReceiptColumns.timestamp(now)).param("limit", limit).query(JdbcCertifications::read).list();
    }

    @Override
    public List<Certification> sendingSince(Instant before) {
        return jdbc.sql(SELECT + "WHERE c.status = 'SENDING' AND c.updated_at < :before")
                .param("before", ReceiptColumns.timestamp(before)).query(JdbcCertifications::read).list();
    }

    @Override
    public List<Certification> latest(int limit) {
        return jdbc.sql(SELECT + "ORDER BY i.issued_at DESC, i.number DESC LIMIT :limit").param("limit", limit)
                .query(JdbcCertifications::read).list();
    }

    @Override
    public boolean replace(Certification before, Certification after) {
        return ReceiptColumns.bind(jdbc.sql("UPDATE finance.fne_certification SET status = :status, attempts = :attempts, "
                        + "next_attempt_at = :next, error_code = :code, error_detail = :detail, updated_at = :updated, "
                        + "(" + ReceiptColumns.NAMES + ") = (" + ReceiptColumns.VALUES + ") "
                        + "WHERE document_id = :id AND status = :oldStatus AND attempts = :oldAttempts"), after.receipt())
                .param("status", after.status().name()).param("attempts", after.attempts())
                .param("next", ReceiptColumns.timestamp(after.nextAttemptAt()), Types.TIMESTAMP_WITH_TIMEZONE)
                .param("code", after.errorCode(), Types.VARCHAR).param("detail", after.errorDetail(), Types.VARCHAR)
                .param("updated", ReceiptColumns.timestamp(after.updatedAt())).param("id", before.document().id())
                .param("oldStatus", before.status().name()).param("oldAttempts", before.attempts())
                .update() == 1;
    }
}
