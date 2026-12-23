package ci.openlab.nexusrh.finance.infrastructure.persistence;

import ci.openlab.nexusrh.finance.application.accounting.port.AccountOverrides;
import ci.openlab.nexusrh.finance.domain.accounting.AccountKey;
import org.springframework.jdbc.core.simple.JdbcClient;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.json.JsonMapper;

import java.util.Map;

public final class JdbcAccountOverrides implements AccountOverrides {
    private static final JsonMapper JSON = JsonMapper.shared();
    private static final TypeReference<Map<AccountKey, String>> TYPE = new TypeReference<>() { };

    private final JdbcClient jdbc;

    public JdbcAccountOverrides(JdbcClient jdbc) { this.jdbc = jdbc; }

    @Override
    public Map<AccountKey, String> find(String scope) {
        return jdbc.sql("SELECT accounts FROM finance.account_plan WHERE scope = :scope").param("scope", scope)
                .query((rs, n) -> JSON.readValue(rs.getString(1), TYPE)).optional().orElse(Map.of());
    }

    @Override
    public void replace(String scope, Map<AccountKey, String> overrides) {
        jdbc.sql("""
                INSERT INTO finance.account_plan (scope, accounts) VALUES (:scope, :accounts::jsonb)
                ON CONFLICT (scope) DO UPDATE SET accounts = excluded.accounts, updated_at = now()""")
                .param("scope", scope).param("accounts", JSON.writeValueAsString(overrides)).update();
    }
}
