package ci.openlab.nexusrh.finance;

import com.tngtech.archunit.core.importer.ImportOption;
import com.tngtech.archunit.junit.AnalyzeClasses;
import com.tngtech.archunit.junit.ArchTest;
import com.tngtech.archunit.lang.ArchRule;

import static com.tngtech.archunit.lang.syntax.ArchRuleDefinition.classes;
import static com.tngtech.archunit.lang.syntax.ArchRuleDefinition.noClasses;

/** Règles de l'architecture hexagonale : le métier ne connaît ni Spring, ni SQL, ni HTTP. */
@AnalyzeClasses(packages = "ci.openlab.nexusrh.finance", importOptions = ImportOption.DoNotIncludeTests.class)
class ArchitectureTest {
    private static final String ROOT = "ci.openlab.nexusrh.finance.";

    @ArchTest
    static final ArchRule domaineIsole = classes().that().resideInAPackage(ROOT + "domain..")
            .should().onlyDependOnClassesThat().resideInAnyPackage(ROOT + "domain..", "java.lang..", "java.util..", "java.time..");

    @ArchTest
    static final ArchRule casDusageSansTechnique = classes().that().resideInAPackage(ROOT + "application..")
            .should().onlyDependOnClassesThat().resideInAnyPackage(ROOT + "application..", ROOT + "domain..",
                    "java.lang..", "java.util..", "java.time..", "java.net");

    @ArchTest
    static final ArchRule entreesEtSortiesSeparees = noClasses().that().resideInAPackage(ROOT + "infrastructure.web..")
            .should().dependOnClassesThat().resideInAnyPackage(ROOT + "infrastructure.persistence..", ROOT + "infrastructure.dgi..");

    @ArchTest
    static final ArchRule adaptateursIgnorentLassemblage = noClasses().that().resideInAPackage(ROOT + "infrastructure..")
            .should().dependOnClassesThat().resideInAPackage(ROOT + "config..");
}
