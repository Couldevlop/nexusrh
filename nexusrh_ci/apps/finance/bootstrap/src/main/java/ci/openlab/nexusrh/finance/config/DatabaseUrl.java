package ci.openlab.nexusrh.finance.config;

import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;

/** Traduit DATABASE_URL (format de l'API : postgresql://utilisateur:motdepasse@hôte:port/base) pour JDBC. */
record DatabaseUrl(String jdbcUrl, String user, String password) {

    static DatabaseUrl parse(String raw) {
        if (raw == null || !raw.matches("postgres(ql)?://.+")) throw new IllegalStateException("DATABASE_URL absente ou invalide");
        String rest = raw.substring(raw.indexOf("://") + 3);
        // Dernier « @ » : un mot de passe peut en contenir un.
        int at = rest.lastIndexOf('@');
        String[] login = (at < 0 ? "" : rest.substring(0, at)).split(":", 2);
        String target = rest.substring(at + 1);
        int q = target.indexOf('?');
        String ssl = "";
        if (q >= 0) {
            for (String pair : target.substring(q + 1).split("&")) {
                if (pair.startsWith("sslmode=")) ssl = pair.endsWith("no-verify") ? "?sslmode=require" : "?" + pair;
            }
            target = target.substring(0, q);
        }
        return new DatabaseUrl("jdbc:postgresql://" + target + ssl, decode(login[0]), login.length > 1 ? decode(login[1]) : "");
    }

    private static String decode(String v) {
        try {
            return URLDecoder.decode(v.replace("+", "%2B"), StandardCharsets.UTF_8);
        } catch (IllegalArgumentException e) {
            return v;
        }
    }

    @Override
    public String toString() { return jdbcUrl; }
}
