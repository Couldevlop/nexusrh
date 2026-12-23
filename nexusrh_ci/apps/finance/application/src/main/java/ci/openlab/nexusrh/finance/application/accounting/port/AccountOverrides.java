package ci.openlab.nexusrh.finance.application.accounting.port;

import ci.openlab.nexusrh.finance.domain.accounting.AccountKey;

import java.util.Map;

public interface AccountOverrides {
    Map<AccountKey, String> find(String scope);

    void replace(String scope, Map<AccountKey, String> overrides);
}
