package ci.openlab.nexusrh.finance.infrastructure.web;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpFilter;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.List;

/**
 * Ce service n'est joignable que par l'API et le worker. Les droits des personnes
 * (super_admin, RH) sont contrôlés par l'API, seule porte d'entrée.
 */
public final class InternalTokenFilter extends HttpFilter {
    public static final String HEADER = "X-Internal-Token";
    public static final String PURPOSE = "nexusrh-finance-internal-v1";

    private final transient List<byte[]> accepted;

    public InternalTokenFilter(List<String> tokens) {
        this.accepted = tokens.stream().map(t -> t.getBytes(StandardCharsets.UTF_8)).toList();
    }

    @Override
    protected void doFilter(HttpServletRequest req, HttpServletResponse res, FilterChain chain) throws IOException, ServletException {
        String header = req.getHeader(HEADER);
        byte[] given = (header == null ? "" : header).getBytes(StandardCharsets.UTF_8);
        boolean ok = false;
        for (byte[] token : accepted) ok |= MessageDigest.isEqual(token, given);
        if (!ok) {
            res.setStatus(HttpServletResponse.SC_UNAUTHORIZED);
            return;
        }
        chain.doFilter(req, res);
    }
}
