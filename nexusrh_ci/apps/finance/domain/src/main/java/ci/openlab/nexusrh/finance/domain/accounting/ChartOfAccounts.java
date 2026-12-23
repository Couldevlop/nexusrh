package ci.openlab.nexusrh.finance.domain.accounting;

import java.util.EnumMap;
import java.util.Map;
import java.util.regex.Pattern;

/** Plan retenu : défauts SYSCOHADA, remplacés par les numéros de l'entreprise. */
public final class ChartOfAccounts {
    private static final Pattern ACCOUNT = Pattern.compile("[1-8]\\d{1,11}");

    private final Map<AccountKey, String> overrides = new EnumMap<>(AccountKey.class);

    public ChartOfAccounts(Map<AccountKey, String> overrides) {
        overrides.forEach((k, v) -> {
            if (!isValid(v)) throw new IllegalArgumentException("compte invalide : " + k);
            this.overrides.put(k, v);
        });
    }

    public static ChartOfAccounts standard() { return new ChartOfAccounts(Map.of()); }

    public static boolean isValid(String account) { return account != null && ACCOUNT.matcher(account).matches(); }

    public String account(AccountKey key) { return overrides.getOrDefault(key, key.defaultAccount()); }
}
