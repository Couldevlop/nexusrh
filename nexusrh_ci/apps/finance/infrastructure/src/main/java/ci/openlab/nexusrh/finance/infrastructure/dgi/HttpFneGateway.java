package ci.openlab.nexusrh.finance.infrastructure.dgi;

import ci.openlab.nexusrh.finance.application.fne.Platform;
import ci.openlab.nexusrh.finance.application.fne.port.FneGateway;
import ci.openlab.nexusrh.finance.domain.fne.BillingDocument;
import ci.openlab.nexusrh.finance.domain.fne.Customer;
import ci.openlab.nexusrh.finance.domain.fne.FneReceipt;
import ci.openlab.nexusrh.finance.domain.fne.TaxCode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

import javax.net.ssl.SSLHandshakeException;
import java.io.IOException;
import java.io.InputStream;
import java.net.ConnectException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpConnectTimeoutException;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * API FNE de la DGI (« Procédure d'interfaçage par API », mai 2025 ; communiqué du
 * 14/09/2026). Seules les pannes survenues AVANT l'envoi sont dites « non envoyées » ;
 * tout doute après l'envoi est rendu comme un sort inconnu.
 */
public final class HttpFneGateway implements FneGateway {
    private static final Logger LOG = LoggerFactory.getLogger(HttpFneGateway.class);
    private static final JsonMapper JSON = JsonMapper.shared();
    private static final int MAX_BODY = 1 << 20;
    /** Champs d'erreur décrits par la DGI ; « errors » est observé en plus. */
    private static final Set<String> DOCUMENTED = Set.of("message", "error", "statusCode", "errors");

    private final HttpClient http;
    private final Duration timeout;

    public HttpFneGateway(Duration connectTimeout, Duration timeout) {
        this.http = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).connectTimeout(connectTimeout)
                .followRedirects(HttpClient.Redirect.NEVER).build();
        this.timeout = timeout;
    }

    @Override
    public Outcome sign(Platform p, BillingDocument d) {
        Customer c = d.customer();
        Map<String, Object> item = new LinkedHashMap<>();
        item.put("taxes", List.of(TaxCode.TEE.name()));
        item.put("reference", d.number());
        item.put("description", d.label());
        item.put("quantity", 1);
        item.put("amount", d.amountFcfa());
        item.put("measurementUnit", "abonnement");

        // Un champ facultatif sans valeur est omis : la DGI contrôle aussi les champs vides qu'on lui envoie.
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("invoiceType", "sale");
        body.put("paymentMethod", p.paymentMethod().code());
        body.put("template", c.template().name());
        body.put("isRne", false);
        if (!c.ncc().isEmpty()) body.put("clientNcc", c.ncc());
        body.put("clientCompanyName", c.name());
        body.put("clientPhone", c.phone());
        body.put("clientEmail", c.email());
        body.put("pointOfSale", p.pointOfSale());
        body.put("establishment", p.establishment());
        body.put("commercialMessage", "Facture " + d.number());
        body.put("foreignCurrency", "");
        body.put("foreignCurrencyRate", 0);
        body.put("items", List.of(item));
        return post(p, "/external/invoices/sign", body, true);
    }

    @Override
    public Outcome refund(Platform p, FneReceipt original) {
        // L'identifiant vient de la DGI : on vérifie malgré tout qu'il ne peut pas détourner l'adresse.
        if (!original.fneInvoiceId().matches("[A-Za-z0-9-]{1,80}")) return new Outcome.Refused("INVALID_FNE_ID", null);
        List<Map<String, Object>> items = original.itemIds().stream()
                .map(id -> Map.<String, Object>of("id", id, "quantity", 1)).toList();
        return post(p, "/external/invoices/" + original.fneInvoiceId() + "/refund", Map.of("items", items), false);
    }

    private Outcome post(Platform p, String path, Map<String, Object> body, boolean invoiceExpected) {
        HttpRequest request = HttpRequest.newBuilder(URI.create(p.url() + path)).timeout(timeout)
                .header("Authorization", "Bearer " + p.apiKey().value())
                .header("Content-Type", "application/json").header("Accept", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body), StandardCharsets.UTF_8)).build();
        HttpResponse<InputStream> response;
        String text;
        try {
            response = http.send(request, HttpResponse.BodyHandlers.ofInputStream());
            try (InputStream in = response.body()) {
                text = new String(in.readNBytes(MAX_BODY), StandardCharsets.UTF_8);
            }
        } catch (HttpConnectTimeoutException | ConnectException | SSLHandshakeException e) {
            LOG.warn("FNE injoignable : {}", e.toString());
            return new Outcome.NotSent("UNREACHABLE", e.getClass().getSimpleName());
        } catch (HttpTimeoutException e) {
            LOG.warn("FNE : délai de réponse dépassé");
            return new Outcome.Lost("TIMEOUT", null);
        } catch (IOException e) {
            LOG.warn("FNE : échange interrompu : {}", e.toString());
            return new Outcome.Lost("CONNECTION_LOST", e.getClass().getSimpleName());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return new Outcome.Lost("INTERRUPTED", null);
        }
        return interpret(response.statusCode(), text, invoiceExpected);
    }

    private static Outcome interpret(int status, String text, boolean invoiceExpected) {
        JsonNode json;
        try {
            json = JSON.readTree(text);
        } catch (JacksonException e) {
            json = JSON.nullNode();
        }
        if (status != 200 && status != 201) LOG.warn("FNE : réponse {} de la DGI, motif visible à l'écran FNE", status);
        return switch (status) {
            case 200, 201 -> accepted(json, invoiceExpected);
            case 400, 404, 405, 413, 415, 422 -> new Outcome.Refused("HTTP_" + status, message(json));
            case 401, 403 -> new Outcome.Unauthorized(message(json));
            case 429 -> new Outcome.NotSent("HTTP_429", null);
            default -> new Outcome.Lost("HTTP_" + status, message(json));
        };
    }

    private static Outcome accepted(JsonNode json, boolean invoiceExpected) {
        String reference = text(json.path("reference"));
        String token = text(json.path("token"));
        if (reference == null || token == null) return new Outcome.Lost("UNREADABLE_RESPONSE", null);
        // Trace de secours si l'enregistrement en base échouait juste après.
        LOG.info("Pièce certifiée par la DGI : {}", reference);
        JsonNode invoice = json.path("invoice");
        List<String> items = new ArrayList<>();
        for (JsonNode item : invoice.path("items")) {
            String id = text(item.path("id"));
            if (id != null) items.add(id);
        }
        Long amount = invoiceExpected && invoice.path("amount").isNumber() ? Math.round(invoice.path("amount").doubleValue()) : null;
        JsonNode balance = json.path("balance_sticker");
        return new Outcome.Accepted(new FneReceipt(reference, token, text(invoice.path("id")), items, amount,
                balance.isNumber() ? (int) Math.round(balance.doubleValue()) : null, json.path("warning").asBoolean(false)));
    }

    private static String message(JsonNode json) {
        JsonNode raw = json.path("message");
        String m = raw.isArray() ? raw.toString() : text(raw);
        // Le motif utile (champ fautif) est dans « errors » ; « message » reste souvent générique.
        JsonNode errors = json.path("errors");
        String details = errors.isContainer() ? (errors.isEmpty() ? null : errors.toString()) : text(errors);
        // Format non documenté : mieux vaut montrer la réponse entière qu'un motif inexploitable.
        if (details == null && json.isObject() && !DOCUMENTED.containsAll(json.propertyNames())) return cut(json.toString());
        String all = m == null ? details : details == null ? m : m + " : " + details;
        return all == null ? null : cut(all);
    }

    private static String cut(String s) { return s.substring(0, Math.min(s.length(), 1000)); }

    private static String text(JsonNode n) {
        if (n.isNumber()) return n.toString();
        return n.isString() && !n.stringValue().isBlank() ? n.stringValue() : null;
    }
}
