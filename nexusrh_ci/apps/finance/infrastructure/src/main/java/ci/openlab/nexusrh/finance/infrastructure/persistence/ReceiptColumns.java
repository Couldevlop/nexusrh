package ci.openlab.nexusrh.finance.infrastructure.persistence;

import ci.openlab.nexusrh.finance.domain.fne.FneReceipt;
import org.springframework.jdbc.core.simple.JdbcClient.StatementSpec;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.json.JsonMapper;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.sql.Types;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.List;

/** Colonnes de reçu FNE, communes aux certifications et aux spécimens. */
final class ReceiptColumns {
    static final String NAMES = "reference, verification_url, fne_invoice_id, fne_item_ids, certified_amount, sticker_balance, sticker_warning";
    static final String VALUES = ":reference, :verificationUrl, :fneInvoiceId, :fneItemIds::jsonb, :certifiedAmount, :stickerBalance, :stickerWarning";

    private static final JsonMapper JSON = JsonMapper.shared();
    private static final TypeReference<List<String>> STRINGS = new TypeReference<>() { };

    private ReceiptColumns() { }

    static StatementSpec bind(StatementSpec spec, FneReceipt r) {
        return spec.param("reference", r == null ? null : r.reference(), Types.VARCHAR)
                .param("verificationUrl", r == null ? null : r.verificationUrl(), Types.VARCHAR)
                .param("fneInvoiceId", r == null ? null : r.fneInvoiceId(), Types.VARCHAR)
                .param("fneItemIds", JSON.writeValueAsString(r == null ? List.of() : r.itemIds()), Types.VARCHAR)
                .param("certifiedAmount", r == null ? null : r.certifiedAmount(), Types.BIGINT)
                .param("stickerBalance", r == null ? null : r.stickerBalance(), Types.INTEGER)
                .param("stickerWarning", r != null && r.stickerWarning(), Types.BOOLEAN);
    }

    static FneReceipt read(ResultSet rs) throws SQLException {
        String reference = rs.getString("reference");
        if (reference == null) return null;
        return new FneReceipt(reference, rs.getString("verification_url"), rs.getString("fne_invoice_id"),
                JSON.readValue(rs.getString("fne_item_ids"), STRINGS), rs.getObject("certified_amount", Long.class),
                rs.getObject("sticker_balance", Integer.class), rs.getBoolean("sticker_warning"));
    }

    static OffsetDateTime timestamp(Instant i) { return i == null ? null : i.atOffset(ZoneOffset.UTC); }

    static Instant instant(ResultSet rs, String column) throws SQLException {
        Timestamp t = rs.getTimestamp(column);
        return t == null ? null : t.toInstant();
    }
}
