package ci.openlab.nexusrh.finance;

import ci.openlab.nexusrh.finance.application.fne.ApiKey;
import ci.openlab.nexusrh.finance.application.fne.CertifyDocuments;
import ci.openlab.nexusrh.finance.application.fne.Platform;
import ci.openlab.nexusrh.finance.application.fne.port.PlatformStore;
import ci.openlab.nexusrh.finance.domain.fne.Environment;
import ci.openlab.nexusrh.finance.domain.fne.PaymentMethod;
import ci.openlab.nexusrh.finance.infrastructure.crypto.AesGcmCipher;
import ci.openlab.nexusrh.finance.infrastructure.web.InternalTokenFilter;
import com.sun.net.httpserver.HttpServer;
import io.zonky.test.db.postgres.embedded.EmbeddedPostgres;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;

import static org.assertj.core.api.Assertions.assertThat;

/** Service complet : vraie base PostgreSQL, vrai HTTP, fausse DGI. */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class FinanceApplicationTest {
    private static final String KEY = "00".repeat(31) + "01";
    private static final JsonMapper JSON = JsonMapper.shared();
    private static final EmbeddedPostgres DB;
    private static final HttpServer DGI;
    private static final List<String> RECEIVED = new CopyOnWriteArrayList<>();
    private static volatile String mode = "ok";

    static {
        try {
            DB = EmbeddedPostgres.builder().setLocaleConfig("locale", "C").start();
            try (var c = DB.getPostgresDatabase().getConnection(); var s = c.createStatement()) {
                s.execute("""
                        CREATE SCHEMA platform;
                        CREATE TABLE platform.subscriptions (tenant_id uuid PRIMARY KEY, billing_email varchar(255), billing_ncc varchar(20),
                          billing_phone varchar(30), billing_template varchar(3) NOT NULL DEFAULT 'B2B');
                        CREATE TABLE platform.invoices (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), number varchar(24) UNIQUE NOT NULL,
                          kind varchar(12) NOT NULL, tenant_id uuid NOT NULL, amount_fcfa int NOT NULL, status varchar(10) NOT NULL,
                          credit_of uuid, snapshot jsonb NOT NULL, issued_at timestamptz NOT NULL DEFAULT now());
                        CREATE TABLE platform.invoice_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), invoice_id uuid NOT NULL,
                          amount_fcfa int NOT NULL, received_on date NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
                        CREATE TABLE platform.billing_alerts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid, kind varchar(32) NOT NULL,
                          message text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz);""");
            }
            DGI = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            DGI.createContext("/ws", ex -> {
                String body = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
                RECEIVED.add(ex.getRequestMethod() + " " + ex.getRequestURI().getPath() + " " + ex.getRequestHeaders().getFirst("Authorization") + " " + body);
                boolean refund = ex.getRequestURI().getPath().endsWith("/refund");
                int n = RECEIVED.size();
                String answer = switch (mode) {
                    case "bad" -> "{\"message\":\"Bad Request Exception\",\"error\":\"bad_request\",\"errors\":{\"pointOfSale\":\"is not valid\"}}";
                    case "bad-unknown" -> "{\"message\":\"Bad Request Exception\",\"validation\":[\"clientNcc inconnu\"]}";
                    case "crash" -> "<html>oups</html>";
                    default -> refund ? "{\"ncc\":\"1\",\"reference\":\"A1234567A27%03d\",\"token\":\"https://dgi.test/v/a\",\"warning\":false,\"balance_sticker\":8}".formatted(n)
                            : ("{\"ncc\":\"1\",\"reference\":\"1234567A27%03d\",\"token\":\"https://dgi.test/v/f\",\"warning\":true,\"balance_sticker\":9,"
                            + "\"invoice\":{\"id\":\"e2b2-%d\",\"amount\":%s,\"items\":[{\"id\":\"it-1\"}]}}").formatted(n, n, JSON.readTree(body).path("items").path(0).path("amount"));
                };
                byte[] out = answer.getBytes(StandardCharsets.UTF_8);
                ex.sendResponseHeaders(mode.startsWith("bad") ? 400 : mode.equals("crash") ? 500 : 201, out.length);
                ex.getResponseBody().write(out);
                ex.close();
            });
            DGI.start();
        } catch (Exception e) {
            throw new ExceptionInInitializerError(e);
        }
    }

    @DynamicPropertySource
    static void properties(DynamicPropertyRegistry r) {
        r.add("finance.database-url", () -> "postgresql://postgres:postgres@localhost:" + DB.getPort() + "/postgres");
        r.add("finance.encryption-key", () -> KEY);
        r.add("finance.fne-test-url", FinanceApplicationTest::dgiUrl);
        r.add("finance.fne-sweep-interval", () -> "1h");
    }

    private static String dgiUrl() { return "http://127.0.0.1:" + DGI.getAddress().getPort() + "/ws"; }

    @AfterAll
    static void stop() throws Exception {
        DGI.stop(0);
        DB.close();
    }

    @org.springframework.beans.factory.annotation.Value("${local.server.port}") private int port;
    @Autowired private JdbcClient jdbc;
    @Autowired private PlatformStore platforms;
    @Autowired private CertifyDocuments certify;

    @BeforeEach
    void reset() {
        mode = "ok";
        RECEIVED.clear();
        jdbc.sql("TRUNCATE platform.invoices, platform.subscriptions, platform.invoice_payments, platform.billing_alerts, finance.fne_certification, finance.fne_platform, finance.fne_specimen, finance.account_plan").update();
    }

    private HttpResponse<byte[]> call(String method, String path, String body, String token) throws Exception {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path)).header("Content-Type", "application/json")
                .method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body));
        if (token != null) b.header(InternalTokenFilter.HEADER, token);
        try (HttpClient http = HttpClient.newHttpClient()) {
            return http.send(b.build(), HttpResponse.BodyHandlers.ofByteArray());
        }
    }

    private JsonNode ok(String method, String path, String body) throws Exception {
        HttpResponse<byte[]> r = call(method, path, body, new AesGcmCipher(KEY, null).derivedTokens(InternalTokenFilter.PURPOSE).getFirst());
        assertThat(r.statusCode()).as(path + " " + new String(r.body(), StandardCharsets.UTF_8)).isEqualTo(200);
        return JSON.readTree(r.body());
    }

    private String refused(String method, String path, String body) throws Exception {
        HttpResponse<byte[]> r = call(method, path, body, new AesGcmCipher(KEY, null).derivedTokens(InternalTokenFilter.PURPOSE).getFirst());
        assertThat(r.statusCode()).isBetween(400, 499);
        return new String(r.body(), StandardCharsets.UTF_8);
    }

    private UUID tenant() {
        UUID t = UUID.randomUUID();
        jdbc.sql("INSERT INTO platform.subscriptions VALUES (:t, 'compta@demo.test', '1234567A', '+225 0709080765', 'B2B')").param("t", t).update();
        return t;
    }

    private UUID document(UUID tenant, String number, String kind, String status, UUID creditOf) {
        return jdbc.sql("""
                INSERT INTO platform.invoices (number, kind, tenant_id, amount_fcfa, status, credit_of, snapshot)
                VALUES (:n, :k, :t, 900000, :s, :c, '{"label":"Abonnement annuel","buyer":{"name":"Démo SA"}}') RETURNING id""")
                .param("n", number).param("k", kind).param("t", tenant).param("s", status).param("c", creditOf, java.sql.Types.OTHER).query(UUID.class).single();
    }

    private void production() {
        platforms.save(new Platform(Environment.PRODUCTION, dgiUrl(), new ApiKey("cle-prod"), "Siège", "OPENLAB",
                PaymentMethod.TRANSFER, true, Instant.now().minusSeconds(60), null, false, null));
    }

    @Test
    void refuseToutAppelSansJetonInterne() throws Exception {
        for (String path : List.of("/internal/v1/fne/certifications", "/internal/v1/accounting/accounts/platform", "/internal//v1/fne/certifications")) {
            assertThat(call("GET", path, null, null).statusCode()).isIn(400, 401);
            assertThat(call("GET", path, null, "faux").statusCode()).isIn(400, 401);
        }
        assertThat(call("GET", "/actuator/health/readiness", null, null).statusCode()).isEqualTo(200);
        assertThat(call("GET", "/actuator/env", null, null).statusCode()).isEqualTo(404);
    }

    @Test
    void laCleEstChiffreeEtNestJamaisRendue() throws Exception {
        JsonNode p = ok("PUT", "/internal/v1/fne/platforms/TEST",
                "{\"apiKey\":\"cle-secrete\",\"pointOfSale\":\"Siège\",\"establishment\":\"OPENLAB\",\"paymentMethod\":\"TRANSFER\",\"enabled\":true}");
        assertThat(p.path("hasKey").asBoolean()).isTrue();
        assertThat(p.toString()).doesNotContain("cle-secrete");
        assertThat(jdbc.sql("SELECT api_key_enc FROM finance.fne_platform").query(String.class).single()).doesNotContain("cle-secrete");
        // Sans compte contribuable saisi, rien ne part ; mal écrit, il est refusé dès l'enregistrement.
        assertThat(refused("POST", "/internal/v1/fne/specimens", null)).contains("TEST_NCC_REQUIRED");
        assertThat(RECEIVED).isEmpty();
        String settings = "{\"pointOfSale\":\"Siège\",\"establishment\":\"OPENLAB\",\"paymentMethod\":\"TRANSFER\",\"enabled\":true,\"testNcc\":\"%s\"}";
        assertThat(refused("PUT", "/internal/v1/fne/platforms/TEST", settings.formatted("12A"))).contains("NCC_INVALID");
        assertThat(ok("PUT", "/internal/v1/fne/platforms/TEST", settings.formatted(" 7654321 b ")).path("testNcc").asString()).isEqualTo("7654321B");
        JsonNode specimens = ok("POST", "/internal/v1/fne/specimens", null);
        assertThat(specimens.size()).isEqualTo(2);
        assertThat(RECEIVED).hasSize(2);
        assertThat(RECEIVED.get(0)).startsWith("POST /ws/external/invoices/sign Bearer cle-secrete ")
                .contains("\"taxes\":[\"TVAD\"]", "\"clientCompanyName\":\"CLIENT FICTIF SPECIMEN\"", "\"clientNcc\":\"7654321B\"", "\"isRne\":false", "\"invoiceType\":\"sale\"");
        assertThat(RECEIVED.get(0)).doesNotContain("\"rne\"", "clientSellerName", "footer", "customTaxes", "discount");
        assertThat(RECEIVED.get(1)).startsWith("POST /ws/external/invoices/e2b2-1/refund Bearer cle-secrete {\"items\":[{");
        assertThat(ok("GET", "/internal/v1/fne/specimens", null).size()).isEqualTo(2);
    }

    @Test
    void certifieFactureEtAvoirPuisLesJournalise() throws Exception {
        production();
        UUID t = tenant();
        UUID inv = document(t, "NX-2027-0001", "invoice", "due", null);
        assertThat(ok("GET", "/internal/v1/fne/documents/" + inv, null).path("status").asString()).isEqualTo("PENDING");
        certify.sweep();
        certify.sweep();
        assertThat(RECEIVED).hasSize(1);
        assertThat(RECEIVED.getFirst()).contains("\"clientNcc\":\"1234567A\"", "\"clientPhone\":\"0709080765\"", "\"amount\":900000");
        JsonNode doc = ok("GET", "/internal/v1/fne/documents/" + inv, null);
        assertThat(doc.path("status").asString()).isEqualTo("CERTIFIED");
        String reference = doc.path("reference").asString();
        assertThat(jdbc.sql("SELECT kind FROM platform.billing_alerts").query(String.class).list()).containsExactly("fne_stickers");

        jdbc.sql("UPDATE platform.invoices SET status = 'cancelled' WHERE id = :id").param("id", inv).update();
        document(t, "AV-2027-0001", "credit_note", "issued", inv);
        certify.sweep();
        assertThat(RECEIVED).hasSize(2);
        assertThat(RECEIVED.getLast()).contains("/refund ", "\"id\":\"it-1\"", "\"quantity\":1");

        String range = "?from=2020-01-01&to=2020-12-31";
        assertThat(ok("GET", "/internal/v1/accounting/sales-journal" + range, null).path("lines").size()).isZero();
        String today = java.time.LocalDate.now(java.time.ZoneOffset.UTC).toString();
        JsonNode j = ok("GET", "/internal/v1/accounting/sales-journal?from=" + today + "&to=" + today, null);
        assertThat(j.path("lines").size()).isEqualTo(4);
        assertThat(j.path("total").asLong()).isEqualTo(1_800_000);
        assertThat(j.path("lines").path(0).path("reference").asString()).isEqualTo(reference);
    }

    @Test
    void uneErreur500NestJamaisRejoueeSansConfirmation() throws Exception {
        production();
        UUID inv = document(tenant(), "NX-2027-0002", "invoice", "due", null);
        mode = "crash";
        certify.sweep();
        certify.sweep();
        assertThat(RECEIVED).hasSize(1);
        String token = new AesGcmCipher(KEY, null).derivedTokens(InternalTokenFilter.PURPOSE).getFirst();
        String base = "/internal/v1/fne/certifications/" + inv;
        assertThat(call("POST", base + "/retry", "{\"confirmedAbsentFromPortal\":false}", token).statusCode()).isEqualTo(409);
        assertThat(call("POST", base + "/resolve", "{\"reference\":\"1234567A27001\",\"verificationUrl\":\"javascript:alert(1)\"}", token).statusCode()).isEqualTo(400);
        mode = "ok";
        ok("POST", base + "/retry", "{\"confirmedAbsentFromPortal\":true}");
        certify.sweep();
        assertThat(ok("GET", "/internal/v1/fne/documents/" + inv, null).path("status").asString()).isEqualTo("CERTIFIED");
    }

    @Test
    void unRefusEstExpliqueAuSuperAdmin() throws Exception {
        production();
        document(tenant(), "NX-2027-0003", "invoice", "due", null);
        mode = "bad";
        certify.sweep();
        JsonNode c = ok("GET", "/internal/v1/fne/certifications", null).path(0);
        assertThat(c.path("status").asString()).isEqualTo("REJECTED");
        assertThat(c.path("errorDetail").asString()).isEqualTo("Bad Request Exception : {\"pointOfSale\":\"is not valid\"}");
        assertThat(jdbc.sql("SELECT kind FROM platform.billing_alerts").query(String.class).list()).containsExactly("fne_rejected");
    }

    @Test
    void unRefusAuFormatInconnuEstMontreEnEntier() throws Exception {
        production();
        document(tenant(), "NX-2027-0004", "invoice", "due", null);
        mode = "bad-unknown";
        certify.sweep();
        assertThat(ok("GET", "/internal/v1/fne/certifications", null).path(0).path("errorDetail").asString()).contains("clientNcc inconnu");
    }

    @Test
    void journalDePaieAvecPlanPersonnalise() throws Exception {
        String scope = UUID.randomUUID().toString();
        assertThat(ok("PUT", "/internal/v1/accounting/accounts/" + scope, "{\"SALARY\":\"661100\"}").size()).isEqualTo(20);
        String token = new AesGcmCipher(KEY, null).derivedTokens(InternalTokenFilter.PURPOSE).getFirst();
        assertThat(call("PUT", "/internal/v1/accounting/accounts/" + scope, "{\"SALARY\":\"=1\"}", token).statusCode()).isEqualTo(400);
        assertThat(call("PUT", "/internal/v1/accounting/accounts/tenant_x", "{}", token).statusCode()).isEqualTo(400);
        String pay = """
                [{"entity":"Démo","month":"2027-01","payslips":1,"netPayable":187400,"withoutDetail":null,"lines":[
                  {"code":"1000","label":"Salaire","type":"EARNING","amount":200000},
                  {"code":"2000","label":"Retraite","type":"EMPLOYEE_CONTRIBUTION","amount":12600}]}]""";
        JsonNode j = ok("POST", "/internal/v1/accounting/payroll-journals/" + scope, pay).path(0);
        assertThat(j.path("lines").path(0).path("account").asString()).isEqualTo("661100");
        assertThat(j.path("lines").path(0).path("date").asString()).isEqualTo("2027-01-31");
        assertThat(j.path("warnings").size()).isZero();
        HttpResponse<byte[]> x = call("POST", "/internal/v1/accounting/payroll-journals/" + scope + "/export?format=XLSX", pay, token);
        assertThat(x.statusCode()).isEqualTo(200);
        assertThat(new String(x.body(), 0, 2, StandardCharsets.US_ASCII)).isEqualTo("PK");
    }
}
