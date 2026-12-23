package ci.openlab.nexusrh.finance.infrastructure.persistence;

import ci.openlab.nexusrh.finance.application.accounting.port.SalesEvents;
import ci.openlab.nexusrh.finance.application.fne.port.BillingDocuments;
import ci.openlab.nexusrh.finance.domain.accounting.SalesEvent;
import ci.openlab.nexusrh.finance.domain.fne.BillingDocument;
import ci.openlab.nexusrh.finance.domain.fne.BillingTemplate;
import ci.openlab.nexusrh.finance.domain.fne.Customer;
import ci.openlab.nexusrh.finance.domain.fne.DocumentKind;
import org.springframework.jdbc.core.simple.JdbcClient;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.time.LocalDate;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

/** Lecture seule de la facturation NexusRH (schéma « platform »). */
public final class JdbcBillingDocuments implements BillingDocuments, SalesEvents {
    static final String COLUMNS = """
            i.id, i.number, i.kind, i.credit_of, i.status AS doc_status, i.amount_fcfa, i.issued_at,
            i.snapshot->>'label' AS label, i.snapshot->'buyer'->>'name' AS buyer_name,
            s.billing_ncc, s.billing_phone, s.billing_template, s.billing_email""";
    static final String FROM = " FROM platform.invoices i LEFT JOIN platform.subscriptions s ON s.tenant_id = i.tenant_id ";

    private final JdbcClient jdbc;

    public JdbcBillingDocuments(JdbcClient jdbc) { this.jdbc = jdbc; }

    static BillingDocument read(ResultSet rs) throws SQLException {
        String template = rs.getString("billing_template");
        return new BillingDocument(rs.getObject("id", UUID.class),
                "credit_note".equals(rs.getString("kind")) ? DocumentKind.CREDIT_NOTE : DocumentKind.INVOICE,
                rs.getString("number"), rs.getObject("credit_of", UUID.class), "cancelled".equals(rs.getString("doc_status")),
                new Customer(rs.getString("buyer_name"), template == null ? null : BillingTemplate.valueOf(template),
                        rs.getString("billing_ncc"), rs.getString("billing_phone"), rs.getString("billing_email")),
                rs.getString("label"), rs.getLong("amount_fcfa"));
    }

    @Override
    public Optional<BillingDocument> find(UUID id) {
        return jdbc.sql("SELECT " + COLUMNS + FROM + "WHERE i.id = :id").param("id", id).query((rs, n) -> read(rs)).optional();
    }

    @Override
    public Optional<Instant> issuedAt(UUID id) {
        return jdbc.sql("SELECT issued_at FROM platform.invoices WHERE id = :id").param("id", id)
                .query((rs, n) -> rs.getTimestamp(1).toInstant()).optional();
    }

    @Override
    public List<BillingDocument> untrackedSince(Instant activatedAt) {
        return jdbc.sql("SELECT " + COLUMNS + FROM + """
                WHERE i.issued_at >= :since AND NOT EXISTS (SELECT 1 FROM finance.fne_certification c WHERE c.document_id = i.id)
                ORDER BY i.issued_at, i.number""")
                .param("since", ReceiptColumns.timestamp(activatedAt)).query((rs, n) -> read(rs)).list();
    }

    @Override
    public List<SalesEvent> between(LocalDate from, LocalDate to) {
        // Abidjan est à l'heure UTC toute l'année : la date comptable est la date UTC.
        return jdbc.sql("""
                SELECT * FROM (
                  SELECT CASE i.kind WHEN 'credit_note' THEN 'CREDIT_NOTE' ELSE 'INVOICE' END AS type,
                         (i.issued_at AT TIME ZONE 'UTC')::date AS day, COALESCE(c.reference, i.number) AS ref,
                         i.snapshot->'buyer'->>'name' AS customer, i.amount_fcfa AS amount, i.issued_at AS seq
                    FROM platform.invoices i LEFT JOIN finance.fne_certification c ON c.document_id = i.id
                  UNION ALL
                  SELECT 'PAYMENT', p.received_on, COALESCE(c.reference, i.number), i.snapshot->'buyer'->>'name', p.amount_fcfa, p.created_at
                    FROM platform.invoice_payments p JOIN platform.invoices i ON i.id = p.invoice_id
                    LEFT JOIN finance.fne_certification c ON c.document_id = i.id
                ) e WHERE day BETWEEN :from AND :to ORDER BY day, seq, ref""")
                .param("from", from).param("to", to)
                .query((rs, n) -> new SalesEvent(SalesEvent.Type.valueOf(rs.getString("type")), rs.getObject("day", LocalDate.class),
                        rs.getString("ref"), rs.getString("customer"), rs.getLong("amount"))).list();
    }
}
