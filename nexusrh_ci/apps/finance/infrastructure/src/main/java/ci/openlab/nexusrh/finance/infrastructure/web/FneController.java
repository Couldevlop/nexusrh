package ci.openlab.nexusrh.finance.infrastructure.web;

import ci.openlab.nexusrh.finance.application.ApplicationException;
import ci.openlab.nexusrh.finance.application.fne.ApiKey;
import ci.openlab.nexusrh.finance.application.fne.CertifyDocuments;
import ci.openlab.nexusrh.finance.application.fne.ManagePlatform;
import ci.openlab.nexusrh.finance.application.fne.Platform;
import ci.openlab.nexusrh.finance.application.fne.RunSpecimens;
import ci.openlab.nexusrh.finance.application.fne.Specimen;
import ci.openlab.nexusrh.finance.domain.fne.Certification;
import ci.openlab.nexusrh.finance.domain.fne.Environment;
import ci.openlab.nexusrh.finance.domain.fne.FneReceipt;
import ci.openlab.nexusrh.finance.domain.fne.PaymentMethod;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.time.Instant;
import java.util.List;
import java.util.UUID;

@RestController
@RequestMapping("/internal/v1/fne")
public class FneController {

    record PlatformView(Environment environment, String url, boolean hasKey, String pointOfSale, String establishment,
                        PaymentMethod paymentMethod, boolean enabled, Instant activatedAt, Integer stickerBalance, boolean stickerWarning,
                        String testNcc) {
        static PlatformView of(Platform p) {
            return new PlatformView(p.environment(), p.url(), p.apiKey() != null, p.pointOfSale(), p.establishment(),
                    p.paymentMethod(), p.enabled(), p.activatedAt(), p.stickerBalance(), p.stickerWarning(), p.testNcc());
        }
    }

    record PlatformUpdate(String url, String apiKey, String pointOfSale, String establishment, PaymentMethod paymentMethod, boolean enabled,
                          String testNcc) { }

    record CertificationView(UUID documentId, String number, String kind, String customer, long amountFcfa, String status, int attempts,
                             String errorCode, String errorDetail, String reference, String verificationUrl, Instant updatedAt) {
        static CertificationView of(Certification c) {
            FneReceipt r = c.receipt();
            return new CertificationView(c.document().id(), c.document().number(), c.document().kind().name(), c.document().customer().name(),
                    c.document().amountFcfa(), c.status().name(), c.attempts(), c.errorCode(), c.errorDetail(),
                    r == null ? null : r.reference(), r == null ? null : r.verificationUrl(), c.updatedAt());
        }
    }

    record DocumentView(boolean required, String status, String reference, String verificationUrl) { }

    record RetryRequest(boolean confirmedAbsentFromPortal) { }

    record ResolveRequest(String reference, String verificationUrl) { }

    record SpecimenView(UUID id, String kind, String number, String creditOf, String customer, String label, long amountFcfa,
                        String reference, String verificationUrl, String errorCode, String errorDetail, Instant createdAt) {
        static SpecimenView of(Specimen s) {
            FneReceipt r = s.receipt();
            return new SpecimenView(s.document().id(), s.document().kind().name(), s.document().number(),
                    s.document().creditOf() == null ? null : s.document().creditOf().toString(), s.document().customer().name(),
                    s.document().label(), s.document().amountFcfa(), r == null ? null : r.reference(),
                    r == null ? null : r.verificationUrl(), s.errorCode(), s.errorDetail(), s.createdAt());
        }
    }

    private final ManagePlatform platforms;
    private final CertifyDocuments certify;
    private final RunSpecimens specimens;

    public FneController(ManagePlatform platforms, CertifyDocuments certify, RunSpecimens specimens) {
        this.platforms = platforms;
        this.certify = certify;
        this.specimens = specimens;
    }

    @GetMapping("/platforms/{env}")
    PlatformView platform(@PathVariable Environment env) { return PlatformView.of(platforms.get(env)); }

    @PutMapping("/platforms/{env}")
    PlatformView update(@PathVariable Environment env, @RequestBody PlatformUpdate u) {
        ApiKey key = u.apiKey() == null || u.apiKey().isBlank() ? null : new ApiKey(u.apiKey().strip());
        // Une clé contenant un retour à la ligne ne peut pas être un en-tête HTTP valide.
        if (key != null && !key.value().matches("[\\x21-\\x7e]{1,4096}")) throw ApplicationException.invalid("KEY_INVALID");
        return PlatformView.of(platforms.update(env, new ManagePlatform.Update(u.url(), key, u.pointOfSale(), u.establishment(),
                u.paymentMethod() == null ? PaymentMethod.TRANSFER : u.paymentMethod(), u.enabled(), u.testNcc())));
    }

    @GetMapping("/certifications")
    List<CertificationView> certifications() { return certify.latest().stream().map(CertificationView::of).toList(); }

    @GetMapping("/documents/{id}")
    DocumentView document(@PathVariable UUID id) {
        CertifyDocuments.DocumentState s = certify.stateOf(id);
        Certification c = s.certification();
        FneReceipt r = c == null ? null : c.receipt();
        return new DocumentView(s.required(), c == null ? (s.required() ? "PENDING" : "NOT_REQUIRED") : c.status().name(),
                r == null ? null : r.reference(), r == null ? null : r.verificationUrl());
    }

    @PostMapping("/certifications/{id}/retry")
    CertificationView retry(@PathVariable UUID id, @RequestBody RetryRequest body) {
        return CertificationView.of(certify.retry(id, body.confirmedAbsentFromPortal()));
    }

    @PostMapping("/certifications/{id}/resolve")
    CertificationView resolve(@PathVariable UUID id, @RequestBody ResolveRequest body) {
        String ref = body.reference() == null ? "" : body.reference().strip();
        String url = body.verificationUrl() == null ? "" : body.verificationUrl().strip();
        if (!ref.matches("[A-Za-z0-9-]{5,60}") || !url.matches("https?://[^\\s<>\"]{4,500}")) {
            throw ApplicationException.invalid("RECEIPT_INVALID");
        }
        return CertificationView.of(certify.resolve(id, new FneReceipt(ref, url, null, null, null, null, false)));
    }

    @GetMapping("/specimens")
    List<SpecimenView> specimens() { return specimens.latest().stream().map(SpecimenView::of).toList(); }

    @PostMapping("/specimens")
    List<SpecimenView> runSpecimens() { return specimens.run().stream().map(SpecimenView::of).toList(); }
}
