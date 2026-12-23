package ci.openlab.nexusrh.finance.config;

import ci.openlab.nexusrh.finance.application.accounting.KeepAccounts;
import ci.openlab.nexusrh.finance.application.fne.CertifyDocuments;
import ci.openlab.nexusrh.finance.application.fne.ManagePlatform;
import ci.openlab.nexusrh.finance.application.fne.RunSpecimens;
import ci.openlab.nexusrh.finance.application.fne.UrlPolicy;
import ci.openlab.nexusrh.finance.application.fne.port.FneGateway;
import ci.openlab.nexusrh.finance.application.fne.port.PlatformStore;
import ci.openlab.nexusrh.finance.infrastructure.crypto.AesGcmCipher;
import ci.openlab.nexusrh.finance.infrastructure.dgi.HttpFneGateway;
import ci.openlab.nexusrh.finance.infrastructure.export.FileJournalWriter;
import ci.openlab.nexusrh.finance.infrastructure.persistence.JdbcAccountOverrides;
import ci.openlab.nexusrh.finance.infrastructure.persistence.JdbcAlerts;
import ci.openlab.nexusrh.finance.infrastructure.persistence.JdbcBillingDocuments;
import ci.openlab.nexusrh.finance.infrastructure.persistence.JdbcCertifications;
import ci.openlab.nexusrh.finance.infrastructure.persistence.JdbcPlatformStore;
import ci.openlab.nexusrh.finance.infrastructure.persistence.JdbcSpecimens;
import ci.openlab.nexusrh.finance.infrastructure.web.InternalTokenFilter;
import com.zaxxer.hikari.HikariDataSource;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.simple.JdbcClient;

import java.time.Clock;

/** Seul endroit où les cas d'usage rencontrent leurs adaptateurs. */
@Configuration
class FinanceConfiguration {

    @Bean
    Clock clock() { return Clock.systemUTC(); }

    @Bean
    @ConfigurationProperties("spring.datasource.hikari")
    HikariDataSource dataSource(FinanceProperties p) {
        DatabaseUrl url = DatabaseUrl.parse(p.databaseUrl());
        HikariDataSource ds = new HikariDataSource();
        ds.setJdbcUrl(url.jdbcUrl());
        ds.setUsername(url.user());
        ds.setPassword(url.password());
        return ds;
    }

    @Bean
    AesGcmCipher cipher(FinanceProperties p) { return new AesGcmCipher(p.encryptionKey(), p.encryptionKeyPrevious()); }

    @Bean
    FilterRegistrationBean<InternalTokenFilter> internalTokenFilter(AesGcmCipher cipher) {
        var registration = new FilterRegistrationBean<>(new InternalTokenFilter(cipher.derivedTokens(InternalTokenFilter.PURPOSE)));
        registration.addUrlPatterns("/internal/*");
        return registration;
    }

    @Bean
    PlatformStore platformStore(JdbcClient jdbc, AesGcmCipher cipher) { return new JdbcPlatformStore(jdbc, cipher); }

    @Bean
    JdbcBillingDocuments billingDocuments(JdbcClient jdbc) { return new JdbcBillingDocuments(jdbc); }

    @Bean
    FneGateway fneGateway(FinanceProperties p) { return new HttpFneGateway(p.fneConnectTimeout(), p.fneTimeout()); }

    @Bean
    ManagePlatform managePlatform(PlatformStore store, FinanceProperties p, Clock clock) {
        return new ManagePlatform(store, new UrlPolicy(p.fneTestUrl(), p.fneAllowedHosts()), clock);
    }

    @Bean
    RunSpecimens runSpecimens(PlatformStore store, FneGateway gateway, JdbcClient jdbc, Clock clock) {
        return new RunSpecimens(store, gateway, new JdbcSpecimens(jdbc), clock);
    }

    @Bean
    CertifyDocuments certifyDocuments(PlatformStore store, JdbcBillingDocuments documents, FneGateway gateway, JdbcClient jdbc, Clock clock) {
        return new CertifyDocuments(store, documents, new JdbcCertifications(jdbc), gateway, new JdbcAlerts(jdbc), clock);
    }

    @Bean
    KeepAccounts keepAccounts(JdbcBillingDocuments documents, JdbcClient jdbc) {
        return new KeepAccounts(new JdbcAccountOverrides(jdbc), documents, new FileJournalWriter());
    }
}
