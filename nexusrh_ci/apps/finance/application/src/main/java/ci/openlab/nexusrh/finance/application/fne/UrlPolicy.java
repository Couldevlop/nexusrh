package ci.openlab.nexusrh.finance.application.fne;

import ci.openlab.nexusrh.finance.application.ApplicationException;

import java.net.URI;
import java.util.Locale;
import java.util.Set;

/**
 * Adresses autorisées. La clé DGI ne part que vers l'adresse de test configurée,
 * ou en HTTPS vers un domaine officiel (.gouv.ci) ou explicitement permis.
 */
public final class UrlPolicy {
    private final String testUrl;
    private final Set<String> allowedHosts;

    public UrlPolicy(String testUrl, Set<String> allowedHosts) {
        this.testUrl = testUrl;
        this.allowedHosts = Set.copyOf(allowedHosts);
    }

    public String testUrl() { return testUrl; }

    public String production(String raw) {
        if (raw == null || raw.isBlank()) return null;
        URI uri;
        try {
            uri = URI.create(raw.strip().replaceAll("/+$", ""));
        } catch (IllegalArgumentException e) {
            throw ApplicationException.invalid("URL_INVALID");
        }
        String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
        boolean official = host.endsWith(".gouv.ci") || allowedHosts.contains(host);
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getUserInfo() != null || uri.getQuery() != null
                || uri.getFragment() != null || !official) {
            throw ApplicationException.invalid("URL_NOT_ALLOWED");
        }
        return uri.toString();
    }
}
