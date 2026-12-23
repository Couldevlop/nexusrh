package ci.openlab.nexusrh.finance.infrastructure.persistence;

import ci.openlab.nexusrh.finance.application.fne.Specimen;
import ci.openlab.nexusrh.finance.application.fne.port.Specimens;
import ci.openlab.nexusrh.finance.domain.fne.BillingDocument;
import ci.openlab.nexusrh.finance.domain.fne.Customer;
import ci.openlab.nexusrh.finance.domain.fne.DocumentKind;
import org.springframework.jdbc.core.simple.JdbcClient;

import java.sql.Types;
import java.util.List;
import java.util.UUID;

public final class JdbcSpecimens implements Specimens {
    private final JdbcClient jdbc;

    public JdbcSpecimens(JdbcClient jdbc) { this.jdbc = jdbc; }

    @Override
    public void save(Specimen s) {
        BillingDocument d = s.document();
        ReceiptColumns.bind(jdbc.sql("INSERT INTO finance.fne_specimen (id, kind, number, credit_of, label, amount_fcfa, error_code, error_detail, created_at, "
                        + ReceiptColumns.NAMES + ") VALUES (:id, :kind, :number, :creditOf, :label, :amount, :code, :detail, :created, "
                        + ReceiptColumns.VALUES + ")"), s.receipt())
                .param("id", d.id()).param("kind", d.kind().name()).param("number", d.number())
                .param("creditOf", d.creditOf(), Types.OTHER).param("label", d.label()).param("amount", d.amountFcfa())
                .param("code", s.errorCode(), Types.VARCHAR).param("detail", s.errorDetail(), Types.VARCHAR)
                .param("created", ReceiptColumns.timestamp(s.createdAt())).update();
    }

    @Override
    public List<Specimen> latest(int limit) {
        return jdbc.sql("SELECT * FROM finance.fne_specimen ORDER BY created_at DESC, number LIMIT :limit").param("limit", limit)
                .query((rs, n) -> new Specimen(new BillingDocument(rs.getObject("id", UUID.class), DocumentKind.valueOf(rs.getString("kind")),
                        rs.getString("number"), rs.getObject("credit_of", UUID.class), false,
                        new Customer("CLIENT FICTIF SPECIMEN", null, null, null, null), rs.getString("label"), rs.getLong("amount_fcfa")),
                        ReceiptColumns.read(rs), rs.getString("error_code"), rs.getString("error_detail"),
                        ReceiptColumns.instant(rs, "created_at"))).list();
    }
}
