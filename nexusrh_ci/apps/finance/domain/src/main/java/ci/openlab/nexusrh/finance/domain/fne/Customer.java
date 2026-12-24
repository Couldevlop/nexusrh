package ci.openlab.nexusrh.finance.domain.fne;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

/** Client facturé, normalisé selon les règles de saisie de la DGI. */
public record Customer(String name, BillingTemplate template, String ncc, String phone, String email) {

    /** Un défaut de la fiche client, exprimé par un code que l'écran traduit. */
    public enum Defect { NAME_MISSING, NCC_INVALID, PHONE_INVALID, EMAIL_INVALID }

    /** 7 chiffres suivis d'une lettre majuscule. */
    private static final Pattern NCC = Pattern.compile("\\d{7}[A-Z]");
    /** Numéro ivoirien à 10 chiffres, sans indicatif. */
    private static final Pattern PHONE = Pattern.compile("(01|05|07|21|25|27)\\d{8}");
    private static final Pattern EMAIL = Pattern.compile("[^@\\s]+@[^@\\s]+\\.[^@\\s.]+");

    public Customer {
        name = name == null ? "" : name.strip();
        template = template == null ? BillingTemplate.B2B : template;
        ncc = normalizeNcc(ncc);
        phone = normalizePhone(phone);
        email = email == null ? "" : email.strip();
    }

    public static String normalizeNcc(String raw) {
        return raw == null ? "" : raw.replaceAll("\\s", "").toUpperCase(Locale.ROOT);
    }

    public static boolean isNcc(String ncc) { return ncc != null && NCC.matcher(ncc).matches(); }

    private static String normalizePhone(String raw) {
        if (raw == null) return "";
        String p = raw.replaceAll("[\\s.()-]", "");
        if (p.startsWith("+225")) return p.substring(4);
        if (p.startsWith("00225")) return p.substring(5);
        return p;
    }

    public List<Defect> defects() {
        List<Defect> out = new ArrayList<>();
        if (name.isEmpty()) out.add(Defect.NAME_MISSING);
        if (template == BillingTemplate.B2B && !isNcc(ncc)) out.add(Defect.NCC_INVALID);
        if (!PHONE.matcher(phone).matches()) out.add(Defect.PHONE_INVALID);
        if (!EMAIL.matcher(email).matches()) out.add(Defect.EMAIL_INVALID);
        return List.copyOf(out);
    }
}
